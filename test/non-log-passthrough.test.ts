// Acceptance tests for plans/2026-12-25-queue.md, Lane D — failing at authoring time by design.
// Do not edit these while executing the plan; the lane is done when they pass unmodified.
// PLAN.md open queue 2026-12-25: D1 non-log passthrough. Same harness as md-passthrough.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../src/index.js', import.meta.url));

function run(args: string[], input = ''): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

const notice = (n: number): string => `squirt: not log-shaped (${n} lines, nothing to compress) — passthrough\n`;
const DIGEST_HEADER = /^\d+ signatures · \d+ lines/;

// A result table: no timestamp, no level, every line different.
const TABLE = 'weapon before after\naxe 50.7 51.4 n 500\nclub 50.1 48.4 n 500\ndagger 49.0 49.9 n 500\nmace 52.2 51.0 n 500\nspear 47.7 48.1 n 500\n';

test('D1 passthrough: plain text that does not compress is printed unchanged', () => {
  const r = run([], TABLE);
  assert.equal(r.stdout, TABLE);
  assert.equal(r.stderr, notice(6));
  assert.equal(r.status, 0);
});

test('D1 passthrough: a single line and blank lines pass through as they are', () => {
  assert.equal(run([], 'hello world\n').stdout, 'hello world\n');
  const r = run([], 'first note\n\nsecond note\n');
  assert.equal(r.stdout, 'first note\n\nsecond note\n');
  assert.equal(r.stderr, notice(2));
});

test('D1 passthrough: --format md fences the unchanged input', () => {
  const r = run(['--format', 'md'], TABLE);
  assert.equal(r.stdout, '```text\n' + TABLE + '```\n');
  assert.equal(r.stderr, notice(6));
});

test('D1 passthrough: at 0.8 distinct lines it passes through, below it digests', () => {
  const at = 'alpha\nbeta\ngamma\ndelta\nalpha\n'; // 4 signatures / 5 lines = 0.8
  assert.equal(run([], at).stdout, at);
  const below = 'alpha\nbeta\ngamma\nalpha\nalpha\n'; // 3 / 5 = 0.6
  const r = run([], below);
  assert.match(r.stdout, DIGEST_HEADER);
  assert.equal(r.stderr, '');
});

test('D1 digest stays: a level on any line', () => {
  const r = run([], 'weapon before after\nERROR axe missing\nclub 50.1 48.4 n 500\n');
  assert.match(r.stdout, DIGEST_HEADER);
  assert.match(r.stdout, /\[ERROR\]/);
  assert.equal(r.stderr, '');
});

test('D1 digest stays: a timestamp on any line', () => {
  const r = run([], '2026-12-25T10:00:00Z job started\nstep one\nstep two\n');
  assert.match(r.stdout, /^3 signatures · 3 lines · 10:00Z/);
  assert.equal(r.stderr, '');
});

test('D1 digest stays: a folded continuation line', () => {
  const r = run([], 'something broke\n    at frame one\nnext thing\n');
  assert.match(r.stdout, /^2 signatures · 3 lines \(1 folded\)/);
  assert.equal(r.stderr, '');
});

test('D1 digest stays: repeated lines compress', () => {
  const r = run([], 'tick\n'.repeat(10));
  assert.match(r.stdout, /^1 signatures · 10 lines/);
  assert.equal(r.stderr, '');
});

test('D1 digest stays: every digest-shaping flag', () => {
  assert.match(run(['--level', 'warn'], TABLE).stdout, /^0\/6 signatures · 0\/6 lines/);
  assert.match(run(['--grep', 'axe'], TABLE).stdout, /^1\/6 signatures/);
  assert.match(run(['--top', '5'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--tokens', '400'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--mask', 'axe'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--fuzzy'], TABLE).stdout, /signatures · 6 lines/);
  assert.match(run(['--no-sample'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--wide'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--sample', '3'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--causes', '3'], TABLE).stdout, DIGEST_HEADER);
  assert.match(run(['--decode-b64'], TABLE).stdout, DIGEST_HEADER);
  assert.equal(JSON.parse(run(['--json'], TABLE).stdout).lines, 6);
  assert.equal(run(['--brief'], TABLE).stdout, '');
});

test('D1 digest stays: more than 500 lines', () => {
  const big = Array.from({ length: 501 }, (_, i) => `row${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i / 26) | 0))} value`).join('\n') + '\n';
  const r = run([], big);
  assert.match(r.stdout, /^501 signatures · 501 lines/);
  assert.equal(r.stderr, '');
});

test('D1 unchanged: empty input and the markdown-table notice', () => {
  const empty = run([], '');
  assert.equal(empty.stderr, 'squirt: empty input (0 lines scanned)\n');
  const table = run([], '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |\n| 9 | 10 |\n');
  assert.equal(table.stderr, 'squirt: markdown table detected — passthrough\n');
});
