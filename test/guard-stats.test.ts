// Acceptance tests for plans/2026-12-25-queue.md, Lane C — failing at authoring time by design.
// Do not edit these while executing the plan; the lane is done when they pass unmodified.
// PLAN.md open queue 2026-12-25: C1 guard-stats counts only log dumps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardStats } from '../src/guard.js';

const BIN = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('C1 guardStats: only pre-bash/squirt events are log dumps', () => {
  const log =
    '2026-12-20T10:00:00.000Z pre-bash/squirt rewritten\n' +
    '2026-12-20T10:01:00.000Z pre-bash/squirt blocked\n' +
    '2026-12-20T10:02:00.000Z pre-bash/sed rewritten\n' +
    '2026-12-20T10:03:00.000Z pre-bash/curl-sh blocked\n' +
    '2026-12-20T10:04:00.000Z pre-read rewritten\n';
  assert.deepEqual(guardStats(log, 0), { total: 2, rewritten: 1, blocked: 1, unsplit: 0 });
});

test('C1 guardStats: bare pre-bash events are counted apart, never as log dumps', () => {
  const log = '2026-12-20T10:00:00.000Z pre-bash rewritten\n2026-12-20T10:01:00.000Z pre-bash blocked\n';
  assert.deepEqual(guardStats(log, 0), { total: 0, rewritten: 0, blocked: 0, unsplit: 2 });
});

test('C1 guardStats: the cutoff applies to tagged and bare events alike', () => {
  const log =
    '2026-12-01T10:00:00.000Z pre-bash/squirt rewritten\n' +
    '2026-12-01T10:00:00.000Z pre-bash rewritten\n' +
    '2026-12-20T10:00:00.000Z pre-bash/squirt rewritten\n' +
    '2026-12-20T10:00:00.000Z pre-bash blocked\n';
  assert.deepEqual(guardStats(log, Date.parse('2026-12-10T00:00:00Z')), { total: 1, rewritten: 1, blocked: 0, unsplit: 1 });
  assert.deepEqual(guardStats('', 0), { total: 0, rewritten: 0, blocked: 0, unsplit: 0 });
});

async function stats(log: string): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), 'squirt-gs2-'));
  try {
    await writeFile(join(tmp, 'guard.log'), log);
    const r = spawnSync(process.execPath, [BIN, 'guard-stats', '--since', '3650d'], {
      encoding: 'utf8',
      env: { ...process.env, TALLY_HOME: tmp },
    });
    assert.equal(r.status, 0);
    return r.stdout;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

test('C1 e2e: the sentence names the unsplit events when there are any', async () => {
  const out = await stats(
    '2026-12-20T10:00:00.000Z pre-bash/squirt rewritten\n' +
      '2026-12-20T10:01:00.000Z pre-bash rewritten\n' +
      '2026-12-20T10:02:00.000Z pre-bash blocked\n',
  );
  assert.equal(out, '1 log dumps prevented (3650d) — 1 rewritten, 0 blocked — via tally pre-bash (+2 older pre-bash events, kind unknown)\n');
});

test('C1 e2e: no unsplit events, no suffix', async () => {
  const out = await stats('2026-12-20T10:00:00.000Z pre-bash/squirt blocked\n');
  assert.equal(out, '1 log dumps prevented (3650d) — 0 rewritten, 1 blocked — via tally pre-bash\n');
});
