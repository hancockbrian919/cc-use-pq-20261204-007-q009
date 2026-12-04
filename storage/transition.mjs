import { approvePlan, expandPlan, planOf, submitPlan } from '../campaign/plan.mjs';
import { activateTrial, stageBundle } from '../campaign/staging.mjs';
import { acceptRelease } from '../catalog/releases.mjs';
import { cancelPlan, haltExpansion, quarantineKey, quarantineRelease, stopTrial, sweepPool } from '../maintenance/incidents.mjs';
import { registerInterference, reapproveExpansion } from '../maintenance/interference.mjs';
import { clearStation, isolateStation } from '../maintenance/isolation.mjs';
import { recoverFactory, unwind } from '../maintenance/recovery.mjs';
import { confirmTrial, recordObservation } from '../observations/receipt.mjs';
import { confirmSupplement, recordSupplementObservation, startSupplement } from '../observations/supplement.mjs';
import { interferenceAt } from '../observations/quality.mjs';
import { ensure, fields, named, own, time } from '../protocol/value.mjs';
import { enrollStation, rebindStation } from '../stations/slots.mjs';
import { registerKey } from '../trust/keys.mjs';
import { loadRoster, permit } from '../trust/scope.mjs';

function observe(state, actor, raw, ctx) {
  const { station, trial, sample } = recordObservation(state, actor, raw, ctx);
  const tainted = interferenceAt(state, station.id, sample.channel, sample.observed);
  const result = { station: station.id, trial: trial.id, channel: sample.channel,
    passed: sample.passed, taintedBy: tainted?.id ?? null };
  if (!sample.passed) {
    const recovery = unwind(state, station, { ...ctx, actor }, { code: 'health-failed', note: sample.channel });
    const halted = haltExpansion(state, planOf(state, trial.plan), station.id, { ...ctx, actor });
    return halted ? { ...result, recovery, halted } : { ...result, recovery };
  }
  return result;
}

const handlers = {
  'register-key': registerKey,
  'withdraw-key': quarantineKey,
  'enroll-station': enrollStation,
  'rebind-station': rebindStation,
  'accept-release': acceptRelease,
  'quarantine-release': quarantineRelease,
  'submit-plan': submitPlan,
  'approve-plan': approvePlan,
  'expand-plan': expandPlan,
  'reapprove-expansion': reapproveExpansion,
  'cancel-plan': cancelPlan,
  'stage': stageBundle,
  'activate': activateTrial,
  'observe': observe,
  'confirm': confirmTrial,
  'register-interference': registerInterference,
  'record-interference': registerInterference,
  'start-supplement': startSupplement,
  'start-retest': startSupplement,
  'supplement-observe': recordSupplementObservation,
  'retest-observe': recordSupplementObservation,
  'confirm-supplement': confirmSupplement,
  'confirm-retest': confirmSupplement,
  'reapprove-expansion': reapproveExpansion,
  're-approve-expansion': reapproveExpansion,
  'reexpand-plan': reapproveExpansion,
  'stop-trial': stopTrial,
  'sweep': sweepPool,
  'recover-factory': recoverFactory,
  'isolate-station': isolateStation,
  'clear-station': clearStation,
};

export function transition(state, entry) {
  const now = time(entry.at);
  const request = named(entry.request);
  const actor = named(entry.actor);
  const material = entry.material;
  ensure(material && Object.getPrototypeOf(material) === Object.prototype, 'operation', '办理材料需要 JSON 对象');
  if (state === null) {
    fields(material, ['kind', 'roster']);
    ensure(material.kind === 'initialize', 'initialization', '请先登记台账名册');
    const roster = loadRoster(material.roster);
    const first = { roster, now, keys: {}, releases: {}, stations: {}, plans: {}, factoryProofs: {}, isolations: {}, clearanceProofs: {}, interferences: {}, supplements: {} };
    permit(first, actor, 'admin');
    return { state: first, answer: { site: roster.site, status: 'ready' } };
  }
  ensure(now >= state.now, 'clock_order', '办理收录时间不能回退');
  ensure(typeof material.kind === 'string', 'operation', '缺少操作类型');
  const handler = own(handlers, material.kind);
  ensure(handler, 'operation', '无此办理事项');
  const answer = handler(state, actor, material, { now, request });
  state.now = now;
  return { state, answer };
}
