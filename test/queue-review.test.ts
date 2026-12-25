// Regression tests for the eight findings of the independent review of the 2026-12-25 queue
// (plans/2026-12-25-queue.md): each case is an input the first cut of that change got wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cluster } from '../src/cluster.js';

const BIN = fileURLToPath(new URL('../src/index.js', import.meta.url));
function run(args: string[], input = ''): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}
const levels = (r: Awaited<ReturnType<typeof cluster>>): string[] => r.signatures.map((s) => `${s.level} ${s.template}`).sort();

// ── R1 / R2: passthrough must not hide decoded or oversized input ─────

test('R1 passthrough: a Lambda LogResult response still digests its decoded tail', () => {
  const tail = Buffer.from('START RequestId: one\nprocessing order\ncalling payment api\nEND RequestId: one\n').toString('base64');
  const r = run([], `{"StatusCode":200,"LogResult":"${tail}","ExecutedVersion":"$LATEST"}\n`);
  assert.match(r.stdout, /\[LogResult\] processing order/);
  assert.equal(r.stderr, '');
});

test('R2 passthrough: input over 8000 characters keeps the digest', () => {
  const name = (i: number): string => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + ((i / 26) | 0));
  const wide = Array.from({ length: 100 }, (_, i) => `item-${name(i)} ${'x'.repeat(90)}`).join('\n') + '\n';
  assert.ok(wide.length > 8000);
  const many = run([], wide);
  assert.match(many.stdout, /^100 signatures · 100 lines/);
  assert.equal(many.stderr, '');
  const one = run([], `{"items":[${Array.from({ length: 2000 }, (_, i) => `{"id":"k${name(i % 600)}"}`).join(',')}]}\n`);
  assert.match(one.stdout, /^1 signatures · 1 lines/);
  assert.equal(one.stderr, '');
});

test('R2 passthrough: input just under the cap still passes through', () => {
  const name = (i: number): string => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + ((i / 26) | 0));
  const input = Array.from({ length: 70 }, (_, i) => `item-${name(i)} ${'x'.repeat(90)}`).join('\n') + '\n';
  assert.ok(input.length < 8000);
  assert.equal(run([], input).stdout, input);
});

// ── R3: glued timestamp-prefixed JSON records are still re-split ──────

test('R3 resplit: timestamp-prefixed JSON records glued by literal \\n split into records', async () => {
  const rec = (i: number): string =>
    `2026-12-25T10:00:0${i}Z {"level":"${i === 4 ? 'error' : 'info'}","msg":"${i === 4 ? 'db down' : 'tick'}","pad":"${'x'.repeat(300)}"}`;
  const one = Array.from({ length: 10 }, (_, i) => rec(i)).join('\\n');
  assert.ok(one.length >= 2000 && !one.includes('\n'));
  const r = await cluster([one]);
  assert.equal(r.lines, 10);
  assert.deepEqual(levels(r), ['ERROR db down', 'INFO tick']);
});

// ── R4: a traceback with no exception line takes nothing with it ──────

test('R4 python: a Lambda traceback without a trailing exception line leaves the next record alone', async () => {
  const r = await cluster([
    '[ERROR] ValueError: bad',
    'Traceback (most recent call last):',
    '  File "/var/task/app.py", line 3, in handler',
    '    raise ValueError("bad")',
    'END RequestId: abc',
    'REPORT RequestId: abc Duration: 3 ms',
  ]);
  assert.equal(r.signatures.length, 3);
  const err = r.signatures.find((s) => s.template === 'ValueError: bad');
  assert.equal(err?.level, 'ERROR');
  assert.equal(err?.detail, undefined);
  assert.ok(r.signatures.some((s) => s.template === 'END RequestId: abc' && s.level === 'OTHER'));
  assert.equal(r.folded, 3);
});

test('R4 python: a truncated traceback does not turn the next line into an ERROR', async () => {
  const r = await cluster([
    'Traceback (most recent call last):',
    '  File "/a.py", line 1, in f',
    '    g()',
    'server listening on port 80',
    'INFO: started',
    'server ready',
    'server ready',
  ]);
  assert.deepEqual(levels(r), ['INFO started', 'OTHER server listening on port <n>', 'OTHER server ready']);
});

// ── R5 / R7: the GitHub Actions prefix is recognised narrowly ─────────

test('R5 gha: other tab-separated output with a timestamp in column 3 keeps its columns', async () => {
  const r = await cluster([
    'MyBucket\tCREATE_FAILED\t2026-12-25T10:00:00+00:00\tAccess Denied',
    'MyQueue\tCREATE_COMPLETE\t2026-12-25T10:00:01Z\tNone',
  ]);
  assert.deepEqual(levels(r), ['OTHER MyBucket CREATE_FAILED <ts> Access Denied', 'OTHER MyQueue CREATE_COMPLETE <ts> None']);
  assert.equal(r.signatures[0].source, undefined);
});

test('R7 gha: a byte-order mark before the timestamp does not hide the prefix', async () => {
  const r = await cluster([
    'build\tSet up job\t\ufeff2026-12-25T10:00:00.1234567Z Current runner version',
    'build\tSet up job\t2026-12-25T10:00:01.1234567Z Current runner version',
  ]);
  assert.equal(r.signatures.length, 1);
  assert.equal(r.signatures[0].template, 'Current runner version');
  assert.equal(r.signatures[0].count, 2);
  assert.equal(r.first, '2026-12-25T10:00:00.1234567Z');
});

// ── R6: only exception-shaped lines are errors ────────────────────────

test('R6 python: key/value lines ending in Error are not errors', async () => {
  const r = await cluster(['lastError: null', 'isError: false', 'StandardError: 0.05', 'TypeError: x is not a function']);
  assert.deepEqual(levels(r), ['ERROR TypeError: x is not a function', 'OTHER StandardError: <n>', 'OTHER isError: false', 'OTHER lastError: null']);
});

// ── R8: tracebacks behind a timestamp (kubectl/docker --timestamps) ───

test('R8 python: a traceback whose lines carry timestamps is one ERROR signature', async () => {
  const r = await cluster([
    '2026-12-25T10:00:00Z Traceback (most recent call last):',
    '2026-12-25T10:00:00Z   File "/a.py", line 1, in f',
    '2026-12-25T10:00:00Z     g()',
    '2026-12-25T10:00:01Z StopIteration',
  ]);
  assert.deepEqual(levels(r), ['ERROR StopIteration']);
  assert.equal(r.folded, 3);
  assert.equal(r.signatures[0].firstSeen, '2026-12-25T10:00:01Z');
});

test('R8 python: a timestamped traceback under an ERROR line gives a cause without the timestamp', async () => {
  const r = await cluster([
    '2026-12-25T10:00:00Z ERROR main: sync failed',
    '2026-12-25T10:00:00Z Traceback (most recent call last):',
    '2026-12-25T10:00:00Z   File "/a.py", line 1, in f',
    '2026-12-25T10:00:00Z ValueError: bad input',
    '2026-12-25T10:00:02Z INFO main: done',
  ]);
  assert.equal(r.signatures.length, 2);
  assert.equal(r.signatures.find((s) => s.level === 'ERROR')?.detail, 'ValueError: bad input');
});

// ── Round two: findings on the fixes above ────────────────────────────

const TS = '2026-12-25T10:00:00Z';

test('R9 python: a chained traceback behind timestamps survives its blank lines', async () => {
  const r = await cluster(
    [
      'Traceback (most recent call last):',
      '  File "/a.py", line 1, in f',
      "KeyError: 'region'",
      '',
      'During handling of the above exception, another exception occurred:',
      '',
      'Traceback (most recent call last):',
      '  File "/a.py", line 9, in g',
      'RuntimeError: config incomplete',
    ].map((l) => `${TS} ${l}`.trimEnd()),
  );
  assert.deepEqual(levels(r), ['ERROR RuntimeError: config incomplete']);
  assert.equal(r.signatures[0].detail, "KeyError: 'region'");
});

test('R10 python: a second, unrelated traceback under one host line is its own ERROR', async () => {
  const r = await cluster([
    'ERROR sync failed',
    'Traceback (most recent call last):',
    '  File "/a.py", line 1, in f',
    'ValueError: bad input',
    'Traceback (most recent call last):',
    '  File "/b.py", line 2, in g',
    'MemoryError: out of memory',
  ]);
  assert.deepEqual(levels(r), ['ERROR MemoryError: out of memory', 'ERROR sync failed']);
  assert.equal(r.signatures.find((s) => s.template === 'sync failed')?.detail, 'ValueError: bad input');
});

test('R11 python: a module-qualified class named Error is still the exception line', async () => {
  const r = await cluster([
    'ERROR decode failed',
    'Traceback (most recent call last):',
    '  File "/a.py", line 1, in f',
    'binascii.Error: Incorrect padding',
    'INFO next',
  ]);
  assert.deepEqual(levels(r), ['ERROR decode failed', 'INFO next']);
  assert.equal(r.signatures.find((s) => s.level === 'ERROR')?.detail, 'binascii.Error: Incorrect padding');
});

test('R12 python: an ordinary word after a truncated traceback is not the exception', async () => {
  const bare = await cluster(['Traceback (most recent call last):', '  File "/a.py", line 1, in f', 'Done', 'Result: ok']);
  assert.deepEqual(levels(bare), ['OTHER Done', 'OTHER Result: ok']);
  const hosted = await cluster(['ERROR job failed', 'Traceback (most recent call last):', '  File "/a.py", line 1, in f', 'Result: ok']);
  assert.deepEqual(levels(hosted), ['ERROR job failed', 'OTHER Result: ok']);
  assert.equal(hosted.signatures.find((s) => s.level === 'ERROR')?.detail, undefined);
});

test('R13 python: a locally defined exception class is recognised', async () => {
  const r = await cluster(['Traceback (most recent call last):', '  File "/a.py", line 1, in f', 'main.<locals>.ConfigError: missing key']);
  assert.equal(r.signatures.length, 1);
  assert.equal(r.signatures[0].level, 'ERROR');
  assert.match(r.signatures[0].template, /ConfigError: missing key$/);
});

test('R14 passthrough: --merge keeps the digest and its file tags', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'squirt-merge-'));
  writeFileSync(join(dir, 'a.txt'), 'alpha one\n');
  writeFileSync(join(dir, 'b.txt'), 'beta two\n');
  const r = run(['--merge', join(dir, 'a.txt'), join(dir, 'b.txt')]);
  assert.match(r.stdout, /^2 signatures · 2 lines/);
  assert.match(r.stdout, /\[a\.txt\]|a\.txt/);
  assert.equal(r.stderr, '');
});

test('R15 python: a script-defined exception with no builtin ending is still the exception', async () => {
  const tb = ['Traceback (most recent call last):', '  File "/app/job.py", line 9, in <module>', 'QuotaExceeded: limit reached'];
  const bare = await cluster(tb);
  assert.deepEqual(levels(bare), ['ERROR QuotaExceeded: limit reached']);
  const hosted = await cluster(['ERROR job failed', ...tb]);
  assert.deepEqual(levels(hosted), ['ERROR job failed']);
  assert.equal(hosted.signatures[0].detail, 'QuotaExceeded: limit reached');
});
