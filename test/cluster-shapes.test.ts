// Acceptance tests for plans/2026-12-25-queue.md, Lane A — failing at authoring time by design.
// Do not edit these while executing the plan; the lane is done when they pass unmodified.
// PLAN.md open queue 2026-12-25: A1 out-of-range JSON time, A2 GitHub Actions log shape,
// A3 JSON that is not at the start of the line, A4 Python tracebacks.
// Everything here goes through cluster()/renderText, never the CLI: the CLI's passthrough
// (Lane D) must not decide whether a parsing test passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cluster } from '../src/cluster.js';
import { renderText } from '../src/render.js';

const byTemplate = (r: Awaited<ReturnType<typeof cluster>>, start: string) =>
  r.signatures.find((s) => s.template.startsWith(start));

// ── A1: out-of-range numeric JSON time ────────────────────────────────

test('A1 json: an out-of-range numeric time does not abort the digest', async () => {
  const r = await cluster(['{"time":1e20,"level":"error","msg":"disk full"}', 'ERROR other thing']);
  assert.equal(r.lines, 2);
  const sig = byTemplate(r, 'disk full');
  assert.ok(sig, 'the JSON record is still clustered');
  assert.equal(sig.level, 'ERROR');
  assert.equal(sig.firstSeen, undefined);
});

test('A1 json: an in-range numeric time still becomes an ISO timestamp', async () => {
  const r = await cluster(['{"time":1797320580329,"level":"info","msg":"ok"}']);
  assert.equal(r.signatures[0].firstSeen, '2026-12-15T07:43:00.329Z');
});

// ── A2: GitHub Actions log shape ──────────────────────────────────────

const GHA = [
  'build\tRun tests\t2026-12-22T10:45:50.1750277Z ##[error]Process completed with exit code 2.',
  'build\tRun tests\t2026-12-22T10:46:50.1750277Z ##[warning]Node 16 is deprecated',
  'build\tRun tests\t2026-12-22T10:46:51.1750277Z ##[warning]Node 18 is deprecated',
];

test('A2 gha: the job/step prefix is stripped and the timestamp feeds the window', async () => {
  const r = await cluster(GHA);
  assert.equal(r.signatures.length, 2);
  const err = byTemplate(r, '##[error]');
  const warn = byTemplate(r, '##[warning]');
  assert.equal(err?.template, '##[error]Process completed with exit code <n>.');
  assert.equal(err?.level, 'ERROR');
  assert.equal(warn?.template, '##[warning]Node <n> is deprecated');
  assert.equal(warn?.level, 'WARN');
  assert.equal(warn?.count, 2);
  assert.equal(r.first, '2026-12-22T10:45:50.1750277Z');
  assert.equal(r.last, '2026-12-22T10:46:51.1750277Z');
  for (const s of r.signatures) assert.doesNotMatch(s.template, /Run tests|build/);
});

test('A2 gha: the job name tags the sample, the header shows the time window', async () => {
  const r = await cluster(GHA);
  assert.equal(byTemplate(r, '##[error]')?.source, 'build');
  const text = renderText(r, { top: 20 });
  assert.match(text.split('\n')[0], /10:45→10:46Z$/);
  assert.match(text, /↳ \[build\] ##\[error\]Process completed with exit code 2\./);
});

test('A2 gha: caret-notation colour codes are stripped like real ESC codes', async () => {
  const caret = await cluster(['build\tLint\t2026-12-22T10:45:57.5772844Z ^[[31m| FAIL FATAL^[[0m']);
  const esc = await cluster(['build\tLint\t2026-12-22T10:45:57.5772844Z \x1b[31m| FAIL FATAL\x1b[0m']);
  assert.equal(caret.signatures[0].template, 'FAIL FATAL');
  assert.equal(caret.signatures[0].level, 'ERROR');
  assert.equal(esc.signatures[0].template, 'FAIL FATAL');
});

test('A2 gha: a tab-separated line without an ISO timestamp in the third field is untouched', async () => {
  const r = await cluster(['alpha\tbeta\tgamma delta']);
  assert.equal(r.signatures[0].template, 'alpha beta gamma delta');
  assert.equal(r.signatures[0].source, undefined);
});

// ── A3: JSON that is not at the start of the line ─────────────────────

test('A3 json: an epoch prefix in front of the object does not hide it', async () => {
  const r = await cluster([
    '1797320580329\t{"level":"warn","time":1797320580329,"pid":1,"msg":"slow query","ms":812}',
    '1797320580999\t{"level":"error","time":1797320580999,"pid":1,"msg":"db down"}',
  ]);
  assert.equal(r.signatures.length, 2);
  assert.equal(byTemplate(r, 'slow query')?.level, 'WARN');
  assert.equal(byTemplate(r, 'db down')?.level, 'ERROR');
  assert.equal(byTemplate(r, 'db down')?.firstSeen, '2026-12-15T07:43:00.999Z');
});

test('A3 json: an ISO prefix supplies the timestamp when the object has none', async () => {
  const r = await cluster(['2026-12-25T10:00:00Z {"level":"info","msg":"ok"}']);
  assert.equal(r.signatures[0].template, 'ok');
  assert.equal(r.signatures[0].level, 'INFO');
  assert.equal(r.signatures[0].firstSeen, '2026-12-25T10:00:00Z');
});

test('A3 json: tab-joined objects on one line are split into records', async () => {
  const r = await cluster([
    '{"level":"warn","msg":"slow query"}\t{"level":"error","msg":"db down"}\t{"level":"info","msg":"ok"}',
  ]);
  assert.equal(r.lines, 3);
  assert.deepEqual(r.signatures.map((s) => `${s.level} ${s.template}`).sort(), ['ERROR db down', 'INFO ok', 'WARN slow query']);
});

test('A3 json: a long prefixed object with an escaped stack stays one record', async () => {
  const stack = Array.from({ length: 60 }, (_, i) => `    at fn${i} (/app/src/file${i}.js:${i}:1)`).join('\\n');
  const line = `1797320580329\t{"level":"error","time":1797320580329,"msg":"boom","stack":"Error: boom\\n${stack}"}`;
  assert.ok(line.length >= 2000 && !line.includes('\n'));
  const r = await cluster([line]);
  assert.equal(r.lines, 1);
  assert.equal(r.signatures.length, 1);
  assert.equal(r.signatures[0].template, 'boom');
});

test('A3 json: text with a brace mid-sentence is unchanged', async () => {
  const r = await cluster(['failed to parse {foo} here', '12 apples {"not": json']);
  assert.deepEqual(r.signatures.map((s) => s.template).sort(), ['<n> apples {<str>: json', 'failed to parse {foo} here']);
});

// ── A4: Python tracebacks ─────────────────────────────────────────────

const ROOT = 'psycopg2.OperationalError: connection to server at "pg.example" (10.0.0.1), port 5432 failed: Network is unreachable';
const PY_CHAINED = [
  '2026-12-16 04:30:01,100 INFO main: start',
  'Traceback (most recent call last):',
  '  File "/app/db.py", line 12, in connect',
  '    conn = psycopg2.connect(dsn)',
  ROOT,
  '',
  'The above exception was the direct cause of the following exception:',
  '',
  'Traceback (most recent call last):',
  '  File "/app/main.py", line 40, in <module>',
  '    run()',
  `sqlalchemy.exc.OperationalError: (psycopg2.OperationalError) connection to server at "pg.example" (10.0.0.1), port 5432 failed: Network is unreachable`,
  '(Background on this error at: https://sqlalche.me/e/20/e3q8)',
];

test('A4 python: a chained traceback is one ERROR signature with the root cause as detail', async () => {
  const r = await cluster(PY_CHAINED);
  assert.equal(r.lines, 11);
  assert.equal(r.signatures.length, 2);
  const err = byTemplate(r, 'sqlalchemy.exc.OperationalError:');
  assert.equal(err?.level, 'ERROR');
  assert.equal(err?.count, 1);
  assert.equal(err?.detail, ROOT);
  assert.equal(byTemplate(r, 'main: start')?.level, 'INFO');
  assert.equal(r.folded, 9);
  for (const s of r.signatures) assert.doesNotMatch(s.template, /Traceback|Background on this error|above exception/);
});

test('A4 python: a traceback at the very start of the input is an ERROR signature', async () => {
  const r = await cluster(['Traceback (most recent call last):', '  File "/app/x.py", line 3, in <module>', '    go()', 'ValueError: bad input']);
  assert.equal(r.signatures.length, 1);
  assert.equal(r.signatures[0].template, 'ValueError: bad input');
  assert.equal(r.signatures[0].level, 'ERROR');
  assert.equal(r.folded, 3);
});

test('A4 python: an exception class with any name is ERROR when it ends a traceback', async () => {
  const r = await cluster(['Traceback (most recent call last):', '  File "/app/x.py", line 3, in <module>', 'StopIteration']);
  assert.equal(r.signatures[0].template, 'StopIteration');
  assert.equal(r.signatures[0].level, 'ERROR');
});

test('A4 python: "During handling" chains keep the first exception as the cause', async () => {
  const r = await cluster([
    'Traceback (most recent call last):',
    '  File "/app/x.py", line 3, in load',
    "KeyError: 'region'",
    '',
    'During handling of the above exception, another exception occurred:',
    '',
    'Traceback (most recent call last):',
    '  File "/app/x.py", line 9, in main',
    'RuntimeError: config incomplete',
    'INFO shutting down',
  ]);
  assert.equal(r.signatures.length, 2);
  const err = byTemplate(r, 'RuntimeError: config incomplete');
  assert.equal(err?.level, 'ERROR');
  assert.equal(err?.detail, "KeyError: 'region'");
});

test('A4 python: the same traceback twice counts twice', async () => {
  const tb = ['Traceback (most recent call last):', '  File "/app/x.py", line 3, in <module>', 'ValueError: bad input'];
  const r = await cluster([...tb, 'INFO retrying', ...tb]);
  assert.equal(byTemplate(r, 'ValueError: bad input')?.count, 2);
  assert.equal(r.signatures.length, 2);
});

test('A4 python: a traceback under an ERROR line becomes that line’s cause (logger.exception)', async () => {
  const r = await cluster([
    '2026-12-16 04:30:01,100 ERROR main: sync failed',
    'Traceback (most recent call last):',
    '  File "/app/x.py", line 3, in <module>',
    'ValueError: bad input',
    '2026-12-16 04:30:02,100 INFO main: done',
  ]);
  assert.equal(r.signatures.length, 2);
  const err = byTemplate(r, 'main: sync failed');
  assert.equal(err?.level, 'ERROR');
  assert.equal(err?.detail, 'ValueError: bad input');
  assert.equal(r.folded, 3);
});

test('A4 python: an unindented exception line outside a traceback is ERROR', async () => {
  const r = await cluster(['requests.exceptions.HTTPError: 404 Client Error', 'user asked about TypeError handling']);
  assert.equal(byTemplate(r, 'requests.exceptions.HTTPError:')?.level, 'ERROR');
  assert.equal(byTemplate(r, 'user asked about')?.level, 'OTHER');
});

test('A4 java: Caused by folding is unchanged', async () => {
  const r = await cluster(['ERROR boom', '    at com.example.Main.run(Main.java:10)', '    Caused by: ETIMEDOUT']);
  assert.equal(r.signatures.length, 1);
  assert.equal(r.signatures[0].detail, 'Caused by: ETIMEDOUT');
  assert.equal(r.folded, 2);
});
