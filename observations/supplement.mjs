import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { planLive, planOf } from '../campaign/plan.mjs';
import { parseEnvelope } from '../protocol/signature.mjs';
import { digest, ensure, fields, int, own, phrase, stamp, time } from '../protocol/value.mjs';
import { interferenceAt, qualityChannel } from './quality.mjs';
import { stationKeyUsable, stationOf, stationRole } from '../stations/slots.mjs';
import { trustedEnvelope } from '../trust/keys.mjs';
import { familyOf } from '../trust/scope.mjs';

// 补测不重装、不换槽、不提版本下限：它针对依旧处于 confirmed 状态的原配置槽位，
// 用台架当前有效签名资格重新采集受干扰通道的真实回证。
export function startSupplement(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'station', 'interference', 'channels'], ['note']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'operator');
  const record = own(state.interferences, raw.interference);
  ensure(record, 'interference_unknown', '干扰记录不存在，补测须指向已登记干扰');
  ensure(record.station === station.id && record.pool === station.pool,
    'interference_scope', '干扰记录不涉及此台架或班组');
  const channels = Array.isArray(raw.channels) ? raw.channels : [];
  ensure(channels.length >= 1 && channels.length <= record.channels.length,
    'supplement_channels', '补测通道数量无效');
  const chosen = [];
  for (const channel of channels) {
    qualityChannel(channel);
    ensure(record.channels.includes(channel), 'supplement_channels', '补测通道不在干扰记录范围内');
    ensure(!chosen.includes(channel), 'duplicate', '补测通道重复');
    chosen.push(channel);
  }
  const work = own(plan.progress, station.id);
  ensure(work?.status === 'confirmed' && work.trial && work.proof,
    'supplement_target', '该台架在此工作单下尚无已独立确认的原配置');
  const slot = station.slots[work.slot];
  ensure(slot && slot.confirmedAt !== null && slot.release === plan.release &&
    slot.manifest === plan.manifest && work.slot === station.boot,
    'supplement_position', '原确认槽位已不在运行位置，补测只能针对仍处确认状态的原配置');
  const release = releaseOf(state, plan.release);
  ensure(release.version === slot.version && release.version === station.floor,
    'supplement_floor', '原配置版本与台架确认下限不一致');
  ensure(releaseAvailable(state, release), 'release_unavailable',
    '原配置已被隔离或签名资格失效，合法补测也不能恢复已停用的材料');
  ensure(!station.isolation && !station.blocked, 'station_unavailable', '台架已暂停或阻塞，不能补测');
  ensure(stationKeyUsable(state, station, ctx.now), 'station_key', '台架签名资格当前不可用');
  ensure(plan.pool === station.pool && plan.cohort.includes(station.id), 'plan_scope', '台架不在工作单批准范围');

  const family = familyOf(state, station.family);
  const deadline = Math.min(plan.ends, ctx.now + family.sampleTimeout * 1000);
  const nonce = stamp({ supplement: ctx.request, station: station.id, plan: plan.id,
    trial: work.trial, interference: record.id, channels: chosen, started: ctx.now });
  const supplement = {
    id: ctx.request, station: station.id, pool: station.pool, plan: plan.id,
    trial: work.trial, release: plan.release, slot: work.slot, interference: record.id,
    channels: chosen.sort(), actor, at: ctx.now, deadline, nonce,
    samples: {}, status: 'open', confirmation: null,
    note: raw.note === undefined ? '干扰后补采' : phrase(raw.note),
  };
  state.supplements[supplement.id] = supplement;
  return { id: supplement.id, nonce, deadline, channels: supplement.channels,
    station: station.id, plan: plan.id, trial: work.trial, slot: work.slot,
    release: plan.release };
}

function parseSupplementReceipt(raw) {
  fields(raw, ['supplement', 'station', 'plan', 'trial', 'release', 'nonce', 'channel', 'observed', 'evidence']);
  const channel = qualityChannel(raw.channel);
  fields(raw.evidence, ['value']);
  const value = int(raw.evidence.value, 0, channel === 'loss' ? 10000 : 120000);
  return {
    supplement: raw.supplement, station: raw.station, plan: raw.plan, trial: raw.trial,
    release: raw.release, nonce: digest(raw.nonce), channel, observed: time(raw.observed),
    evidence: { value },
  };
}

export function recordSupplementObservation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'receipt']);
  const envelope = parseEnvelope(raw.receipt);
  const entry = parseSupplementReceipt(envelope.body);
  const supplement = own(state.supplements, entry.supplement);
  ensure(supplement && supplement.status === 'open', 'supplement_state', '补测轮次不存在或已结束');
  const station = stationOf(state, supplement.station);
  stationRole(state, actor, station, 'operator');
  ensure(entry.station === supplement.station && entry.plan === supplement.plan &&
    entry.trial === supplement.trial && entry.release === supplement.release &&
    entry.nonce === supplement.nonce, 'supplement_binding', '补测回证未指向当次补采绑定');
  ensure(supplement.channels.includes(entry.channel), 'supplement_channel', '该通道不在本次补测范围');
  ensure(!own(supplement.samples, entry.channel), 'supplement_duplicate', '同一补测通道已收录回证');
  ensure(entry.observed >= supplement.at && entry.observed <= ctx.now && ctx.now < supplement.deadline,
    'supplement_clock', '补测现场时间或收录时间超出补采窗口');
  const plan = planOf(state, supplement.plan);
  ensure(planLive(state, plan, ctx.now), 'trial_state', '工作单已停止接收现场证据');
  const signer = trustedEnvelope(state, envelope, 'station', station.family, entry.observed, ctx.now, station.key);
  const family = familyOf(state, station.family);
  const passed = entry.evidence.value <= family[entry.channel];
  const sample = { ...entry, passed, actor, key: signer.id, received: ctx.now, receipt: envelope };
  supplement.samples[entry.channel] = sample;
  const taint = interferenceAt(state, station.id, entry.channel, entry.observed);
  return { supplement: supplement.id, station: station.id, channel: entry.channel,
    passed, taintedBy: taint?.id ?? null };
}

export function confirmSupplement(state, actor, raw, ctx) {
  fields(raw, ['kind', 'supplement', 'nonce', 'note']);
  const supplement = own(state.supplements, raw.supplement);
  ensure(supplement, 'supplement_unknown', '补测轮次不存在');
  const station = stationOf(state, supplement.station);
  stationRole(state, actor, station, 'controller');
  ensure(supplement.status === 'open', 'supplement_state', '补测已经核准');
  ensure(supplement.nonce === digest(raw.nonce), 'supplement_binding', '补测核准需指向确定的补采范围指纹');
  const plan = planOf(state, supplement.plan);
  ensure(actor !== supplement.actor && actor !== plan.owner &&
    !Object.values(supplement.samples).some((sample) => sample.actor === actor),
  'confirmation_independent', '补测核准人须独立于补采、现场回证与工作单申请');
  const release = releaseOf(state, supplement.release);
  ensure(ctx.now < supplement.deadline && planLive(state, plan, ctx.now) &&
    stationKeyUsable(state, station, ctx.now) && releaseAvailable(state, release) &&
    !station.isolation && !station.blocked && station.boot === supplement.slot,
  'supplement_evidence', '补测窗口、签名资格或原配置可用状态不满足核准条件');
  for (const channel of supplement.channels) {
    const sample = own(supplement.samples, channel);
    ensure(sample, 'supplement_evidence', `补测缺少 ${channel} 通道回证`);
    ensure(sample.passed, 'supplement_result', `补测 ${channel} 读数未达到台架族阈值`);
    ensure(!interferenceAt(state, station.id, channel, sample.observed),
      'supplement_interfered', `补测 ${channel} 的现场时间仍落在干扰区间，不能作为有效依据`);
  }
  const proof = stamp(supplement.samples);
  supplement.status = 'confirmed';
  supplement.confirmation = { actor, at: ctx.now, note: phrase(raw.note), proof };
  const work = own(plan.progress, station.id);
  if (work) {
    work.supplements ??= [];
    work.supplements.push({ id: supplement.id, interference: supplement.interference,
      channels: [...supplement.channels], confirmed: ctx.now, confirmedBy: actor, proof });
  }
  return { id: supplement.id, station: station.id, plan: plan.id, trial: supplement.trial,
    interference: supplement.interference, channels: [...supplement.channels], status: 'confirmed', proof };
}
