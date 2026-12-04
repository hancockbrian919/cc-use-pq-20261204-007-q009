import { releaseOf } from '../catalog/releases.mjs';
import { planLive, planOf, recordProgress } from '../campaign/plan.mjs';
import { parseEnvelope } from '../protocol/signature.mjs';
import { digest, ensure, fields, flag, int, named, option, own, phrase, stamp, time } from '../protocol/value.mjs';
import { stationKeyUsable, stationOf, stationRole } from '../stations/slots.mjs';
import { trustedEnvelope } from '../trust/keys.mjs';
import { familyOf } from '../trust/scope.mjs';

export const channels = ['profile', 'latency', 'loss'];

function parseObservation(raw) {
  fields(raw, ['station', 'trial', 'release', 'nonce', 'channel', 'observed', 'evidence']);
  const channel = option(raw.channel, channels);
  const evidence = raw.evidence;
  if (channel === 'profile') {
    fields(evidence, ['manifest', 'isolated']);
    digest(evidence.manifest);
    flag(evidence.isolated);
  } else {
    fields(evidence, ['value']);
    int(evidence.value, 0, channel === 'loss' ? 10000 : 120000);
  }
  return { station: named(raw.station), trial: named(raw.trial), release: named(raw.release),
    nonce: digest(raw.nonce), channel, observed: time(raw.observed), evidence };
}

export function observationMatches(entry, family, release) {
  switch (entry.channel) {
    case 'profile': return entry.evidence.manifest === release.digest && entry.evidence.isolated;
    case 'latency': return entry.evidence.value <= family.latency;
    case 'loss': return entry.evidence.value <= family.loss;
  }
}

export function recordObservation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'receipt']);
  const envelope = parseEnvelope(raw.receipt);
  const entry = parseObservation(envelope.body);
  const station = stationOf(state, entry.station);
  stationRole(state, actor, station, 'operator');
  const trial = station.trial;
  ensure(trial && trial.id === entry.trial && trial.release === entry.release &&
    entry.nonce === trial.nonce, 'trial_binding', '回证未指向当次启动');
  ensure(entry.observed >= trial.activated && entry.observed <= ctx.now && ctx.now < trial.deadline,
    'trial_clock', '回证现场时间或收录时间超出试启窗口');
  ensure(!own(trial.samples, entry.channel), 'trial_duplicate', '同一启动通道已收录回证');
  const plan = planOf(state, trial.plan);
  ensure(planLive(state, plan, ctx.now), 'trial_state', '试启已停止接收现场证据');
  const signer = trustedEnvelope(state, envelope, 'station', station.family, entry.observed, ctx.now, station.key);
  const family = familyOf(state, station.family);
  const release = releaseOf(state, trial.release);
  const passed = observationMatches(entry, family, release);
  const sample = { ...entry, passed, actor, key: signer.id, received: ctx.now, receipt: envelope };
  trial.samples[entry.channel] = sample;
  return { station, trial, sample };
}

export function observationStatus(trial) {
  const missing = channels.filter((channel) => !own(trial.samples, channel));
  const failed = Object.values(trial.samples).filter((entry) => !entry.passed).map((entry) => entry.channel).sort();
  return { missing, failed, complete: missing.length === 0 && failed.length === 0 };
}

export function confirmTrial(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'trial', 'nonce', 'note']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  const trial = station.trial;
  ensure(trial && trial.id === raw.trial && trial.nonce === digest(raw.nonce), 'confirmation_binding', '复核需指向当次启动');
  const plan = planOf(state, trial.plan);
  const entry = own(plan.progress, station.id);
  ensure(actor !== trial.actor && actor !== entry.stagedBy && actor !== plan.owner &&
    !Object.values(trial.samples).some((sample) => sample.actor === actor),
  'confirmation_independent', '试启复核人员须独立于预装、现场回证及工作单申请');
  ensure(ctx.now < trial.deadline && planLive(state, plan, ctx.now) &&
    stationKeyUsable(state, station, ctx.now) && observationStatus(trial).complete,
    'confirmation_evidence', '现场证据不足或已过复核窗口');
  const slot = station.slots[trial.slot];
  ensure(station.boot === trial.slot && slot.version > station.floor && slot.release === trial.release,
    'confirmation_slot', '启动位置与现场证据不一致');
  slot.confirmedAt = ctx.now;
  station.floor = slot.version;
  station.reservation = null;
  station.trial = null;
  const proof = stamp(trial.samples);
  slot.confirmation = { plan: plan.id, trial: trial.id, proof };
  recordProgress(plan, station, { status: 'confirmed', confirmed: ctx.now, confirmedBy: actor,
    note: phrase(raw.note), proof, samples: trial.samples });
  return { id: station.id, plan: plan.id, boot: station.boot, floor: station.floor, proof };
}
