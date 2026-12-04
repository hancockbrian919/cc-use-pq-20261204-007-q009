import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { at, directory, keyPair, keyReceipt, observation, packageDocuments, plan, roster } from './fixture.mjs';

const entry = fileURLToPath(new URL('../cli/bench.mjs', import.meta.url));

directory((location) => {
  const file = join(location, 'bench.sqlite');
  const run = (action, actor, args, data, exit = 0) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry, file, action, actor, ...args], {
      input: data === undefined ? '' : JSON.stringify(data), encoding: 'utf8',
    });
    assert.equal(result.status, exit, result.stderr);
    return JSON.parse(exit === 0 ? result.stdout : result.stderr);
  };
  const put = (id, actor, seconds, action, exit = 0) => {
    const result = run('submit', actor, [at(seconds), id, '-'], action, exit);
    return exit === 0 ? result.answer : result;
  };
  const view = (actor, seconds, name, args) => run('query', actor, [at(seconds), '-'], { view: name, args });
  run('init', 'admin', [at(0), 'init', '-'], roster());
  const keys = Object.fromEntries(['supplier', 'inspector', 'bench-a', 'bench-b', 'bench-c'].map((id) => [id, keyPair(id + '-key')]));
  for (const [id, key] of Object.entries(keys)) put(key.id, 'admin', 1, keyReceipt(id.startsWith('bench-') ? 'station' : id, key));
  for (const id of ['bench-a', 'bench-b', 'bench-c']) {
    put(id, 'planner', 2, { kind: 'enroll-station', pool: 'east', label: '合成台架 ' + id, key: keys[id].id });
  }
  const material = packageDocuments('rel-a', 3, keys.supplier, keys.inspector);
  const accepted = put('rel-a', 'admin', 8, material.action);
  const prepared = put('work', 'planner', 10, plan(accepted.id));
  put('approval', 'controller', 11, { kind: 'approve-plan', plan: prepared.id, fingerprint: prepared.fingerprint, note: '逐项核准' });
  const attempted = put('early-b', 'operator', 20, { kind: 'stage', plan: 'work', station: 'bench-b', files: material.files }, 1);
  assert.equal(attempted.code, 'pilot_only');
  const staged = put('stage-a', 'operator', 20, { kind: 'stage', plan: 'work', station: 'bench-a', files: material.files });
  const started = put('trial-a', 'operator', 21, { kind: 'activate', plan: 'work', station: 'bench-a', stage: 'stage-a' });
  put('obs-latency', 'operator', 23, observation(keys['bench-a'], started, 'rel-a', 'latency', 23, { value: 17 }));
  put('obs-profile', 'operator', 24, observation(keys['bench-a'], started, 'rel-a', 'profile', 22, { manifest: accepted.manifest, isolated: true }));
  put('obs-loss', 'operator', 24, observation(keys['bench-a'], started, 'rel-a', 'loss', 24, { value: 1 }));
  const confirmed = put('confirm-a', 'controller', 26, { kind: 'confirm', station: 'bench-a',
    trial: started.trial, nonce: started.nonce, note: '独立确认实况' });
  assert.equal(confirmed.floor, 3);
  const expanded = put('expand', 'controller', 27, { kind: 'expand-plan', plan: 'work', note: '已查试点' });
  put('stage-b', 'operator', 28, { kind: 'stage', plan: 'work', station: 'bench-b', files: material.files });
  const before = run('audit', 'audit', []);
  const changed = put('signer-stop', 'admin', 29, { kind: 'withdraw-key', key: keys.supplier.id, reason: '收回签名资格' });
  assert.deepEqual(changed.stations.map((row) => row.changes[0].status), ['rolled-back', 'cancelled']);
  const now = view('audit', 30, 'station', { station: 'bench-a' });
  const archive = view('audit', 30, 'release-evidence', { release: 'rel-a' });
  const history = run('as-of', 'audit', [String(before.seq), at(28), '-'], { view: 'station', args: { station: 'bench-a' } });
  assert.equal(now.boot, staged.boot);
  assert.equal(now.floor, confirmed.floor);
  assert.equal(history.data.boot, confirmed.boot);
  assert.equal(archive.verified, true);
  assert.equal(archive.eligible, false);
  assert.equal(run('inspect', 'audit', []).status, 'consistent');
  const audit = run('audit', 'audit', []);
  assert.equal(audit.status, 'verified');
  console.log(JSON.stringify({ pilotGate: attempted.code, pilotFloor: confirmed.floor, expanded: expanded.state,
    affected: changed.stations.length, recovered: now.boot, history: archive.verified, verified: audit.seq }));
});
