import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Acceptance tests for PLAN.md "Passthrough when the markdown-table heuristic trips"
// (plans/2026-11-22-md-table-passthrough.md). Same harness as cli-e2e.test.ts.

const BIN = fileURLToPath(new URL('../src/index.js', import.meta.url));

function run(args: string[], input = ''): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

const NOTICE = 'squirt: markdown table detected — passthrough';

// 7 lines, all table rows — trips the heuristic (total >= 5, ratio >= 0.3).
const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n| 7 | 8 |\n| 9 | 10 |\n';

const tableOf = (rows: number): string =>
  ['| id | name |', '|----|------|', ...Array.from({ length: rows }, (_, i) => `| ${i} | row${i} |`)].join('\n') + '\n';

test('passthrough: a markdown table is printed unchanged, one notice on stderr, exit 0', () => {
  const r = run([], TABLE);
  assert.equal(r.stdout, TABLE);
  assert.equal(r.stderr, `${NOTICE}\n`);
  assert.equal(r.status, 0);
});

test('passthrough: --format md fences the unchanged input', () => {
  const r = run(['--format', 'md'], TABLE);
  assert.equal(r.stdout, '```text\n' + TABLE + '```\n');
  assert.equal(r.stderr, `${NOTICE}\n`);
});

test('passthrough: input at the 500-line cap still passes through', () => {
  const input = tableOf(498); // 2 header lines + 498 rows = 500 lines
  const r = run([], input);
  assert.equal(r.stdout, input);
  assert.equal(r.stderr, `${NOTICE}\n`);
});

test('no passthrough: over 500 lines keeps the warned digest', () => {
  const r = run([], tableOf(499)); // 501 lines
  assert.match(r.stdout.split('\n')[0], /^⚠ input looks like a markdown table/);
  assert.match(r.stdout, /signatures · 501 lines/);
  assert.equal(r.stderr, '');
});

test('no passthrough: --json keeps the machine schema with its warning field', () => {
  const r = run(['--json'], TABLE);
  const json = JSON.parse(r.stdout);
  assert.match(json.warning, /markdown table/);
  assert.equal(r.stderr, '');
});

test('no passthrough: --brief keeps the warned brief', () => {
  const r = run(['--brief'], TABLE);
  assert.match(r.stdout.split('\n')[0], /^⚠ .*markdown table/);
  assert.equal(r.stderr, '');
});

test('no passthrough: a plain log digests as before, stderr empty', () => {
  const log = 'ERROR db timeout\nERROR db timeout\nWARN slow\nINFO ok\nINFO ok\n';
  const r = run([], log);
  assert.match(r.stdout, /signatures · 5 lines/);
  assert.doesNotMatch(r.stdout, /⚠/);
  assert.equal(r.stderr, '');
});
