// Scheduled cards: time slots, the task file format and the scheduler. Run with `npm test`.
process.env.TZ = 'Europe/Madrid'; // DST ends on 2026-10-25 here

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Building, SessionSummary } from '../shared/protocol.ts';
import { localIso, nextSlot, parseEvery, scheduleProblem, SCHEDULE_SWITCH_KEY } from '../shared/tasks.ts';
import type { PlayerStore } from './player.ts';
import { Scheduler } from './scheduler.ts';
import type { SessionManager } from './sessions.ts';
import { TaskStore, parseTask, serializeTask } from './tasks.ts';
import type { World } from './world.ts';

test('daily slots keep their wall-clock time across a DST change', () => {
  const at = new Date('2026-10-24T09:00:00+02:00');
  const next = nextSlot(at, parseEvery('1d')!, new Date('2026-10-25T10:00:00+01:00'));
  assert.equal(localIso(next), '2026-10-26T09:00:00+01:00');
});

test('hourly slots step in fixed time, and a future time stays put', () => {
  const at = new Date('2026-12-15T10:00:00+01:00');
  assert.equal(localIso(nextSlot(at, parseEvery('1h')!, new Date('2026-12-15T12:30:00+01:00'))), '2026-12-15T13:00:00+01:00');
  assert.equal(nextSlot(at, parseEvery('1h')!, new Date('2026-12-15T09:00:00+01:00')), at);
});

test('schedule problems', () => {
  const base = { enabled: true, model: 'sonnet', effort: 'medium' };
  assert.equal(scheduleProblem({ ...base, trigger: 'once' }), 'needs a time');
  assert.equal(scheduleProblem({ ...base, trigger: 'repeat', at: '2026-12-15T10:00', every: '10m' }), 'repeats at most every 15 minutes');
  assert.equal(scheduleProblem({ ...base, trigger: 'repeat', at: '2026-12-15T10:00', every: 'often' })?.startsWith('needs an interval'), true);
  assert.equal(scheduleProblem({ ...base, trigger: 'repeat', at: '2026-12-15T10:00', every: '15m' }), undefined);
});

const CARD = `---
title: Check PRs
status: todo
priority: none
order: 1
created: 2026-12-13T10:00:00.000Z
updated: 2026-12-13T10:00:00.000Z
trigger: repeat
at: 2026-12-15T09:00:00+01:00
every: 1d
enabled: true
model: haiku
effort: low
color: blue
---
Look at the open PRs.

\`\`\`
<!-- wakeup -->
an example, not the real block
<!-- comment author="nobody" at="x" -->
\`\`\`

<!-- wakeup -->
Comment on the card with anything stale.

<!-- comment author="Pip" at="2026-12-14T09:01:00.000Z" run="done" session="abc-123" -->
All fresh.

<!-- comment author="Sam" at="2026-12-14T10:00:00.000Z" -->
Thanks!
`;

test('task files: schedule, wakeup block and run comments round-trip; fenced markers are ignored', () => {
  const { task, extra } = parseTask('0001-check-prs', CARD, 0);
  assert.deepEqual(task.schedule, { trigger: 'repeat', at: '2026-12-15T09:00:00+01:00', every: '1d', enabled: true, model: 'haiku', effort: 'low' });
  assert.equal(task.wakeup, 'Comment on the card with anything stale.');
  assert.ok(task.body.includes('an example, not the real block'));
  assert.equal(task.comments.length, 2);
  assert.deepEqual(task.comments[0], { author: 'Pip', at: '2026-12-14T09:01:00.000Z', text: 'All fresh.', run: 'done', session: 'abc-123' });
  assert.equal(task.comments[1].run, undefined);
  assert.deepEqual(extra, [['color', 'blue']]);
  const again = parseTask('0001-check-prs', serializeTask(task, extra), 0);
  assert.deepEqual(again, { task, extra });
});

test('a comment with an unclosed code fence cannot swallow the next comments', () => {
  const { task } = parseTask('0002-x', '---\ntitle: X\n---\nBody\n', 0);
  task.comments = [
    { author: 'Pip', at: '1', text: 'Here:\n```sh\nnpm test' },
    { author: 'Sam', at: '2', text: 'Next one' },
  ];
  const back = parseTask('0002-x', serializeTask(task), 0).task;
  assert.equal(back.comments.length, 2);
  assert.equal(back.comments[1].text, 'Next one');
});

// ── TaskStore and Scheduler against a scratch folder ──────────────────────────────────────────

const scratchDirs: string[] = [];
after(() => {
  for (const d of scratchDirs) fs.rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codetown-sched-'));
  scratchDirs.push(dir);
  const b = {
    id: 'home', name: 'home', path: dir, isRepo: false, role: 'single', propertyId: 'home', slot: 0, style: 0,
    residents: [{ id: 'home#0', name: 'Pip', seat: 0, look: { species: 'dog', fur: '#a33', shirt: '#fff', accent: '#000' } }],
  } as Building;
  const world = { buildings: () => [b], getBuilding: (id: string) => (id === b.id ? b : undefined) } as unknown as World;
  return { dir, b, world, tasks: new TaskStore(world) };
}

class FakeSessions extends EventEmitter {
  sessions: SessionSummary[] = [];
  started: { characterId?: string; prompt: string; opts: unknown; title: string }[] = [];
  closed: string[] = [];
  list() {
    return this.sessions;
  }
  async start(msg: { characterId?: string; prompt: string; opts: unknown }, _w: string[], run: { run: SessionSummary['run']; title: string }) {
    const s = { id: `s${this.sessions.length}`, characterId: msg.characterId, status: 'working', costUsd: 0.05, run: run.run, claudeSessionId: 'cs-1' } as SessionSummary;
    this.sessions.push(s);
    this.started.push({ ...msg, title: run.title });
    return s.id;
  }
  close(id: string) {
    this.closed.push(id);
    const s = this.sessions.find((x) => x.id === id)!;
    s.status = 'closed';
  }
  set(id: string, patch: Partial<SessionSummary>) {
    const s = this.sessions.find((x) => x.id === id)!;
    Object.assign(s, patch);
    this.emit('session', s);
  }
}

function setup(on = true) {
  const sc = scratch();
  const sessions = new FakeSessions();
  const player = { all: () => ({ [SCHEDULE_SWITCH_KEY]: on }) } as unknown as PlayerStore;
  const sched = new Scheduler(sc.world, sc.tasks, sessions as unknown as SessionManager, player, () => true);
  return { ...sc, sessions, sched };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

test('saving: a past one-time card is refused, a past repeat jumps to its next slot', () => {
  const { tasks } = scratch();
  const sched = { enabled: true, model: 'sonnet', effort: 'medium' };
  assert.throws(() => tasks.save('home', { title: 'Old', schedule: { ...sched, trigger: 'once', at: '2020-01-01T09:00:00+01:00' } }), /future/);
  const id = tasks.save('home', { title: 'Beat', schedule: { ...sched, trigger: 'repeat', at: '2020-01-01T09:00:00+01:00', every: '1d' } });
  const at = new Date(tasks.read('home').tasks.find((t) => t.id === id)!.schedule!.at!);
  assert.ok(at > new Date());
  assert.equal(at.getHours(), 9);
});

test('run comments are pruned to the last 10; people’s comments stay', () => {
  const { tasks } = scratch();
  const id = tasks.save('home', { title: 'Beat' });
  tasks.comment('home', id, 'Sam', 'keep me');
  for (let i = 0; i < 12; i++) tasks.addRunComment('home', id, 'Pip', 'done', `run ${i}`);
  const t = tasks.read('home').tasks[0];
  assert.equal(t.comments.filter((c) => c.run).length, 10);
  assert.equal(t.comments[0].text, 'keep me');
  assert.equal(t.comments[1].text, 'run 2');
});

test('a due card wakes its villager, moves on, and posts the result when the turn ends', async () => {
  const { tasks, sessions, sched } = setup();
  const now = new Date();
  const id = tasks.save('home', { title: 'Beat', assignee: 'pip', wakeup: 'Say hi.', schedule: { trigger: 'repeat', at: localIso(new Date(now.getTime() + 60_000)), every: '1h', enabled: true, model: 'haiku', effort: 'low' } });
  sched.tick(now);
  assert.equal(sessions.started.length, 0, 'not due yet');
  sched.tick(new Date(now.getTime() + 61_000));
  await flush();
  assert.equal(sessions.started.length, 1);
  assert.equal(sessions.started[0].characterId, 'home#0');
  assert.deepEqual(sessions.started[0].opts, { model: 'haiku', effort: 'low' });
  assert.ok(sessions.started[0].prompt.startsWith('[Town nudge]'));
  assert.ok(sessions.started[0].prompt.includes('Say hi.'));
  assert.equal(sessions.started[0].title, '⏰ Beat');
  const card = () => tasks.read('home').tasks.find((t) => t.id === id)!;
  assert.ok(new Date(card().schedule!.at!) > new Date(now.getTime() + 61_000), 'moved on to the next slot');
  assert.equal(sched.runs()[0].state, 'running');
  sessions.set('s0', { status: 'waiting' });
  assert.equal(sched.runs()[0].state, 'waiting');
  sessions.set('s0', { status: 'done', lastText: 'Hi! All good.' });
  assert.equal(sched.runs().length, 0);
  assert.deepEqual(sessions.closed, ['s0']);
  const c = card().comments.at(-1)!;
  assert.equal(c.run, 'done');
  assert.equal(c.author, 'Pip');
  assert.equal(c.session, 'cs-1');
  assert.ok(c.text.endsWith('Hi! All good.'));
});

test('a busy villager queues the run; it fires once (late) when they are free', async () => {
  const { tasks, sessions, sched } = setup();
  sessions.sessions.push({ id: 'chat', characterId: 'home#0', status: 'idle' } as SessionSummary);
  const now = new Date();
  tasks.save('home', { title: 'Beat', assignee: 'Pip', schedule: { trigger: 'repeat', at: localIso(new Date(now.getTime() + 1000)), every: '15m', enabled: true, model: 'sonnet', effort: 'medium' } });
  const later = new Date(now.getTime() + 40 * 60_000);
  sched.tick(later);
  assert.equal(sessions.started.length, 0);
  assert.equal(sched.runs()[0].state, 'queued');
  assert.match(sched.runs()[0].why!, /Pip/);
  sessions.sessions[0].status = 'closed';
  sched.tick(later);
  await flush();
  assert.equal(sessions.started.length, 1);
  assert.match(sessions.started[0].prompt, /late/);
});

test('unassigned cards only remind: card to To do, a comment, no session', () => {
  const { tasks, sessions, sched } = setup();
  const now = new Date();
  const id = tasks.save('home', { title: 'Water plants', status: 'backlog', schedule: { trigger: 'once', at: localIso(new Date(now.getTime() + 1000)), enabled: true, model: 'sonnet', effort: 'medium' } });
  sched.tick(new Date(now.getTime() + 2000));
  const t = tasks.read('home').tasks.find((x) => x.id === id)!;
  assert.equal(sessions.started.length, 0);
  assert.equal(t.status, 'todo');
  assert.equal(t.comments.at(-1)!.run, 'reminder');
  assert.equal(t.schedule, undefined, 'a one-time card turns back into a plain todo');
});

test('switched off: nothing fires; switched back on: repeats jump ahead without replaying', () => {
  const sc = scratch();
  const sessions = new FakeSessions();
  let on = false;
  const player = { all: () => ({ [SCHEDULE_SWITCH_KEY]: on }) } as unknown as PlayerStore;
  const sched = new Scheduler(sc.world, sc.tasks, sessions as unknown as SessionManager, player, () => true);
  const now = new Date();
  sc.tasks.save('home', { title: 'Beat', assignee: 'Pip', schedule: { trigger: 'repeat', at: localIso(new Date(now.getTime() + 1000)), every: '1h', enabled: true, model: 'sonnet', effort: 'medium' } });
  const later = new Date(now.getTime() + 3 * 3_600_000);
  sched.tick(later);
  on = true;
  sched.tick(later);
  assert.equal(sessions.started.length, 0);
  assert.ok(new Date(sc.tasks.read('home').tasks[0].schedule!.at!) > later);
});
