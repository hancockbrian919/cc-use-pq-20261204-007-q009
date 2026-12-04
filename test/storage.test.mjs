import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { at, directory } from '../examples/fixture.mjs';
import { readDocument } from '../cli/input.mjs';
import { inspectState } from '../inspection/invariants.mjs';
import { query } from '../inspection/views.mjs';
import { stamp } from '../protocol/value.mjs';
import { Ledger } from '../storage/ledger.mjs';
import { setup } from './support.mjs';

test('failed requests leave sequence and checkpoint intact and exact retry preserves the initial result', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { pkg, work } = f.basic();
  const operation = { kind: 'stage', station: 'bench-a', plan: work.id, files: pkg.files };
  const result = f.submit('ready', 'operator', 20, operation);
  assert.equal(result.duplicate, false);
  const checkpoint = f.checkpoint();
  assert.equal(checkpoint.hash, result.hash);
  assert.throws(() => f.submit('ready', 'dual', 20, operation), { code: 'request_reused' });
  assert.throws(() => f.submit('ready', 'operator', 20, { ...operation, station: 'bench-b' }), { code: 'request_reused' });
  assert.throws(() => f.submit('old-clock', 'operator', 19, operation), { code: 'clock_order' });
  const duplicate = f.submit('ready', 'operator', 22, operation);
  assert.deepEqual(duplicate, { ...result, duplicate: true });
  assert.deepEqual(f.checkpoint(), checkpoint);
  const last = f.db.events('audit', checkpoint.seq - 2, 1);
  assert.equal(last.next, checkpoint.seq - 1);
  assert.deepEqual(Object.keys(last.items[0]).sort(), ['actor', 'at', 'hash', 'kind', 'request', 'seq']);
  assert.throws(() => f.db.events('operator', 0, 120), { code: 'scope' });
});

test('the historical prefix survives a later signer withdrawal and rebuild uses the trusted journal', () => {
  directory((path) => {
    const f = setup(join(path, 'work.sqlite'));
    try {
      const { pkg, work } = f.basic();
      f.stage(work, 'bench-a', pkg);
      const trial = f.activate(work, 'bench-a');
      f.sample(trial, pkg);
      f.confirm(trial);
      const before = f.checkpoint();
      f.put('withdraw', 'admin', 27, { kind: 'withdraw-key', key: f.known.supplier.id, reason: '停止新办理' });
      const prior = f.db.asOf('audit', before.seq);
      const document = { view: 'station', args: { station: 'bench-a' } };
      assert.equal(query(prior.state, 'audit', document, at(25)).boot, 'b');
      assert.equal(query(prior.state, 'audit', document, at(25)).floor, 3);
      assert.throws(() => f.db.asOf('operator', before.seq), { code: 'scope' });
      assert.throws(() => f.view('station', { station: 'bench-a' }, 25), { code: 'as_of' });
      assert.equal(f.view('station', { station: 'bench-a' }, 27).boot, 'a');
      const latest = f.checkpoint();
      f.db.db.exec("UPDATE checkpoint SET snapshot='{}'");
      assert.throws(() => f.db.state(), { code: 'checkpoint_digest' });
      assert.equal(f.checkpoint().status, 'projection_changed');
      assert.equal(f.db.audit('audit', true).status, 'rebuilt');
      assert.deepEqual(f.checkpoint(), latest);
      f.db.db.prepare("UPDATE events SET answer='{}' WHERE seq=?").run(before.seq);
      assert.throws(() => f.db.audit('audit', true), { code: 'event_integrity' });
    } finally {
      f.db.close();
    }
  });
});

test('archive restoration requires an independent head and never half-applies an altered prefix', (t) => {
  const f = setup();
  const restored = new Ledger(':memory:');
  t.after(() => f.db.close());
  t.after(() => restored.close());
  const { pkg, work } = f.basic();
  f.stage(work, 'bench-a', pkg);
  const { seq, hash } = f.checkpoint();
  const anchor = { seq, hash };
  const history = f.db.export('audit', seq);
  assert.equal(history.events.length, seq);
  assert.throws(() => restored.restore('audit', history, { seq, hash: 'f'.repeat(64) }), { code: 'archive_anchor' });
  assert.equal(restored.state(), null);
  const altered = structuredClone(history);
  const last = altered.events.at(-1);
  last.answer.slot = 'a';
  const { hash: old, ...body } = last;
  assert.notEqual(stamp(body), old);
  last.hash = stamp(body);
  assert.throws(() => restored.restore('audit', altered, { seq, hash: last.hash }), { code: 'event_answer' });
  assert.equal(restored.state(), null);
  assert.throws(() => restored.restore('operator', history, anchor), { code: 'scope' });
  assert.equal(restored.state(), null);
  assert.equal(restored.restore('audit', history, anchor).status, 'restored');
  assert.deepEqual(restored.audit('audit', false), f.checkpoint());
  assert.equal(restored.state().stations['bench-a'].reservation.plan, work.id);
  assert.throws(() => restored.restore('audit', history, anchor), { code: 'restore_nonempty' });
  const material = { kind: 'activate', plan: work.id, station: 'bench-a', stage: 'stage-work-bench-a' };
  const original = f.db.submit('operator', at(22), 'activate', material);
  assert.deepEqual(restored.submit('operator', at(22), 'activate', material), original);
});

test('an audit identifies verdict and slot attribution drift on a suspect projection', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { pkg, work } = f.basic();
  f.stage(work, 'bench-a', pkg);
  const trial = f.activate(work, 'bench-a');
  f.sample(trial, pkg);
  f.confirm(trial);
  const view = f.db.state();
  assert.equal(inspectState(view, 'audit').status, 'consistent');
  view.stations['bench-a'].slots.b.version = 99;
  view.plans[work.id].progress['bench-a'].samples.latency.evidence.value = 33;
  const result = inspectState(view, 'audit');
  assert.equal(result.status, 'inconsistent');
  assert.deepEqual(result.issues.map((row) => row.code), ['slot_release', 'slot_floor', 'plan_confirmation']);
});

test('file reader rejects oversized, malformed and aliased input', () => {
  directory((path) => {
    const file = join(path, 'document.json');
    writeFileSync(file, '{"records":[]}');
    assert.deepEqual(readDocument(file), { records: [] });
    assert.throws(() => readDocument(file, 4), { code: 'input_size' });
    symlinkSync(file, join(path, 'link'));
    assert.throws(() => readDocument(join(path, 'link')), { code: 'ELOOP' });
    assert.throws(() => readDocument(path), { code: 'input_file' });
    writeFileSync(file, Buffer.from([0xff]));
    assert.throws(() => readDocument(file), { code: 'input_encoding' });
    writeFileSync(file, '{');
    assert.throws(() => readDocument(file), { code: 'input_json' });
  });
});

test('concurrent commands cannot fill the same remaining pool position', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'bench-race-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const db = join(path, 'work.sqlite');
  const f = setup(db, { roster: (r) => { r.pools[0].trialLimit = 1; } });
  const pkg = f.accept('rel', 7);
  const a = f.propose('work-a', pkg.id);
  const b = f.propose('work-b', pkg.id, 10, { pilots: ['bench-b'] });
  f.approve(a);
  f.approve(b);
  f.db.close();
  const binary = fileURLToPath(new URL('../cli/bench.mjs', import.meta.url));
  const run = promisify(execFile);
  async function stage(plan, station) {
    const operation = { kind: 'stage', plan: plan.id, station, files: pkg.files };
    const name = join(path, station + '.json');
    writeFileSync(name, JSON.stringify(operation));
    const args = ['--disable-warning=ExperimentalWarning', binary, db, 'submit', 'operator', at(20), station + '-stage', name];
    try {
      const result = await run(process.execPath, args);
      return JSON.parse(result.stdout).answer;
    } catch (error) {
      assert.equal(error.code, 1);
      return JSON.parse(error.stderr);
    }
  }
  const outcomes = await Promise.all([stage(a, 'bench-a'), stage(b, 'bench-b')]);
  const winner = outcomes.find((row) => row.station);
  assert.ok(winner);
  assert.equal(outcomes.filter((row) => row.station).length, 1);
  assert.equal(outcomes.find((row) => row.code).code, 'trial_capacity');
  const latest = new Ledger(db);
  try {
    const state = latest.state();
    assert.equal(Object.values(state.stations).filter((row) => row.reservation).length, 1);
    assert.ok(state.stations[winner.station].reservation);
    assert.equal(latest.audit('audit', false).status, 'verified');
  } finally {
    latest.close();
  }
});
