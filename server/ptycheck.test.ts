// The node-pty build check. Run with `npm test`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ptyBuildWarning } from './ptycheck.ts';

test('warns when pty.node links a libnode, stays quiet otherwise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-check-'));
  const bad = path.join(dir, 'bad.node');
  const good = path.join(dir, 'good.node');
  fs.writeFileSync(bad, Buffer.from('\x7fELF\0libstdc++.so.6\0libnode.so.127\0libc.so.6\0', 'latin1'));
  fs.writeFileSync(good, Buffer.from('\x7fELF\0libstdc++.so.6\0libc.so.6\0', 'latin1'));
  assert.match(ptyBuildWarning(bad) ?? '', /libnode\.so\.127.*npm rebuild node-pty/s);
  assert.equal(ptyBuildWarning(good), undefined);
  assert.equal(ptyBuildWarning(path.join(dir, 'missing.node')), undefined);
  fs.rmSync(dir, { recursive: true });
});
