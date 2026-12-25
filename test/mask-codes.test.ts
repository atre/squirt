// Acceptance tests for plans/2026-12-25-queue.md, Lane B — failing at authoring time by design.
// Do not edit these while executing the plan; the lane is done when they pass unmodified.
// PLAN.md open queue 2026-12-25: B1 diagnostic codes stay literal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cluster } from '../src/cluster.js';
import { mask } from '../src/mask.js';

test('B1 mask: diagnostic codes keep their digits', () => {
  assert.equal(mask('| WARN W28'), '| WARN W28');
  assert.equal(mask('| WARN W3005'), '| WARN W3005');
  assert.equal(mask('error TS2345: x'), 'error TS2345: x');
  assert.equal(mask('SC2086: quote this'), 'SC2086: quote this');
  assert.equal(mask('E501 line too long (120 > 79 characters)'), 'E501 line too long (<n> > <n> characters)');
});

test('B1 mask: everything that is not a code masks as before', () => {
  assert.equal(mask('took 250ms'), 'took <n>ms');
  assert.equal(mask('S2S Token'), 'S<n>S Token');
  assert.equal(mask('port 8080'), 'port <n>');
  assert.equal(mask('at 09:14:02'), 'at <n>:<n>:<n>');
  assert.equal(mask('v1.2.3'), 'v<n>');
  assert.equal(mask('w28 lower case'), 'w<n> lower case');
  assert.equal(mask('A1 one digit'), 'A<n> one digit');
  assert.equal(mask('UTF16 three letters'), 'UTF<n> three letters');
  assert.equal(mask('ORD10023 five digits'), 'ORD<n> five digits');
  assert.equal(mask('W123456 six digits'), 'W<n> six digits');
});

test('B1 mask: earlier rules still win over the code rule', () => {
  assert.equal(mask('code=W28'), 'code=<v>');
  assert.equal(mask('id AB12345'), 'id <hex>');
  assert.equal(mask('err E12345'), 'err <hex>');
  assert.equal(mask('blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0MTIz'), 'blob <b64>');
  assert.equal(mask('rule W28', [/\bW\d+/g]), 'rule <mask>');
});

test('B1 cluster: two lint rules are two signatures, the same rule twice is one', async () => {
  const r = await cluster(['| WARN W28', '| WARN W3005', '| WARN W28']);
  assert.deepEqual(r.signatures.map((s) => `${s.template} x${s.count}`).sort(), ['| WARN W28 x2', '| WARN W3005 x1']);
});
