import { pilotTally, planLive, planOf, slotEntitlement, expansionUsable } from '../campaign/plan.mjs';
import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { observationStatus } from '../observations/receipt.mjs';
import { findInterferenceMatches, interferenceAt, workQualityBasis } from '../observations/quality.mjs';
import { ensure, fields, named, option, own, page, stamp, time } from '../protocol/value.mjs';
import { authenticate } from '../protocol/signature.mjs';
import { availableSlot, stableSlot, stationKeyUsable, stationOf } from '../stations/slots.mjs';
import { keyOf, keyValid } from '../trust/keys.mjs';
import { actorOf, mayInspect, permit, poolOf } from '../trust/scope.mjs';
import { slotCustody } from './custody.mjs';
import { previewImpact } from './impact.mjs';
import { proofView } from './trial-proof.mjs';

function scope(state, actor, pool) {
  ensure(mayInspect(state, actor, pool), 'scope', '不能查看此班组的办理记录');
}

function stationView(state, actor, raw, at) {
  fields(raw, ['station']);
  const station = stationOf(state, raw.station);
  scope(state, actor, station.pool);
  const trial = station.trial ? {
    id: station.trial.id, activated: station.trial.activated, deadline: station.trial.deadline,
    overdue: at >= station.trial.deadline, ...observationStatus(station.trial),
  } : null;
  const slots = Object.fromEntries(Object.entries(station.slots).map(([slot, entry]) => [
    slot, entry ? { ...entry, available: availableSlot(state, entry) } : null,
  ]));
  return {
    id: station.id, pool: station.pool, label: station.label, key: station.key, keyUsable: stationKeyUsable(state, station, at),
    slots, trial, boot: station.boot, floor: station.floor, reservation: station.reservation,
    blocked: station.blocked,
    isolation: station.isolation ? own(state.isolations, station.isolation)?.reason : null, lastMaintenance: station.lastMaintenance,
  };
}

function status(state, plan, at) {
  if (plan.freeze) return 'frozen';
  if (at >= plan.ends) return 'elapsed';
  if (!plan.approval) return 'proposed';
  if (!planLive(state, plan, at)) return at < plan.starts ? 'scheduled' : 'unavailable';
  if (plan.expansion && !expansionUsable(plan)) return 'expansion-suspended';
  return plan.expansion ? 'expanded' : 'pilot';
}

function stationProgress(state, stationId, progress) {
  if (!progress) return null;
  const { samples, ...detail } = progress;
  return { ...detail, observations: Object.values(samples ?? {}).map((sample) => ({
    channel: sample.channel, passed: sample.passed, observed: sample.observed, received: sample.received, key: sample.key,
    taintedBy: interferenceAt(state, stationId, sample.channel, sample.observed)?.id ?? null,
  })) };
}

function planView(state, actor, raw, at) {
  fields(raw, ['plan'], ['limit', 'after']);
  const plan = planOf(state, raw.plan);
  scope(state, actor, plan.pool);
  const rows = plan.cohort.map((id) => ({
    id, pilot: plan.pilots.includes(id), progress: stationProgress(state, id, own(plan.progress, id)),
  }));
  return { id: plan.id, pool: plan.pool, release: plan.release, status: status(state, plan, at),
    starts: plan.starts, ends: plan.ends, approval: plan.approval, expansion: plan.expansion, freeze: plan.freeze,
    pilots: pilotTally(plan), ...page(rows, raw) };
}

function loadView(state, actor, raw, at) {
  fields(raw, ['pool'], ['limit', 'after']);
  const pool = poolOf(state, raw.pool);
  scope(state, actor, pool.id);
  const selected = Object.values(state.stations).filter((row) => row.pool === pool.id);
  const occupied = selected.filter((row) => row.reservation);
  const rows = occupied.map((row) => {
    const plan = planOf(state, row.reservation.plan);
    const overdue = (row.trial && row.trial.deadline <= at) || !planLive(state, plan, at) ||
      !stationKeyUsable(state, row, at);
    return { id: row.id, plan: plan.id, status: row.trial ? 'trial' : 'staged', overdue: Boolean(overdue) };
  });
  return { pool: pool.id, capacity: pool.trialLimit, occupied: rows.length,
    awaitingReconciliation: rows.filter((row) => row.overdue).length,
    blocked: selected.filter((row) => row.blocked).length, ...page(rows, raw) };
}

function eligible(state, actor, raw, at) {
  fields(raw, ['plan', 'station']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  scope(state, actor, plan.pool);
  scope(state, actor, station.pool);
  try {
    ensure(!station.reservation && !station.trial, 'station_busy', '已有待办工作');
    stableSlot(state, station);
    slotEntitlement(state, plan, station, at);
    ensure(stationKeyUsable(state, station, at), 'station_key', '台架签名资格当前不可用');
    ensure(releaseOf(state, plan.release).version > station.floor, 'rollback_floor', '版本未高于安全下限');
    return { eligible: true, plan: plan.id, station: station.id, floor: station.floor };
  } catch (error) {
    if (!error.code) throw error;
    return { eligible: false, plan: plan.id, station: station.id, reason: error.code, floor: station.floor };
  }
}

function releaseEvidence(state, actor, raw, at) {
  fields(raw, ['release']);
  permit(state, actor, 'auditor');
  const release = releaseOf(state, raw.release);
  const supplier = keyOf(state, release.supplier);
  const inspector = keyOf(state, release.inspector);
  authenticate(release.artifact, supplier.publicKey, 'supplier');
  authenticate(release.inspection, inspector.publicKey, 'inspector');
  ensure(stamp(release.artifact.body) === release.digest && release.report.manifest === release.digest,
    'attestation_binding', '检验凭据未指向原清单');
  return { id: release.id, version: release.version, manifest: release.digest, verified: true,
    eligible: releaseAvailable(state, release), received: release.received, quarantine: release.quarantine,
    signers: [supplier, inspector].map((key) => ({
      id: key.id, purpose: key.purpose, fingerprint: key.fingerprint, current: keyValid(key, at),
      withdrawal: key.withdrawal,
    })), baseline: release.report.baseline, checks: release.report.checks };
}

function plansView(state, actor, raw, at) {
  fields(raw, ['pool'], ['after', 'limit', 'status']);
  const pool = poolOf(state, raw.pool);
  scope(state, actor, pool.id);
  const wanted = raw.status === undefined ? null :
    option(raw.status, ['proposed', 'scheduled', 'unavailable', 'pilot', 'expanded', 'expansion-suspended', 'elapsed', 'frozen']);
  const rows = Object.values(state.plans).filter((row) => row.pool === pool.id).map((row) => ({
    id: row.id, release: row.release, starts: row.starts, ends: row.ends, owner: row.owner,
    state: status(state, row, at), totals: pilotTally(row),
  }));
  return { pool: pool.id, ...page(rows.filter((row) => !wanted || row.state === wanted), raw) };
}

function isolationView(state, actor, raw) {
  fields(raw, ['station'], ['after', 'limit']);
  const station = stationOf(state, raw.station);
  scope(state, actor, station.pool);
  const entries = Object.values(state.isolations).filter((row) => row.station === station.id).map((row) => {
    const { cleared, ...item } = row;
    if (!cleared) return { ...item, cleared: null };
    const { evidence, ...summary } = cleared;
    return { ...item, cleared: summary };
  });
  return { station: station.id, current: station.isolation, ...page(entries, raw) };
}

function interferenceSummary(state, record) {
  const matches = findInterferenceMatches(state, record);
  const supplements = Object.values(state.supplements ?? {})
    .filter((sup) => sup.interference === record.id)
    .map((sup) => ({ id: sup.id, plan: sup.plan, station: sup.station, channels: sup.channels,
      status: sup.status, confirmed: sup.confirmation?.at ?? null, proof: sup.confirmation?.proof ?? null }));
  const suspensions = Object.values(state.plans)
    .flatMap((plan) => (plan.expansion?.suspensions ?? [])
      .filter((item) => item.interference === record.id)
      .map((item) => ({ plan: plan.id, status: item.status, actor: item.actor, at: item.at,
        resolution: item.resolution ? { actor: item.resolution.actor, at: item.resolution.at } : null })));
  return { ...record, matchedCount: matches.length, matches, supplements, suspensions };
}

function interferencesView(state, actor, raw) {
  fields(raw, [], ['pool', 'station', 'limit', 'after']);
  let records = Object.values(state.interferences ?? {});
  if (raw.station !== undefined) {
    const station = stationOf(state, raw.station);
    scope(state, actor, station.pool);
    records = records.filter((row) => row.station === station.id);
  } else if (raw.pool !== undefined) {
    const pool = poolOf(state, raw.pool);
    scope(state, actor, pool.id);
    records = records.filter((row) => row.pool === pool.id);
  } else {
    ensure(actorOf(state, actor).roles.includes('auditor'), 'scope', '请指定班组或台架，或使用审计人员查询全部干扰记录');
  }
  const rows = records.map((record) => {
    const { matches, supplements, suspensions, ...summary } = interferenceSummary(state, record);
    return { ...summary, matchedCount: matches.length,
      supplementCount: supplements.length,
      unresolved: suspensions.some((item) => item.status === 'active') };
  });
  return { ...page(rows, raw) };
}

function interferenceViewDetail(state, actor, raw) {
  fields(raw, ['id']);
  const record = own(state.interferences, named(raw.id));
  ensure(record, 'interference_unknown', '干扰记录不存在');
  scope(state, actor, record.pool);
  return interferenceSummary(state, record);
}

function qualityBasisView(state, actor, raw) {
  fields(raw, ['plan', 'station']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  scope(state, actor, plan.pool);
  scope(state, actor, station.pool);
  const work = own(plan.progress, station.id);
  ensure(work, 'plan_station_used', '此工作单台架尚无办理事实');
  const basis = workQualityBasis(state, plan, station.id, work);
  const supplements = (work.supplements ?? []).map((item) => ({ ...item }));
  return { plan: plan.id, station: station.id, status: work.status, trial: work.trial,
    confirmedBy: work.confirmedBy ?? null, confirmed: work.confirmed ?? null,
    originalProof: work.proof ?? null, supplements, ...basis };
}

function supplementView(state, actor, raw) {
  fields(raw, ['id']);
  const supplement = own(state.supplements ?? {}, named(raw.id));
  ensure(supplement, 'supplement_unknown', '补测轮次不存在');
  scope(state, actor, supplement.pool);
  const { samples, ...detail } = supplement;
  return { ...detail,
    observations: Object.values(samples).map((sample) => ({
      channel: sample.channel, passed: sample.passed, observed: sample.observed, received: sample.received,
      value: sample.evidence.value, key: sample.key,
      taintedBy: interferenceAt(state, supplement.station, sample.channel, sample.observed)?.id ?? null,
    })) };
}

const views = {
  station: stationView, plan: planView, plans: plansView, 'pool-load': loadView,
  'slot-custody': slotCustody, 'station-isolations': isolationView, 'trial-proof': proofView, 'preview-impact': previewImpact,
  eligibility: eligible, 'release-evidence': releaseEvidence,
  interferences: interferencesView, interference: interferenceViewDetail,
  'interference-detail': interferenceViewDetail,
  'quality-basis': qualityBasisView, 'evidence-basis': qualityBasisView,
  supplement: supplementView, retest: supplementView,
};

export function query(state, actor, document, current) {
  ensure(state, 'initialization', '台账尚未初始化');
  actorOf(state, actor);
  fields(document, ['view', 'args']);
  const view = own(views, named(document.view));
  ensure(view, 'view', '无此查询');
  const at = time(current);
  ensure(at >= state.now, 'as_of', '较早时点请指定历史流水位置');
  return view(state, actor, document.args, at);
}
