import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, evidence, keyPair, keyReceipt, plan, roster } from '../examples/fixture.mjs';
import { checksum, stamp } from '../protocol/value.mjs';
import { Ledger } from '../storage/ledger.mjs';
import { setup } from './support.mjs';

test('initial roles require independent work approval and valid pool members', (t) => {
  const db = new Ledger(':memory:');
  t.after(() => db.close());
  const site = roster();
  site.people.find((row) => row.id === 'controller').pools = ['east'];
  assert.throws(() => db.submit('admin', at(0), 'init', { kind: 'initialize', roster: site }), { code: 'roster' });
  assert.equal(db.boundary(), undefined);
  const correct = roster();
  assert.throws(() => db.submit('audit', at(0), 'init', { kind: 'initialize', roster: correct }), { code: 'scope' });
  db.submit('admin', at(0), 'init', { kind: 'initialize', roster: correct });
  assert.equal(db.state().roster.pools.west.title, '西台区');
  const prior = db.audit('audit', false);
  assert.equal(prior.seq, 1);
  assert.throws(() => db.audit('controller', false), { code: 'scope' });
});

test('signing grants constrain purpose, clock range and unique key material', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const key = keyPair('candidate');
  const enrollment = keyReceipt('supplier', key);
  assert.throws(() => f.put(key.id, 'planner', 3, enrollment), { code: 'scope' });
  assert.throws(() => f.put(key.id, 'admin', 3, enrollment), { code: 'key_window' });
  assert.throws(() => f.put(key.id, 'admin', 3, { ...enrollment, starts: at(3), publicKey: 'AAAA' }), { code: 'public_key' });
  const saved = f.put(key.id, 'admin', 3, { ...enrollment, starts: at(3) });
  assert.equal(saved.purpose, 'supplier');
  assert.match(saved.fingerprint, /^[a-f\d]{64}$/);
  assert.throws(() => f.put('shared', 'admin', 4, {
    ...enrollment, starts: at(4), purpose: 'inspector',
  }), { code: 'key_reused' });
  const signed = f.packageFor('rel', 1);
  const changed = structuredClone(signed.action);
  changed.artifact.body.version = 2;
  assert.throws(() => f.put('rel', 'admin', 8, changed), { code: 'signature' });
  changed.artifact = evidence(f.known.inspector, 'supplier', changed.artifact.body);
  assert.throws(() => f.put('rel', 'admin', 8, changed), { code: 'key_scope' });
  assert.equal(f.db.state().releases.rel, undefined);
});

test('a valid independent report must refer to the exact material and cover all quality checks', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  let draft = f.packageFor('rel', 3, { report: { manifest: stamp({ mismatched: true }) } });
  const before = f.checkpoint();
  assert.throws(() => f.put('rel', 'admin', 8, draft.action), { code: 'report_binding' });
  draft = f.packageFor('rel', 3, { report: { signedAt: at(4) } });
  assert.throws(() => f.put('rel', 'admin', 8, draft.action), { code: 'report_binding' });
  draft = f.packageFor('rel', 3, { report: { signedAt: at(12) } });
  assert.throws(() => f.put('rel', 'admin', 8, draft.action), { code: 'key_inactive' });
  draft = f.packageFor('rel', 3, { report: { measurements: { latency: 26, loss: 1 } } });
  assert.throws(() => f.put('rel', 'admin', 8, draft.action), { code: 'report_result' });
  const results = draft.action.inspection.body.checks.map((row) => ({ ...row, passed: row.check !== 'isolation' }));
  draft = f.packageFor('rel', 3, { report: { checks: results } });
  assert.throws(() => f.put('rel', 'admin', 8, draft.action), { code: 'report_result' });
  assert.deepEqual(f.checkpoint(), before);
  const actual = f.accept('rel', 3);
  const verified = f.view('release-evidence', { release: 'rel' }, 8);
  assert.equal(verified.manifest, actual.manifest);
  assert.deepEqual(verified.signers.map((row) => row.purpose), ['supplier', 'inspector']);
  assert.equal(verified.verified, true);
  assert.equal(verified.eligible, true);
  assert.throws(() => f.view('release-evidence', { release: 'rel' }, 8, 'operator'), { code: 'scope' });
  assert.throws(() => f.accept('other', 3, 9), { code: 'version_reused' });
});

test('package verification binds canonical member names, sizes and actual bytes before staging', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const proposed = f.packageFor('noncanonical', 2);
  const raw = proposed.action.artifact.body;
  const reissued = f.packageFor('noncanonical', 2, { manifest: { files: [...raw.files].reverse() } });
  assert.throws(() => f.put('noncanonical', 'admin', 8, reissued.action), { code: 'member_order' });
  const alias = { ...raw.files[0], path: 'test/../routing.cfg' };
  const unsafe = f.packageFor('unclean', 2, { manifest: { files: [alias] } });
  assert.throws(() => f.put('unclean', 'admin', 8, unsafe.action), { code: 'member_name' });
  const { pkg, work } = f.basic();
  const baseline = f.checkpoint();
  assert.throws(() => f.stage(work, 'bench-a', { files: pkg.files.slice(0, 1) }), { code: 'list' });
  const unknown = pkg.files.map((row, i) => i ? row : { ...row, path: 'unknown.cfg' });
  assert.throws(() => f.stage(work, 'bench-a', { files: unknown }), { code: 'bundle_member' });
  const bytes = Buffer.from(pkg.files[0].content, 'base64');
  bytes[0] ^= 1;
  assert.notEqual(checksum(bytes), pkg.action.artifact.body.files[0].sha256);
  const broken = [{ ...pkg.files[0], content: bytes.toString('base64') }, pkg.files[1]];
  assert.throws(() => f.stage(work, 'bench-a', { files: broken }), { code: 'bundle_digest' });
  const junk = pkg.files.map((row, i) => i ? row : { ...row, content: row.content + '\n' });
  assert.throws(() => f.stage(work, 'bench-a', { files: junk }), { code: 'base64' });
  assert.deepEqual(f.checkpoint(), baseline);
  assert.equal(f.view('station', { station: 'bench-a' }, 20).slots.b, null);
  const proof = f.stage(work, 'bench-a', { files: [...pkg.files].reverse() });
  assert.equal(proof.checked.members, 2);
  assert.equal(proof.checked.digest, pkg.manifest);
});

test('a family may continue using earlier verified versions after signing time ends', (t) => {
  const f = setup(':memory:', { ends: { supplier: 18 } });
  t.after(() => f.db.close());
  const { pkg, work } = f.basic();
  const proof = f.view('release-evidence', { release: pkg.id }, 19);
  assert.equal(proof.signers[0].current, false);
  assert.equal(proof.eligible, true);
  assert.throws(() => f.accept('late', 5, 20), { code: 'key_inactive' });
  assert.equal(f.stage(work, 'bench-a', pkg, 20).slot, 'b');
  assert.equal(f.activate(work, 'bench-a').previous, 'a');
});

test('wrong plan members and an approval with the wrong frozen scope leave no approval', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel', 1);
  assert.throws(() => f.put('outside', 'planner', 10, plan(pkg.id, {
    stations: ['bench-a', 'bench-d'], pilots: ['bench-a'],
  })), { code: 'plan_cohort' });
  const work = f.propose('work', pkg.id, 10, {}, 'dual');
  assert.throws(() => f.approve(work, 11, 'dual'), { code: 'plan_independent' });
  assert.throws(() => f.approve(work, 11, 'controller', { fingerprint: 'f'.repeat(64) }), { code: 'plan_fingerprint' });
  assert.equal(f.view('plan', { plan: work.id }, 11).status, 'proposed');
  assert.equal(f.approve(work).state, 'approved');
  assert.equal(f.view('plan', { plan: work.id }, 11).status, 'scheduled');
  assert.throws(() => f.stage(work, 'bench-a', pkg, 20, 'remote'), { code: 'scope' });
  assert.throws(() => f.view('station', { station: 'bench-a' }, 20, 'remote'), { code: 'scope' });
  assert.equal(f.view('plans', { pool: 'east', status: 'pilot' }, 20).items[0].id, work.id);
});
