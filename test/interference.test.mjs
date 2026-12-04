import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  interferenceDocument, supplementDocument, supplementObservation,
} from '../examples/fixture.mjs';
import { inspectState } from '../inspection/invariants.mjs';
import { setup } from './support.mjs';

// 构造主线：a 试点的时延/丢失读数落在干扰区间 -> 确认 -> 扩面 -> 登记干扰 -> 暂停扩面。
function buildTaintedExpansion(f, options = {}) {
  const pkg = f.accept('rel-q009', 3);
  const work = f.propose('work', pkg.id, 10, {
    stations: ['bench-a', 'bench-b', 'bench-c'], pilots: ['bench-a'], minimum: 1, concurrent: 2,
  });
  f.approve(work, 11);
  f.stage(work, 'bench-a', pkg, 20);
  const trial = f.activate(work, 'bench-a', 21);
  f.observe(trial, pkg.id, 'profile', 22, { manifest: pkg.manifest, isolated: true }, 21);
  f.observe(trial, pkg.id, 'loss', 23, { value: 1 }, 23);
  f.observe(trial, pkg.id, 'latency', 24, { value: 17 }, 22);
  const confirmed = f.confirm(trial, 26);
  f.expand(work, 27);
  if (options.withStagedB) f.stage(work, 'bench-b', pkg, 28);
  const registered = f.put('int-a', 'controller', 40,
    interferenceDocument('bench-a', ['latency', 'loss'], 22, 24, '共享观测窗口受另一项操作干扰'));
  return { pkg, work, trial, confirmed, registered, intId: registered.id,
    proofBefore: f.view('trial-proof', { plan: work.id, station: 'bench-a' }, 40) };
}

// 完成针对干扰通道的真实补采与独立核准（默认不重新核准扩面）。
function remediate(f, ctx, { confirmAt = 45 } = {}) {
  const sup = f.put('sup-a', 'operator', 42,
    supplementDocument(ctx.work.id, 'bench-a', ctx.intId, ['latency', 'loss']));
  const latency = f.put('sup-obs-lat', 'operator', 43,
    supplementObservation(f.known['bench-a'], sup, ctx.pkg.id, 'latency', 43, 18));
  const loss = f.put('sup-obs-loss', 'operator', 44,
    supplementObservation(f.known['bench-a'], sup, ctx.pkg.id, 'loss', 44, 2));
  assert.equal(latency.passed, true);
  assert.equal(latency.taintedBy, null);
  assert.equal(loss.passed, true);
  assert.equal(loss.taintedBy, null);
  const confirmedSup = f.put('confirm-sup-a', 'controller', confirmAt, {
    kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '补测读数干净且达标',
  });
  return { sup, confirmedSup };
}

test('interference record names bench, channels and field interval and taints only in-window quality readings', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const ctx = buildTaintedExpansion(f);
  assert.equal(ctx.registered.id, 'int-a');
  assert.deepEqual(ctx.registered.channels, ['latency', 'loss']);
  assert.equal(ctx.registered.matchedCount, 2);
  assert.deepEqual(ctx.registered.matched.map((m) => m.channel), ['latency', 'loss']);
  assert.deepEqual(ctx.registered.matched.map((m) => [m.observed, m.value]),
    [[Date.parse('2026-12-04T04:00:22.000Z'), 17], [Date.parse('2026-12-04T04:00:23.000Z'), 1]]);
  assert.deepEqual(ctx.registered.suspended, [{ plan: 'work', interference: 'int-a' }]);

  const detail = f.view('interference', { id: 'int-a' }, 40);
  assert.equal(detail.station, 'bench-a');
  assert.equal(detail.from, Date.parse('2026-12-04T04:00:22.000Z'));
  assert.equal(detail.to, Date.parse('2026-12-04T04:00:24.000Z'));
  assert.equal(detail.matches.length, 2);
  assert.equal(detail.suspensions[0].status, 'active');

  const plan = f.view('plan', { plan: 'work' }, 40);
  assert.equal(plan.status, 'expansion-suspended');
  const aRow = plan.items.find((row) => row.id === 'bench-a');
  const byChannel = Object.fromEntries(aRow.progress.observations.map((o) => [o.channel, o.taintedBy]));
  assert.equal(byChannel.latency, 'int-a');
  assert.equal(byChannel.loss, 'int-a');
  assert.equal(byChannel.profile, null);

  const basis = f.view('quality-basis', { plan: 'work', station: 'bench-a' }, 40);
  assert.equal(basis.complete, false);
  assert.deepEqual(basis.missing, ['latency', 'loss']);
  for (const channel of basis.channels) {
    assert.equal(channel.valid, false);
    assert.equal(channel.candidates[0].passed, true);
    assert.equal(channel.candidates[0].usable, false);
    assert.equal(channel.candidates[0].taintedBy, 'int-a');
  }

  // 原签名证据与原审核事实原样保留：trial-proof 仍验证通过且摘要不变。
  const proofAfter = f.view('trial-proof', { plan: 'work', station: 'bench-a' }, 40);
  assert.equal(proofAfter.verified, true);
  assert.equal(proofAfter.status, 'confirmed');
  assert.equal(proofAfter.proof, ctx.proofBefore.proof);
  assert.deepEqual(proofAfter.observed.map((row) => [row.channel, row.confirmed]),
    [['latency', true], ['loss', true], ['profile', true]]);

  assert.equal(f.view('eligibility', { plan: 'work', station: 'bench-b' }, 41).reason, 'expansion_suspended');
  assert.throws(() => f.stage(ctx.work, 'bench-b', ctx.pkg, 41), { code: 'expansion_suspended' });
  assert.throws(() => f.put('int-role', 'operator', 41,
    interferenceDocument('bench-a', ['loss'], 22, 24, '越权登记')), { code: 'scope' });
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('registration safely winds down staged and started benches under the suspended plan but leaves unrelated pools alone', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-q009', 3);
  const east = f.propose('wide', pkg.id, 10, {
    stations: ['bench-a', 'bench-b', 'bench-c'], pilots: ['bench-a'], concurrent: 2,
  });
  const west = f.propose('west-work', pkg.id, 10, {
    pool: 'west', stations: ['bench-d', 'bench-e'], pilots: ['bench-d'],
  });
  f.approve(east, 11);
  f.approve(west, 11);
  f.stage(east, 'bench-a', pkg, 20);
  const trialA = f.activate(east, 'bench-a', 21);
  f.observe(trialA, pkg.id, 'profile', 22, { manifest: pkg.manifest, isolated: true }, 21);
  f.observe(trialA, pkg.id, 'loss', 23, { value: 1 }, 23);
  f.observe(trialA, pkg.id, 'latency', 24, { value: 17 }, 22);
  f.confirm(trialA, 26);
  f.expand(east, 27);

  // 西台区另一份无干扰工作单完整走完并扩面。
  f.stage(west, 'bench-d', pkg, 28, 'remote');
  const trialD = f.activate(west, 'bench-d', 29, 'remote');
  f.sample(trialD, pkg, 30, 'remote');
  f.confirm(trialD, 33);
  f.expand(west, 34);

  // 东台区扩面后：b 只预装未启动，c 已启动且只有一段干净读数。
  f.stage(east, 'bench-b', pkg, 42);
  f.stage(east, 'bench-c', pkg, 42);
  const trialC = f.activate(east, 'bench-c', 43);
  f.observe(trialC, pkg.id, 'loss', 44, { value: 2 }, 44);

  const reg = f.put('int-east', 'controller', 50,
    interferenceDocument('bench-a', ['latency', 'loss'], 22, 24, '东台共享窗口干扰'));
  assert.deepEqual(reg.suspended, [{ plan: 'wide', interference: 'int-east' }]);
  const outcomes = Object.fromEntries(reg.stations.map((row) => [row.id, row.changes[0]]));
  assert.equal(outcomes['bench-b'].status, 'cancelled');
  assert.equal(outcomes['bench-b'].boot, 'a');
  assert.equal(outcomes['bench-c'].status, 'rolled-back');
  assert.equal(outcomes['bench-c'].boot, 'a');

  const plan = f.view('plan', { plan: 'wide' }, 50);
  assert.equal(plan.status, 'expansion-suspended');
  const progress = Object.fromEntries(plan.items.map((row) => [row.id, row.progress]));
  assert.equal(progress['bench-b'].status, 'cancelled');
  assert.equal(progress['bench-c'].status, 'rolled-back');
  const cLoss = progress['bench-c'].observations.find((o) => o.channel === 'loss');
  assert.equal(cLoss.passed, true);
  assert.equal(cLoss.taintedBy, null);
  const cStation = f.view('station', { station: 'bench-c' }, 50);
  assert.equal(cStation.trial, null);
  assert.equal(cStation.boot, 'a');

  // 无关的西台工作单与台架不受影响。
  assert.equal(f.view('plan', { plan: 'west-work' }, 50).status, 'expanded');
  const westBasis = f.view('quality-basis', { plan: 'west-work', station: 'bench-d' }, 50);
  assert.equal(westBasis.complete, true);
  assert.equal(f.view('interferences', { pool: 'west' }, 50).total, 0);
  assert.equal(f.view('station', { station: 'bench-d' }, 50).floor, 3);

  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('confirmed clean supplements restore the quality basis and re-approval resumes expansion scope', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const ctx = buildTaintedExpansion(f, { withStagedB: true });
  // 登记干扰时 b 已预装未启动，应被安全取消。
  assert.equal(ctx.registered.stations[0].id, 'bench-b');
  assert.equal(ctx.registered.stations[0].changes[0].status, 'cancelled');
  const remediated = remediate(f, ctx);
  const basis = f.view('quality-basis', { plan: 'work', station: 'bench-a' }, 46);
  assert.equal(basis.complete, true);
  for (const channel of basis.channels) {
    const supplementCandidate = channel.candidates.find((candidate) => candidate.source === 'supplement');
    assert.equal(supplementCandidate.usable, true);
    assert.equal(supplementCandidate.taintedBy, null);
  }
  assert.equal(remediated.confirmedSup.status, 'confirmed');

  // 非独立人员不能核准补测。
  assert.throws(() => f.put('confirm-sup-bad', 'operator', 45, {
    kind: 'confirm-supplement', supplement: remediated.sup.id, nonce: remediated.sup.nonce, note: 'x',
  }), { code: 'scope' });

  const reapplied = f.put('reapp-work', 'controller', 47, {
    kind: 'reapprove-expansion', plan: 'work', interference: 'int-a', note: '补采齐备，重新核准扩面',
  });
  assert.equal(reapplied.state, 'reapproved');
  assert.equal(reapplied.restored, true);
  assert.equal(reapplied.basis.every((row) => row.complete), true);
  const plan = f.view('plan', { plan: 'work' }, 47);
  assert.equal(plan.status, 'expanded');
  assert.equal(plan.expansion.suspensions[0].status, 'reapproved');
  assert.equal(plan.expansion.reapproval.interference, 'int-a');
  assert.equal(f.view('interference', { id: 'int-a' }, 47).suspensions[0].status, 'reapproved');

  // 重新核准后，队列中尚未办理的新台架可以在恢复的扩面范围内正常试启并确认。
  assert.equal(f.view('eligibility', { plan: 'work', station: 'bench-c' }, 48).eligible, true);
  f.stage(ctx.work, 'bench-c', ctx.pkg, 48);
  const trialC = f.activate(ctx.work, 'bench-c', 49);
  f.sample(trialC, ctx.pkg, 50);
  const confirmedC = f.confirm(trialC, 55);
  assert.equal(confirmedC.floor, 3);
  assert.equal(f.view('quality-basis', { plan: 'work', station: 'bench-c' }, 55).complete, true);

  // 原确认证据摘要始终未变。
  assert.equal(f.view('trial-proof', { plan: 'work', station: 'bench-a' }, 55).proof, ctx.proofBefore.proof);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('a delayed receipt keyed by field time is tainted even when received after registration and blocks first expansion', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-delay', 3);
  const work = f.propose('delay-work', pkg.id, 10);
  f.approve(work, 11);
  f.stage(work, 'bench-a', pkg, 20);
  const trial = f.activate(work, 'bench-a', 21);
  f.observe(trial, pkg.id, 'profile', 22, { manifest: pkg.manifest, isolated: true }, 21);
  f.observe(trial, pkg.id, 'loss', 23, { value: 1 }, 23);
  const reg = f.put('int-delay', 'controller', 30,
    interferenceDocument('bench-a', ['latency', 'loss'], 22, 24, '延迟交到的回证同样按现场时间判定'));
  assert.equal(reg.matchedCount, 1); // 此时只有 loss 已收录
  assert.deepEqual(reg.suspended, []); // 工作单尚未扩面，不产生暂停

  // 延迟交到的 latency：收录时间 31，现场时间 22，落在同一区间。
  const late = f.observe(trial, pkg.id, 'latency', 31, { value: 17 }, 22);
  assert.equal(late.passed, true);
  assert.equal(late.taintedBy, 'int-delay');
  const detail = f.view('interference', { id: 'int-delay' }, 32);
  assert.equal(detail.matches.length, 2);

  f.confirm(trial, 35);
  assert.throws(() => f.expand(work, 36), { code: 'quality_basis' });
  const basis = f.view('quality-basis', { plan: 'delay-work', station: 'bench-a' }, 36);
  assert.deepEqual(basis.missing, ['latency', 'loss']);

  const sup = f.put('sup-delay', 'operator', 40,
    supplementDocument('delay-work', 'bench-a', 'int-delay', ['latency', 'loss']));
  f.put('sup-delay-lat', 'operator', 42,
    supplementObservation(f.known['bench-a'], sup, pkg.id, 'latency', 42, 18));
  f.put('sup-delay-loss', 'operator', 43,
    supplementObservation(f.known['bench-a'], sup, pkg.id, 'loss', 43, 2));
  f.put('confirm-sup-delay', 'controller', 45, {
    kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '补测有效',
  });
  const expanded = f.expand(work, 46);
  assert.equal(expanded.state, 'expanded');

  // 原始延迟回证的签名链与当时判定仍可核对。
  const proof = f.view('trial-proof', { plan: 'delay-work', station: 'bench-a' }, 46);
  assert.equal(proof.verified, true);
  assert.equal(proof.observed.find((row) => row.channel === 'latency').confirmed, true);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('quarantine of the original release blocks re-approval and any further supplement despite valid retest evidence', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const ctx = buildTaintedExpansion(f);
  remediate(f, ctx);
  const before = f.checkpoint();
  const held = f.put('quar-rel', 'admin', 60,
    { kind: 'quarantine-release', release: ctx.pkg.id, reason: '原配置另行隔离停用' });
  assert.equal(held.release, ctx.pkg.id);
  assert.equal(f.view('plan', { plan: 'work' }, 61).freeze.cause, 'release-quarantined');
  assert.throws(() => f.put('reapp-blocked', 'controller', 61, {
    kind: 'reapprove-expansion', plan: 'work', interference: 'int-a', note: '隔离后仍尝试核准',
  }), { code: 'plan_release' });
  assert.throws(() => f.put('reapp-ghost', 'controller', 61, {
    kind: 'reapprove-expansion', plan: 'work', interference: 'int-ghost', note: '指向不存在的记录',
  }), { code: 'interference_unknown' });
  assert.throws(() => f.put('sup-again', 'operator', 62,
    supplementDocument('work', 'bench-a', 'int-a', ['latency', 'loss'])),
  { code: /supplement_position|release_unavailable/ });

  const evidence = f.view('release-evidence', { release: ctx.pkg.id }, 62, 'audit');
  assert.equal(evidence.verified, true);
  assert.equal(evidence.eligible, false);
  const proof = f.view('trial-proof', { plan: 'work', station: 'bench-a' }, 62);
  assert.equal(proof.verified, true);
  assert.equal(proof.status, 'confirmed');
  assert.equal(f.view('station', { station: 'bench-a' }, 62).boot, 'a');
  assert.notDeepEqual(f.checkpoint(), before); // 隔离确实落账
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('station isolation before supplement confirmation rejects the supplementary basis', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const ctx = buildTaintedExpansion(f);
  const sup = f.put('sup-isolated', 'operator', 42,
    supplementDocument('work', 'bench-a', 'int-a', ['latency', 'loss']));
  f.put('sup-iso-lat', 'operator', 43,
    supplementObservation(f.known['bench-a'], sup, ctx.pkg.id, 'latency', 43, 18));
  f.put('sup-iso-loss', 'operator', 44,
    supplementObservation(f.known['bench-a'], sup, ctx.pkg.id, 'loss', 44, 2));
  const isolated = f.put('isolate-a', 'controller', 44,
    { kind: 'isolate-station', station: 'bench-a', reason: '补测期间暂停台架' });
  assert.equal(isolated.station, 'bench-a');
  assert.throws(() => f.put('confirm-sup-iso', 'controller', 45, {
    kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '台架已暂停',
  }), { code: 'supplement_evidence' });
  assert.throws(() => f.put('reapp-iso', 'controller', 46, {
    kind: 'reapprove-expansion', plan: 'work', interference: 'int-a', note: '台架暂停中',
  }), { code: 'supplement_basis' });
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('interference and re-approval documents enforce field scope and role separation', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-neg', 3);
  const work = f.propose('neg-work', pkg.id, 10);
  f.approve(work, 11);
  assert.throws(() => f.put('int-bad-channel', 'controller', 20,
    interferenceDocument('bench-a', ['profile'], 22, 24, '通道错误')), { code: 'interference_channel' });
  assert.throws(() => f.put('int-bad-window', 'controller', 20,
    interferenceDocument('bench-a', ['loss'], 24, 22, '区间倒置')), { code: 'interference_window' });
  assert.throws(() => f.put('int-no-station', 'controller', 20,
    interferenceDocument('bench-zz', ['loss'], 22, 24, '台架不存在')), { code: 'station' });
  assert.throws(() => f.put('int-planner', 'planner', 20,
    interferenceDocument('bench-a', ['loss'], 22, 24, '维护员不能登记独立干扰')), { code: 'scope' });
  assert.throws(() => f.put('reapp-none', 'controller', 21, {
    kind: 'reapprove-expansion', plan: 'neg-work', interference: 'int-missing', note: '无暂停',
  }), { code: 'expansion_state' });
  assert.equal(f.view('interferences', { pool: 'east' }, 21).total, 0);
});

test('a single-channel interval leaves the other quality channel on its original valid basis and only that channel is retested', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-one', 3);
  const work = f.propose('one-work', pkg.id, 10);
  f.approve(work, 11);
  f.stage(work, 'bench-a', pkg, 20);
  const trial = f.activate(work, 'bench-a', 21);
  f.observe(trial, pkg.id, 'profile', 22, { manifest: pkg.manifest, isolated: true }, 21);
  f.observe(trial, pkg.id, 'latency', 22, { value: 17 }, 22); // 现场时间恰在单刻区间
  f.observe(trial, pkg.id, 'loss', 23, { value: 2 }, 23);       // 落在区间外
  f.confirm(trial, 26);
  f.expand(work, 27);

  const reg = f.put('int-one', 'controller', 40,
    interferenceDocument('bench-a', ['latency'], 22, 22, '仅时延通道受干扰'));
  assert.deepEqual(reg.channels, ['latency']);
  assert.equal(reg.matchedCount, 1);
  assert.equal(reg.matched[0].channel, 'latency');
  const blocked = f.view('quality-basis', { plan: 'one-work', station: 'bench-a' }, 40);
  assert.deepEqual(blocked.missing, ['latency']);
  const lossChannel = blocked.channels.find((row) => row.channel === 'loss');
  assert.equal(lossChannel.valid, true);
  assert.equal(lossChannel.candidates[0].source, 'trial');
  assert.equal(lossChannel.candidates[0].usable, true);
  // 视图别名与规范视图返回同一派生结论。
  const aliasView = f.view('evidence-basis', { plan: 'one-work', station: 'bench-a' }, 40);
  assert.equal(aliasView.complete, blocked.complete);

  const sup = f.put('sup-one', 'operator', 42,
    supplementDocument('one-work', 'bench-a', 'int-one', ['latency']));
  const lat = f.put('sup-one-lat', 'operator', 43,
    supplementObservation(f.known['bench-a'], sup, pkg.id, 'latency', 43, 18));
  assert.equal(lat.taintedBy, null);
  f.put('confirm-sup-one', 'controller', 45, {
    kind: 'confirm-supplement', supplement: sup.id, nonce: sup.nonce, note: '单通道补测',
  });
  const basis = f.view('quality-basis', { plan: 'one-work', station: 'bench-a' }, 46);
  assert.equal(basis.complete, true);
  assert.deepEqual(basis.missing, []);
  const reapplied = f.put('reapp-one', 'controller', 47, {
    kind: 'reexpand-plan', plan: 'one-work', interference: 'int-one', note: '别名办理重新核准',
  });
  assert.equal(reapplied.state, 'reapproved');
  assert.equal(f.view('plan', { plan: 'one-work' }, 47).status, 'expanded');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});
