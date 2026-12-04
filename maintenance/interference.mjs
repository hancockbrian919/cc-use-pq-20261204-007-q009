import { expansionUsable, planLive, pilotTally, resolveSuspension, suspendExpansion } from '../campaign/plan.mjs';
import { findInterferenceMatches, interferenceAt, qualityChannels, workQualityBasis } from '../observations/quality.mjs';
import { ensure, fields, list, own, phrase, time } from '../protocol/value.mjs';
import { stationOf, stationRole } from '../stations/slots.mjs';
import { permit } from '../trust/scope.mjs';
import { unwind } from './recovery.mjs';

// 登记一条经独立批准人（主管，controller）确认的干扰记录。
// 记录只陈述“哪台架、哪些质量通道、哪段现场时间”受到共享窗口干扰；
// 它是追加事实，不修改任何已收录签名回证或原审核结论。
export function registerInterference(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'channels', 'from', 'to', 'reason'], ['note']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  const channels = list(raw.channels, 1, qualityChannels.length, (channel) => {
    ensure(typeof channel === 'string' && qualityChannels.includes(channel),
      'interference_channel', '干扰通道只能是 latency 或 loss');
    return channel;
  }, (channel) => channel);
  const from = time(raw.from);
  const to = time(raw.to);
  ensure(from <= to, 'interference_window', '干扰现场时间区间起止无效');
  const reason = phrase(raw.reason);
  const note = raw.note === undefined ? null : phrase(raw.note);
  const record = {
    id: ctx.request, station: station.id, pool: station.pool, family: station.family,
    channels, from, to, reason, note, actor, at: ctx.now,
  };
  state.interferences[record.id] = record;

  const matches = findInterferenceMatches(state, record);

  // 仅当命中的是“已确认试点”的质量读数时，才动摇对应工作单扩面决定的依据。
  const affectedPlans = [...new Set(
    matches.filter((match) => match.workStatus === 'confirmed').map((match) => match.plan))].sort();

  const suspended = [];
  const stations = [];
  for (const planId of affectedPlans) {
    const plan = own(state.plans, planId);
    if (!plan?.expansion) continue;
    const suspension = {
      interference: record.id, plan: planId, station: station.id,
      actor, at: ctx.now, reason, status: 'active',
    };
    if (suspendExpansion(plan, suspension)) {
      suspended.push({ plan: planId, interference: record.id });
    }
    // 扩面决定暂停后，该工作单名下仍占用位置的台架按自身状态安全收尾：
    // 只预装未启动 -> 取消候选；已启动试启 -> 回退可信槽位或标阻塞。
    for (const row of Object.values(state.stations)) {
      if (row.reservation?.plan !== planId) continue;
      const outcome = unwind(state, own(state.stations, row.id), { ...ctx, actor },
        { code: 'interference-registered', note: record.id });
      if (outcome) stations.push({ id: row.id, changes: [outcome] });
    }
  }

  return {
    id: record.id, station: record.station, pool: record.pool, channels: record.channels,
    from: record.from, to: record.to,
    matchedCount: matches.length,
    matched: matches.map((match) => ({ ...match })),
    suspended,
    stations: stations.sort((a, b) => a.id.localeCompare(b.id, 'en')),
  };
}

// 补测合格后，由独立批准人针对同一条干扰暂停重新核准扩面。
export function reapproveExpansion(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'interference', 'note']);
  const plan = own(state.plans, raw.plan);
  ensure(plan, 'plan', '工作单不存在');
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner, 'expansion_state', '扩面重新核准须由独立批准人办理');
  ensure(plan.expansion, 'expansion_state', '工作单尚未办理扩面，无需重新核准');
  const interference = own(state.interferences, raw.interference);
  ensure(interference, 'interference_unknown', '干扰记录不存在');
  const suspension = (plan.expansion.suspensions ?? [])
    .find((item) => item.interference === interference.id && item.status === 'active');
  ensure(suspension, 'expansion_suspension', '该干扰没有待重新核准的扩面暂停');
  // 原计划窗口、批准与版本可用性必须仍然成立；版本被隔离/撤信时此处拒绝，
  // 合法补测也不能恢复已停用的材料。
  ensure(planLive(state, plan, ctx.now), 'plan_release', '原计划窗口或配置版本已不可用，不能重新核准扩面');

  const supplements = Object.values(state.supplements ?? {}).filter((sup) =>
    sup.interference === interference.id && sup.plan === plan.id &&
    sup.station === interference.station && sup.status === 'confirmed');
  const covered = new Set();
  const basisProofs = [];
  for (const sup of supplements) {
    for (const channel of interference.channels) {
      const sample = sup.samples?.[channel];
      ensure(sample && sample.passed, 'supplement_basis', `补测缺少 ${channel} 的合格读数`);
      ensure(!interferenceAt(state, sup.station, channel, sample.observed),
        'supplement_interfered', `补测 ${channel} 现场时间仍落在干扰区间`);
      covered.add(channel);
    }
    basisProofs.push({ id: sup.id, proof: sup.confirmation?.proof ?? null });
  }
  ensure(interference.channels.every((channel) => covered.has(channel)),
    'supplement_basis', '干扰涉及的全部质量通道均须有已确认的合格补测依据');
  const otherActive = (plan.expansion.suspensions ?? [])
    .some((item) => item.status === 'active' && item.interference !== interference.id);
  ensure(!otherActive, 'expansion_suspension', '仍有其他干扰暂停未完成补测与核准');

  const totals = pilotTally(plan);
  ensure(totals.passed >= plan.minimum && !totals.failed &&
    !plan.pilots.some((id) => ['staged', 'trial'].includes(own(plan.progress, id)?.status)),
    'expansion_evidence', '试点门槛或未结试点状态不满足扩面条件');

  const resolution = { actor, at: ctx.now, note: phrase(raw.note), supplements: basisProofs };
  resolveSuspension(plan, interference.id, resolution);
  plan.expansion.reapproval = { actor, at: ctx.now, interference: interference.id,
    note: resolution.note, supplements: basisProofs };

  // 重新核对受影响试点现在的质量依据，随结果返回供主管核对。
  const basis = plan.pilots.map((id) => {
    const work = own(plan.progress, id);
    return work?.status === 'confirmed' ? workQualityBasis(state, plan, id, work) : null;
  }).filter(Boolean);

  return { id: plan.id, state: 'reapproved', interference: interference.id, totals,
    restored: expansionUsable(plan), basis };
}
