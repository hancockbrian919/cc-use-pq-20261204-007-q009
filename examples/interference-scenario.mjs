// q009 干扰台账端到端情景：通过真实 CLI 在项目 ledger/ 下建立三份持久台账，
// 分别演示主线（登记干扰→暂停扩面→补测→重新核准→恢复扩面）、
// 延迟交到回证按现场时间判污、以及原配置被隔离后补测不能恢复材料。
//
// 运行：node --disable-warning=ExperimentalWarning examples/interference-scenario.mjs [ledgerDir]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  at, interferenceDocument, keyPair, keyReceipt, observation,
  packageDocuments, plan, roster, supplementDocument, supplementObservation,
} from './fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const outDir = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, 'ledger');
mkdirSync(outDir, { recursive: true });
const entry = join(repoRoot, 'cli', 'bench.mjs');

function harness(dbFile) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbFile + suffix, { force: true });
  const run = (action, actor, args, data, exit = 0) => {
    const result = spawnSync(process.execPath,
      ['--disable-warning=ExperimentalWarning', entry, dbFile, action, actor, ...args], {
        input: data === undefined ? '' : JSON.stringify(data), encoding: 'utf8',
      });
    assert.equal(result.status, exit, `CLI ${action} ${actor} ${args.join(' ')}:\n${result.stderr}`);
    return JSON.parse(exit === 0 ? result.stdout : result.stderr);
  };
  const put = (id, actor, seconds, document, exit = 0) => {
    const result = run('submit', actor, [at(seconds), id, '-'], document, exit);
    return exit === 0 ? result.answer : result;
  };
  const view = (actor, seconds, name, args) => run('query', actor, [at(seconds), '-'], { view: name, args });
  const audit = (actor = 'audit') => run('audit', actor, []);
  const inspect = (actor = 'audit') => run('inspect', actor, []);
  return { run, put, view, audit, inspect, dbFile };
}

function registerSite(h, benchIds, pools) {
  h.run('init', 'admin', [at(0), 'init', '-'], roster());
  const keys = Object.fromEntries(
    ['supplier', 'inspector', ...benchIds].map((id) => [id, keyPair(id + '-key')]));
  for (const [id, key] of Object.entries(keys)) {
    h.put(key.id, 'admin', 1, keyReceipt(id.startsWith('bench-') ? 'station' : id, key));
  }
  for (const [id, pool, actor] of pools) {
    h.put(id, 'planner', 2, { kind: 'enroll-station', pool, label: '合成台架 ' + id, key: keys[id].id });
  }
  const material = packageDocuments('rel-q009', 3, keys.supplier, keys.inspector);
  const accepted = h.put('rel-q009', 'admin', 8, material.action);
  return { keys, material, release: accepted.id, manifestDigest: accepted.manifest };
}

function stageDoc(planId, station, material) {
  return { kind: 'stage', plan: planId, station, files: material.files };
}

// ---------- 主线：受干扰试点扩面被暂停，补测合格后重新核准并恢复 ----------
function mainScenario() {
  const h = harness(join(outDir, 'q009-main.sqlite'));
  const { keys, material, release, manifestDigest } = registerSite(h,
    ['bench-a', 'bench-b', 'bench-c', 'bench-d', 'bench-e', 'bench-f'],
    [['bench-a', 'east', 'planner'], ['bench-b', 'east', 'planner'], ['bench-c', 'east', 'planner'],
      ['bench-d', 'east', 'planner'], ['bench-e', 'west', 'planner'], ['bench-f', 'west', 'planner']]);

  const work = h.put('work', 'planner', 10, plan(release, {
    stations: ['bench-a', 'bench-b', 'bench-c', 'bench-d'], pilots: ['bench-a'],
    minimum: 1, concurrent: 2, starts: at(20), ends: at(900), note: 'q009 分批扩面',
  }));
  const west = h.put('west-work', 'planner', 10, plan(release, {
    pool: 'west', stations: ['bench-e', 'bench-f'], pilots: ['bench-e'], note: '西台无关工作',
  }));
  h.put('approval-work', 'controller', 11,
    { kind: 'approve-plan', plan: work.id, fingerprint: work.fingerprint, note: '逐项核准范围' });
  h.put('approval-west', 'controller', 11,
    { kind: 'approve-plan', plan: west.id, fingerprint: west.fingerprint, note: '西台范围核准' });

  // 东台 a：试点三证齐备，时延/丢失的现场时间落在共同干扰窗口 22..24。
  h.put('stage-a', 'operator', 20, stageDoc('work', 'bench-a', material));
  const trialA = h.put('trial-a', 'operator', 21,
    { kind: 'activate', plan: 'work', station: 'bench-a', stage: 'stage-a' });
  h.put('obs-a-profile', 'operator', 22,
    observation(keys['bench-a'], trialA, release, 'profile', 21, { manifest: manifestDigest, isolated: true }));
  h.put('obs-a-loss', 'operator', 23,
    observation(keys['bench-a'], trialA, release, 'loss', 23, { value: 1 }));
  const obsLatA = h.put('obs-a-latency', 'operator', 24,
    observation(keys['bench-a'], trialA, release, 'latency', 22, { value: 17 }));
  assert.equal(obsLatA.passed, true);
  const confirmedA = h.put('confirm-a', 'controller', 26,
    { kind: 'confirm', station: 'bench-a', trial: trialA.trial, nonce: trialA.nonce, note: '独立确认实况' });
  assert.equal(confirmedA.floor, 3);
  const expanded = h.put('expand-work', 'controller', 27,
    { kind: 'expand-plan', plan: 'work', note: '已查试点' });
  assert.equal(expanded.state, 'expanded');

  // 西台 e：另一份工作单在不受干扰的时段完整试启、确认、扩面。
  h.put('stage-e', 'remote', 28, stageDoc('west-work', 'bench-e', material));
  const trialE = h.put('trial-e', 'remote', 29,
    { kind: 'activate', plan: 'west-work', station: 'bench-e', stage: 'stage-e' });
  h.put('obs-e-loss', 'remote', 30,
    observation(keys['bench-e'], trialE, release, 'loss', 30, { value: 2 }));
  h.put('obs-e-profile', 'remote', 31,
    observation(keys['bench-e'], trialE, release, 'profile', 30, { manifest: manifestDigest, isolated: true }));
  h.put('obs-e-latency', 'remote', 31,
    observation(keys['bench-e'], trialE, release, 'latency', 31, { value: 18 }));
  const confirmedE = h.put('confirm-e', 'controller', 33,
    { kind: 'confirm', station: 'bench-e', trial: trialE.trial, nonce: trialE.nonce, note: '西台独立确认' });
  assert.equal(confirmedE.floor, 3);
  const expandedWest = h.put('expand-west', 'controller', 34,
    { kind: 'expand-plan', plan: 'west-work', note: '无关工作正常扩面' });
  assert.equal(expandedWest.state, 'expanded');

  // 东台扩面后：b 已预装未启动；c 已启动并有一段窗口外的干净丢失读数。
  h.put('stage-b', 'operator', 42, stageDoc('work', 'bench-b', material));
  h.put('stage-c', 'operator', 42, stageDoc('work', 'bench-c', material));
  const trialC = h.put('trial-c', 'operator', 43,
    { kind: 'activate', plan: 'work', station: 'bench-c', stage: 'stage-c' });
  h.put('obs-c-loss', 'operator', 44,
    observation(keys['bench-c'], trialC, release, 'loss', 44, { value: 2 }));

  // 主管（独立批准人）实际登记经独立确认的干扰记录。
  const reg = h.put('int-east-q009', 'controller', 50, interferenceDocument(
    'bench-a', ['latency', 'loss'], 22, 24,
    '两项试验共用观测窗口，另一项操作干扰该段时延与丢失读数'));
  assert.equal(reg.station, 'bench-a');
  assert.equal(reg.matchedCount, 2);
  assert.deepEqual(reg.matched.map((m) => [m.channel, m.observed]),
    [['latency', Date.parse(at(22))], ['loss', Date.parse(at(23))]]);
  assert.deepEqual(reg.suspended, [{ plan: 'work', interference: 'int-east-q009' }]);
  const outcomes = Object.fromEntries(reg.stations.map((row) => [row.id, row.changes[0].status]));
  assert.equal(outcomes['bench-b'], 'cancelled');
  assert.equal(outcomes['bench-c'], 'rolled-back');

  const suspendedPlan = h.view('controller', 50, 'plan', { plan: 'work' });
  assert.equal(suspendedPlan.status, 'expansion-suspended');
  const basisBefore = h.view('audit', 50, 'quality-basis', { plan: 'work', station: 'bench-a' });
  assert.equal(basisBefore.complete, false);
  assert.deepEqual(basisBefore.missing, ['latency', 'loss']);
  const proofBefore = h.view('audit', 50, 'trial-proof', { plan: 'work', station: 'bench-a' });
  assert.equal(proofBefore.verified, true);
  assert.equal(proofBefore.proof, confirmedA.proof);
  const westPlanAfter = h.view('audit', 50, 'plan', { plan: 'west-work' });
  assert.equal(westPlanAfter.status, 'expanded');
  assert.equal(h.view('audit', 50, 'interferences', { pool: 'west' }).total, 0);

  // 暂停期间，尚未办理的新台架不得使用失效扩面决定。
  const blockedStage = h.put('stage-d-blocked', 'operator', 51, stageDoc('work', 'bench-d', material), 1);
  assert.equal(blockedStage.code, 'expansion_suspended');

  // 真实补测：只针对依旧确认的原配置 bench-a / rel-q009，只补两个受干扰通道。
  const supA = h.put('sup-a-q009', 'operator', 52,
    supplementDocument('work', 'bench-a', 'int-east-q009', ['latency', 'loss'], '干扰后对原确认配置补采'));
  const supLat = h.put('sup-a-lat', 'operator', 53,
    supplementObservation(keys['bench-a'], supA, release, 'latency', 53, 18));
  const supLoss = h.put('sup-a-loss', 'operator', 54,
    supplementObservation(keys['bench-a'], supA, release, 'loss', 54, 2));
  assert.equal(supLat.taintedBy, null);
  assert.equal(supLoss.taintedBy, null);
  const supConfirm = h.put('confirm-sup-a', 'controller', 56, {
    kind: 'confirm-supplement', supplement: supA.id, nonce: supA.nonce, note: '独立核对补测签名、时间与阈值',
  });
  assert.equal(supConfirm.status, 'confirmed');
  const basisAfter = h.view('audit', 57, 'quality-basis', { plan: 'work', station: 'bench-a' });
  assert.equal(basisAfter.complete, true);
  assert.ok(basisAfter.channels.every((channel) =>
    channel.candidates.some((candidate) => candidate.source === 'supplement' && candidate.usable)));

  // 主管重新核准扩面。
  const reapp = h.put('reapp-work-q009', 'controller', 58, {
    kind: 'reapprove-expansion', plan: 'work', interference: 'int-east-q009',
    note: '原证据保留、补测有效，重新核准扩面',
  });
  assert.equal(reapp.state, 'reapproved');
  assert.equal(reapp.restored, true);
  const resumedPlan = h.view('controller', 58, 'plan', { plan: 'work' });
  assert.equal(resumedPlan.status, 'expanded');
  assert.equal(resumedPlan.expansion.suspensions[0].status, 'reapproved');

  // 恢复后，队列内新台架 d 在重新核准的范围内完成真实试启与确认。
  h.put('stage-d', 'operator', 60, stageDoc('work', 'bench-d', material));
  const trialD = h.put('trial-d', 'operator', 61,
    { kind: 'activate', plan: 'work', station: 'bench-d', stage: 'stage-d' });
  h.put('obs-d-loss', 'operator', 62,
    observation(keys['bench-d'], trialD, release, 'loss', 62, { value: 2 }));
  h.put('obs-d-profile', 'operator', 63,
    observation(keys['bench-d'], trialD, release, 'profile', 62, { manifest: manifestDigest, isolated: true }));
  h.put('obs-d-latency', 'operator', 63,
    observation(keys['bench-d'], trialD, release, 'latency', 63, { value: 20 }));
  const confirmedD = h.put('confirm-d', 'controller', 65,
    { kind: 'confirm', station: 'bench-d', trial: trialD.trial, nonce: trialD.nonce, note: '恢复扩面后独立确认' });
  assert.equal(confirmedD.floor, 3);

  const stationA = h.view('audit', 66, 'station', { station: 'bench-a' });
  assert.equal(stationA.boot, 'b');
  assert.equal(stationA.floor, 3);
  const stationB = h.view('audit', 66, 'station', { station: 'bench-b' });
  assert.equal(stationB.boot, 'a');
  assert.equal(stationB.slots.b, null);
  const stationC = h.view('audit', 66, 'station', { station: 'bench-c' });
  assert.equal(stationC.boot, 'a');
  assert.equal(stationC.slots.b, null);
  const stationD = h.view('audit', 66, 'station', { station: 'bench-d' });
  assert.equal(stationD.boot, 'b');
  assert.equal(stationD.floor, 3);
  const proofAFinal = h.view('audit', 66, 'trial-proof', { plan: 'work', station: 'bench-a' });
  assert.equal(proofAFinal.proof, confirmedA.proof);
  assert.equal(proofAFinal.verified, true);
  const interferenceDetail = h.view('audit', 66, 'interference', { id: 'int-east-q009' });
  assert.equal(interferenceDetail.supplements[0].status, 'confirmed');
  assert.equal(interferenceDetail.suspensions[0].status, 'reapproved');

  const audit = h.audit();
  assert.equal(audit.status, 'verified');
  const inspection = h.inspect();
  assert.equal(inspection.status, 'consistent', JSON.stringify(inspection.issues));
  return {
    db: h.dbFile, audit: { seq: audit.seq, hash: audit.hash, status: audit.status },
    inspect: inspection.status,
    interference: { id: reg.id, station: reg.station, channels: reg.channels,
      interval: { from: reg.from, to: reg.to }, matched: reg.matched.map((m) => ({ channel: m.channel, observed: m.observed, value: m.value })) },
    work: { id: 'work', suspendedAt: 50, reapprovedAt: 58, finalStatus: resumedPlan.status,
      winddown: outcomes, newBenchConfirmed: confirmedD },
    unrelatedWest: { id: 'west-work', status: westPlanAfter.status, confirmedFloor: confirmedE.floor, interferences: 0 },
    evidence: { originalProofPreserved: proofAFinal.proof === confirmedA.proof,
      originalTrialVerified: proofAFinal.verified, basisBeforeComplete: basisBefore.complete,
      basisAfterComplete: basisAfter.complete },
  };
}

// ---------- 延迟交到分支：登记后到达、现场时间在区间内的回证同样判污 ----------
function delayedScenario() {
  const h = harness(join(outDir, 'q009-delayed.sqlite'));
  const { keys, material, release, manifestDigest } = registerSite(h, ['bench-a', 'bench-b'],
    [['bench-a', 'east', 'planner'], ['bench-b', 'east', 'planner']]);
  const work = h.put('delay-work', 'planner', 10, plan(release, {
    stations: ['bench-a', 'bench-b'], pilots: ['bench-a'], note: '延迟回证判定',
  }));
  h.put('approval-delay', 'controller', 11,
    { kind: 'approve-plan', plan: work.id, fingerprint: work.fingerprint, note: '核准' });
  h.put('stage-a-d', 'operator', 20, stageDoc('delay-work', 'bench-a', material));
  const trial = h.put('trial-a-d', 'operator', 21,
    { kind: 'activate', plan: 'delay-work', station: 'bench-a', stage: 'stage-a-d' });
  h.put('obs-d-profile', 'operator', 22,
    observation(keys['bench-a'], trial, release, 'profile', 21, { manifest: manifestDigest, isolated: true }));
  h.put('obs-d-loss', 'operator', 23,
    observation(keys['bench-a'], trial, release, 'loss', 23, { value: 1 }));
  const reg = h.put('int-delay-q009', 'controller', 30, interferenceDocument(
    'bench-a', ['latency', 'loss'], 22, 24, '延迟交到的观察按现场时间归入同一干扰区间'));
  assert.equal(reg.matchedCount, 1);
  const late = h.put('obs-d-latency-late', 'operator', 31,
    observation(keys['bench-a'], trial, release, 'latency', 22, { value: 17 }));
  assert.equal(late.passed, true);
  assert.equal(late.taintedBy, 'int-delay-q009');
  const detail = h.view('audit', 32, 'interference', { id: 'int-delay-q009' });
  assert.equal(detail.matches.length, 2);
  h.put('confirm-a-d', 'controller', 35,
    { kind: 'confirm', station: 'bench-a', trial: trial.trial, nonce: trial.nonce, note: '原确认事实保留' });
  const blockedExpand = h.put('expand-delay-blocked', 'controller', 36,
    { kind: 'expand-plan', plan: 'delay-work', note: '证据受干扰' }, 1);
  assert.equal(blockedExpand.code, 'quality_basis');
  const basisBlocked = h.view('audit', 36, 'quality-basis', { plan: 'delay-work', station: 'bench-a' });
  assert.deepEqual(basisBlocked.missing, ['latency', 'loss']);

  const sup = h.put('sup-delay-q009', 'operator', 40,
    supplementDocument('delay-work', 'bench-a', 'int-delay-q009', ['latency', 'loss']));
  h.put('sup-delay-lat', 'operator', 42,
    supplementObservation(keys['bench-a'], sup, release, 'latency', 42, 18));
  h.put('sup-delay-loss', 'operator', 43,
    supplementObservation(keys['bench-a'], sup, release, 'loss', 43, 2));
  h.put('confirm-sup-delay', 'controller', 45,
    { kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '补测有效' });
  const expanded = h.put('expand-delay', 'controller', 46,
    { kind: 'expand-plan', plan: 'delay-work', note: '补测后达到扩面依据' });
  assert.equal(expanded.state, 'expanded');
  const proof = h.view('audit', 46, 'trial-proof', { plan: 'delay-work', station: 'bench-a' });
  assert.equal(proof.verified, true);
  assert.equal(proof.observed.find((row) => row.channel === 'latency').confirmed, true);
  const audit = h.audit();
  assert.equal(audit.status, 'verified');
  assert.equal(h.inspect().status, 'consistent');
  return {
    db: h.dbFile, audit: { seq: audit.seq, hash: audit.hash, status: audit.status },
    delayedObservation: { request: 'obs-d-latency-late', receivedAt: at(31), observedAt: at(22), taintedBy: late.taintedBy },
    firstExpansionBlocked: blockedExpand.code,
    afterSupplement: 'expanded',
    originalProofVerified: proof.verified,
  };
}

// ---------- 隔离分支：原配置被隔离后，补测不能恢复停用材料 ----------
function quarantineScenario() {
  const h = harness(join(outDir, 'q009-quarantine.sqlite'));
  const { keys, material, release, manifestDigest } = registerSite(h, ['bench-a', 'bench-b'],
    [['bench-a', 'east', 'planner'], ['bench-b', 'east', 'planner']]);
  const work = h.put('q-work', 'planner', 10, plan(release, {
    stations: ['bench-a', 'bench-b'], pilots: ['bench-a'], note: '隔离分支',
  }));
  h.put('approval-q', 'controller', 11,
    { kind: 'approve-plan', plan: work.id, fingerprint: work.fingerprint, note: '核准' });
  h.put('stage-a-q', 'operator', 20, stageDoc('q-work', 'bench-a', material));
  const trial = h.put('trial-a-q', 'operator', 21,
    { kind: 'activate', plan: 'q-work', station: 'bench-a', stage: 'stage-a-q' });
  h.put('obs-q-profile', 'operator', 22,
    observation(keys['bench-a'], trial, release, 'profile', 21, { manifest: manifestDigest, isolated: true }));
  h.put('obs-q-loss', 'operator', 23,
    observation(keys['bench-a'], trial, release, 'loss', 23, { value: 1 }));
  h.put('obs-q-latency', 'operator', 24,
    observation(keys['bench-a'], trial, release, 'latency', 22, { value: 17 }));
  const confirmed = h.put('confirm-a-q', 'controller', 26,
    { kind: 'confirm', station: 'bench-a', trial: trial.trial, nonce: trial.nonce, note: '确认' });
  h.put('expand-q', 'controller', 27, { kind: 'expand-plan', plan: 'q-work', note: '扩面' });
  h.put('int-q', 'controller', 40, interferenceDocument(
    'bench-a', ['latency', 'loss'], 22, 24, '干扰后待补测'));
  const sup = h.put('sup-q', 'operator', 42,
    supplementDocument('q-work', 'bench-a', 'int-q', ['latency', 'loss']));
  h.put('sup-q-lat', 'operator', 43,
    supplementObservation(keys['bench-a'], sup, release, 'latency', 43, 18));
  h.put('sup-q-loss', 'operator', 44,
    supplementObservation(keys['bench-a'], sup, release, 'loss', 44, 2));
  h.put('confirm-sup-q', 'controller', 45,
    { kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '补测本身合法有效' });

  // 随后原配置版本被管理员隔离。
  const held = h.put('quar-rel-q', 'admin', 60,
    { kind: 'quarantine-release', release, reason: '原配置另行隔离停用' });
  assert.equal(held.release, release);
  const reappBlocked = h.put('reapp-q-blocked', 'controller', 61, {
    kind: 'reapprove-expansion', plan: 'q-work', interference: 'int-q', note: '隔离后核准',
  }, 1);
  assert.equal(reappBlocked.code, 'plan_release');
  const supBlocked = h.put('sup-q-again', 'operator', 62,
    supplementDocument('q-work', 'bench-a', 'int-q', ['latency', 'loss']), 1);
  assert.ok(['supplement_position', 'release_unavailable'].includes(supBlocked.code),
    `意外的拒绝码 ${supBlocked.code}`);
  const evidence = h.view('audit', 62, 'release-evidence', { release });
  assert.equal(evidence.verified, true);
  assert.equal(evidence.eligible, false);
  const proof = h.view('audit', 62, 'trial-proof', { plan: 'q-work', station: 'bench-a' });
  assert.equal(proof.verified, true);
  assert.equal(proof.status, 'confirmed');
  const station = h.view('audit', 62, 'station', { station: 'bench-a' });
  assert.equal(station.boot, 'a');
  const audit = h.audit();
  assert.equal(audit.status, 'verified');
  assert.equal(h.inspect().status, 'consistent');
  return {
    db: h.dbFile, audit: { seq: audit.seq, hash: audit.hash, status: audit.status },
    quarantine: { release, at: at(60) },
    reapprovalRejected: reappBlocked.code,
    newSupplementRejected: supBlocked.code,
    historicalEvidence: { verified: evidence.verified, eligible: evidence.eligible, trialProofVerified: proof.verified },
    stationBootAfterQuarantine: station.boot,
  };
}

const report = {
  task: 'q009 共享通信布置干扰台账',
  generatedAt: new Date().toISOString(),
  ledgerDir: outDir,
  scenarios: {
    main: mainScenario(),
    delayedArrival: delayedScenario(),
    quarantine: quarantineScenario(),
  },
};
const reportPath = join(outDir, 'q009-report.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({
  ok: true, report: reportPath,
  main: {
    audit: report.scenarios.main.audit, inspect: report.scenarios.main.inspect,
    interference: report.scenarios.main.interference.id,
    winddown: report.scenarios.main.work.winddown,
    basis: report.scenarios.main.evidence,
    westUntouched: report.scenarios.main.unrelatedWest,
  },
  delayed: report.scenarios.delayedArrival,
  quarantine: report.scenarios.quarantine,
}, null, 2));
