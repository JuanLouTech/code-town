// The town's budget and the social side of villagers' souls. Run with `npm test`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { TOWN_SETTINGS_KEY } from '../shared/protocol.ts';
import { PlayerStore } from './player.ts';
import { Souls } from './souls.ts';
import { TownBudget, townEnv } from './town.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codetown-town-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function budget(settings?: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(tmp, 'b-'));
  const player = new PlayerStore(dir);
  if (settings) player.set(TOWN_SETTINGS_KEY, settings);
  player.flush(); // no write left pending when the temp folder goes
  return new TownBudget(dir, player, dir);
}

/** A rate-limit event as Claude Code sends it: fractions and seconds in `unifiedWindows`. */
function event(five: number, week: number, status: SDKRateLimitInfo['status'] = 'allowed'): SDKRateLimitInfo {
  const resets = Math.floor(Date.now() / 1000) + 3600;
  return {
    status, rateLimitType: 'five_hour', resetsAt: resets, overageStatus: 'rejected',
    unifiedWindows: { five_hour: { utilization: five, resetsAt: resets }, seven_day: { utilization: week, resetsAt: resets + 86400 } },
  } as SDKRateLimitInfo;
}

test('rate-limit events become percentages, and the town talks under its ceilings', () => {
  const b = budget();
  b.noteRateLimit(event(0.08, 0.16));
  const s = b.state();
  assert.equal(s.fiveHour?.used, 8);
  assert.equal(s.sevenDay?.used, 16);
  assert.ok(s.fiveHour!.resetsAt! > Date.now());
  assert.equal(s.extraUsage, false);
  assert.equal(s.blocked, undefined);
});

test('over the 5-hour ceiling the town rests until the window resets', () => {
  const b = budget();
  b.noteRateLimit(event(0.71, 0.2));
  const s = b.state();
  assert.match(s.blocked ?? '', /5-hour window is 71% used/);
  assert.equal(s.resumesAt, s.fiveHour!.resetsAt);
});

test('the weekly ceiling and the player’s own ceilings count too', () => {
  assert.match(budget().state().blocked ?? 'none', /none/);
  const weekly = budget();
  weekly.noteRateLimit(event(0.1, 0.85));
  assert.match(weekly.state().blocked ?? '', /week is 85% used/);
  const strict = budget({ fiveHourCeiling: 30 });
  strict.noteRateLimit(event(0.35, 0.1));
  assert.match(strict.state().blocked ?? '', /stops at 30%/);
});

test('a warning or a rejection from the plan stops the town whatever the ceilings say', () => {
  const b = budget();
  b.noteRateLimit(event(0.1, 0.1, 'allowed_warning'));
  assert.match(b.state().blocked ?? '', /close to a usage limit/);
  b.noteRateLimit(event(0.1, 0.1, 'allowed'));
  assert.equal(b.state().blocked, undefined);
});

test('settings are clamped, and spend is tallied and kept across restarts', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 's-'));
  const player = new PlayerStore(dir);
  player.set(TOWN_SETTINGS_KEY, { fiveHourCeiling: 400, maxLines: 1, playerName: '  Sam  ', wakeups: 'yes', wakeEveryMin: 2 });
  player.flush();
  const b = new TownBudget(dir, player, dir);
  assert.deepEqual(b.settings(), { fiveHourCeiling: 95, weekCeiling: 80, maxLines: 2, playerName: 'Sam', wakeups: false, wakeEveryMin: 10 });
  b.spend(0.002, 1000);
  b.spend(0.001, 500);
  const again = new TownBudget(dir, player, dir);
  assert.equal(again.state().spentUsd, 0.003);
  assert.equal(again.state().tokens, 1500);
});

test('the town never hands its processes an API key', () => {
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const env = townEnv();
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CODETOWN, '1');
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = before;
  }
});

test('social journal lines stay out of work sessions and are all a chat sees', () => {
  const dir = path.join(tmp, 'souls');
  process.env.CODETOWN_SOULS = dir;
  const souls = new Souls(tmp);
  delete process.env.CODETOWN_SOULS;
  const d = souls.dirFor('garden#0')!;
  fs.writeFileSync(path.join(d, 'SOUL.md'), '# Pip\nA dog.');
  fs.writeFileSync(path.join(d, 'MEMORY.md'), 'Secret project detail.');
  fs.writeFileSync(path.join(d, 'journal.md'), '- 2026-12-13 10:00 Fixed the scheduler test.'); // no trailing newline
  souls.journal('garden#0', 'Chatted with Mochi about rain.');

  const lines = fs.readFileSync(path.join(d, 'journal.md'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^- \d{4}-\d\d-\d\d \d\d:\d\d \[social\] Chatted with Mochi about rain\.$/);

  const social = souls.social('garden#0');
  assert.equal(social.soul, '# Pip\nA dog.');
  assert.deepEqual(social.notes, [lines[1]]);
  assert.ok(!JSON.stringify(social).includes('Secret project'));
  assert.ok(!JSON.stringify(social).includes('scheduler'));

  const look = { species: 'dog' as const, fur: '#000', shirt: '#000', accent: '#000' };
  const work = souls.prompt(d, 'Pip', look, { name: 'garden' } as never);
  assert.ok(work.includes('Fixed the scheduler test.'));
  assert.ok(!work.includes('about rain'));
  // Relationships are social-only too: nothing a chat noticed reaches a work session.
  fs.writeFileSync(path.join(d, 'relationships.json'), JSON.stringify({ 'farm#1': { name: 'Mochi', affinity: 3, talks: 2, last: new Date().toISOString(), facts: ['hums while baking'] } }));
  const again = souls.prompt(d, 'Pip', look, { name: 'garden' } as never);
  assert.ok(!again.includes('hums while baking') && !again.includes('Mochi'));
});
