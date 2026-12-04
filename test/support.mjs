import { at, keyPair, keyReceipt, observation, packageDocuments, plan, roster } from '../examples/fixture.mjs';
import { query } from '../inspection/views.mjs';
import { Ledger } from '../storage/ledger.mjs';

export function setup(file = ':memory:', options = {}) {
  const db = new Ledger(file);
  const submit = (id, who, seconds, data) => db.submit(who, at(seconds), id, data);
  const put = (id, who, seconds, data) => submit(id, who, seconds, data).answer;
  const view = (name, args, seconds, by = 'audit') =>
    db.transaction(() => query(db.state(), by, { view: name, args }, at(seconds)));
  const site = roster();
  options.roster?.(site);
  put('init', 'admin', 0, { kind: 'initialize', roster: site });
  const known = {};
  for (const id of ['supplier', 'inspector', 'bench-a', 'bench-b', 'bench-c', 'bench-d', 'bench-e']) {
    const key = keyPair(id + '-key');
    known[id] = key;
    put(key.id, 'admin', 1, keyReceipt(id.startsWith('bench-') ? 'station' : id, key, options.ends?.[id] ?? 3600));
  }
  const stations = ['bench-a', 'bench-b', 'bench-c', 'bench-d', 'bench-e'];
  for (const [index, id] of stations.entries()) {
    put(id, 'planner', 2, { kind: 'enroll-station', pool: index < 3 ? 'east' : 'west',
      label: '合成台架 ' + id, key: known[id].id });
  }
  const packageFor = (id, version, opts = {}, supplier = known.supplier, inspector = known.inspector) =>
    packageDocuments(id, version, supplier, inspector, opts);
  function accept(id, version, seconds = 8, opts = {}, supplier = known.supplier, inspector = known.inspector) {
    const pkg = packageFor(id, version, opts, supplier, inspector);
    const release = put(id, 'admin', seconds, pkg.action);
    return { ...pkg, ...release };
  }
  const propose = (id, release, seconds = 10, changes = {}, by = 'planner') => put(id, by, seconds, plan(release, changes));
  const approve = (p, seconds = 11, by = 'controller', changes = {}) => put('approve-' + p.id, by, seconds, {
    kind: 'approve-plan', plan: p.id, fingerprint: p.fingerprint, note: '已核查', ...changes,
  });
  const stage = (p, station, pkg, seconds = 20, by = 'operator') => put('stage-' + p.id + '-' + station, by, seconds,
    { kind: 'stage', plan: p.id, station, files: pkg.files });
  const activate = (p, station, seconds = 21, by = 'operator') => put('trial-' + p.id + '-' + station, by, seconds,
    { kind: 'activate', plan: p.id, station, stage: 'stage-' + p.id + '-' + station });
  const observe = (trial, release, channel, seconds, data, observed = seconds, key = known[trial.station], by = 'operator') =>
    put(trial.trial + '-' + channel, by, seconds, observation(key, trial, release, channel, observed, data));
  const sample = (trial, pkg, seconds = 22, by = 'operator') => {
    observe(trial, pkg.id, 'loss', seconds, { value: 2 }, seconds, known[trial.station], by);
    observe(trial, pkg.id, 'profile', seconds + 1, { manifest: pkg.manifest, isolated: true }, seconds, known[trial.station], by);
    observe(trial, pkg.id, 'latency', seconds + 1, { value: 21 }, seconds + 1, known[trial.station], by);
  };
  const confirm = (trial, seconds = 25, by = 'controller', changes = {}) => put('confirm-' + trial.trial, by, seconds, {
    kind: 'confirm', station: trial.station, trial: trial.trial, nonce: trial.nonce, note: '独立确认', ...changes,
  });
  const expand = (p, seconds = 26, by = 'controller') => put('expand-' + p.id, by, seconds, {
    kind: 'expand-plan', plan: p.id, note: '已核对试点',
  });
  const checkpoint = () => db.audit('audit', false);
  function basic() {
    const pkg = accept('rel-first', 3);
    const work = propose('work', pkg.id);
    approve(work);
    return { pkg, work };
  }
  return { db, put, submit, view, known, packageFor, accept, propose, approve, stage, activate, observe,
    sample, confirm, expand, checkpoint, basic };
}
