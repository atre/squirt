// Acceptance tests for plans/2026-09-05-aws-log-shapes.md — failing at authoring time by design.
// Do not edit these while executing the plan; the plan is done when they pass unmodified.
// Feedback round 2026-09-01 (FEEDBACK.md 08-31 — `aws logs` shape): one huge record is
// re-split into lines before clustering, and `--decode-b64` decodes base64 in any field.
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

const REQ = '00000000-0000-4000-8000-000000000000';
const cw = (i: number, level: string, msg: string): string =>
  `2026-08-31T10:00:${String(i % 60).padStart(2, '0')}.000Z\t${REQ}\t${level}\t${msg}`;
const records = (n: number): string[] =>
  Array.from({ length: n }, (_, i) =>
    i % 4 === 0 ? cw(i, 'ERROR', `Task timed out after 3.00 seconds request ${i}`) : cw(i, 'INFO', `handled request ${i} in 12ms`),
  );

// ── re-split ──────────────────────────────────────────────────────────

test('resplit: one line of \\n-escaped CloudWatch records digests as N lines', async () => {
  const one = records(40).join('\\n'); // literal backslash + n — two characters, no real newline
  assert.ok(one.length >= 2000 && !one.includes('\n'));
  const r = await cluster([one]);
  assert.equal(r.lines, 40);
  assert.ok(r.signatures.length >= 2, `expected ≥ 2 signatures, got ${r.signatures.length}`);
  assert.ok(r.signatures.some((s) => s.level === 'ERROR'), 'the ERROR records must surface as their own signature');
});

test('resplit: records glued together by their CloudWatch prefix split at each prefix', async () => {
  const one = records(30).join(''); // no separator at all — the `<ISO-ts>\t<uuid>\t` prefix is the only seam
  assert.ok(one.length >= 2000);
  const r = await cluster([one]);
  assert.equal(r.lines, 30);
  assert.ok(r.signatures.length >= 2);
});

test('resplit: a JSON record with a \\n-escaped stack stays one line', async () => {
  const stack = Array.from({ length: 60 }, (_, i) => `    at fn${i} (/app/src/file${i}.js:${i}:1)`).join('\\n');
  const one = `{"level":"error","msg":"boom","stack":"${stack}"}`;
  assert.ok(one.length >= 2000);
  const r = await cluster([one]);
  assert.equal(r.lines, 1);
});

test('resplit: below the size threshold nothing is split', async () => {
  const r = await cluster(['ERROR a\\nERROR b\\nERROR c']);
  assert.equal(r.lines, 1);
});

test('resplit: a 200 KB line with no seam is still one capped line', async () => {
  const r = await cluster([`ERROR ${'x'.repeat(200_000)}`]);
  assert.equal(r.lines, 1);
  assert.equal(r.signatures.length, 1);
});

// ── --decode-b64 ──────────────────────────────────────────────────────

const TAIL = [
  `START RequestId: ${REQ} Version: $LATEST`,
  `2026-08-31T10:00:01.000Z\t${REQ}\tERROR\tInvoke Error {"errorType":"Error","errorMessage":"boom"}`,
  `END RequestId: ${REQ}`,
].join('\n');
const B64 = Buffer.from(TAIL, 'utf8').toString('base64');
const templates = (json: string): string[] =>
  (JSON.parse(json).signatures as { template: string }[]).map((s) => s.template).filter((t) => t.startsWith('[LogResult]')).sort();

test('--decode-b64: a bare base64 field decodes exactly like a "LogResult" field', () => {
  const bare = `2026-08-31T10:00:02.000Z\t${REQ}\t${B64}\n`;
  const off = run(['--level', 'warn'], bare);
  assert.equal(off.status, 0, off.stderr);
  assert.doesNotMatch(off.stdout, /\[LogResult\]/);
  const on = run(['--decode-b64', '--level', 'warn'], bare);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /\[LogResult\] .*Invoke Error/);
  const viaKey = run(['--decode-b64', '--level', 'warn', '--json'], `{"StatusCode":200,"LogResult":"${B64}"}\n`);
  const viaBare = run(['--decode-b64', '--level', 'warn', '--json'], bare);
  assert.ok(templates(viaKey.stdout).length >= 1);
  assert.deepEqual(templates(viaBare.stdout), templates(viaKey.stdout));
});

test('--decode-b64: a blob that does not decode to text stays masked as <b64>', () => {
  const bytes = Buffer.alloc(96);
  for (let i = 0; i < 96; i++) bytes[i] = (i * 37 + 1) % 256; // includes control bytes → not printable
  const r = run(['--decode-b64', '--json'], `ERROR upload failed payload=${bytes.toString('base64')}\n`);
  assert.equal(r.status, 0, r.stderr);
  const sigs = JSON.parse(r.stdout).signatures as { template: string }[];
  assert.equal(sigs.length, 1);
  assert.match(sigs[0].template, /<b64>/);
});
