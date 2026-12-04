import { freezePlan, planOf, planLive } from '../campaign/plan.mjs';
import { releaseAvailable, releaseOf, suspendRelease } from '../catalog/releases.mjs';
import { ensure, fields, own, page, phrase } from '../protocol/value.mjs';
import { stationKeyUsable, availableSlot, stationOf, stationRole } from '../stations/slots.mjs';
import { withdrawKey } from '../trust/keys.mjs';
import { permit, poolOf } from '../trust/scope.mjs';
import { protectActiveSlot, unwind } from './recovery.mjs';

function impact(state, actor, ctx, cause, affected = new Set(), stationKey = null) {
  const work = [];
  for (const plan of Object.values(state.plans)) {
    if (affected.has(plan.release) && freezePlan(plan, actor, ctx.now, cause.code, cause.note)) work.push(plan.id);
  }
  const outcomes = [];
  for (const station of Object.values(state.stations)) {
    const active = station.boot ? station.slots[station.boot] : null;
    const candidate = station.reservation ? station.slots[station.reservation.slot] : null;
    const cannotUseBase = station.trial && !availableSlot(state, station.slots[station.trial.previous]);
    const changes = [];
    if (candidate && (affected.has(candidate.release) || station.key === stationKey || cannotUseBase ||
      (active && !station.trial && affected.has(active.release)))) {
      changes.push(unwind(state, station, { ...ctx, actor }, cause));
    }
    if (!station.trial && station.boot && active?.release && !releaseAvailable(state, releaseOf(state, active.release))) {
      const result = protectActiveSlot(state, station, { ...ctx, actor }, cause);
      if (result) changes.push(result);
    }
    if (changes.length) outcomes.push({ id: station.id, changes });
  }
  return { work: work.sort(), stations: outcomes.sort((a, b) => a.id.localeCompare(b.id, 'en')) };
}

export function quarantineRelease(state, actor, raw, ctx) {
  const release = suspendRelease(state, actor, raw, ctx);
  const cause = { code: 'release-quarantined', note: release.quarantine.reason };
  return { release: release.id, ...impact(state, actor, ctx, cause, new Set([release.id])) };
}

export function quarantineKey(state, actor, raw, ctx) {
  const key = withdrawKey(state, actor, raw, ctx);
  const affected = Object.values(state.releases).filter((entry) => entry.supplier === key.id || entry.inspector === key.id);
  const releaseIds = affected.map((entry) => entry.id).sort();
  const cause = { code: 'key-withdrawn', note: key.withdrawal.reason };
  return { key: key.id, releases: releaseIds,
    ...impact(state, actor, ctx, cause, new Set(releaseIds), key.purpose === 'station' ? key.id : null) };
}

export function haltExpansion(state, plan, failedStation, ctx) {
  if (!plan.expansion || plan.freeze) return null;
  const cause = { code: 'expanded-health-failed', note: failedStation };
  freezePlan(plan, ctx.actor, ctx.now, cause.code, cause.note);
  const outcomes = [];
  for (const station of Object.values(state.stations)) {
    if (station.reservation?.plan === plan.id) outcomes.push(unwind(state, station, ctx, cause));
  }
  return { id: plan.id, outcomes };
}

export function cancelPlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'reason']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner && !plan.freeze, 'plan_state', '只能独立停止尚未冻结的工作单');
  const reason = phrase(raw.reason);
  const cause = { code: 'plan-cancelled', note: reason };
  freezePlan(plan, actor, ctx.now, cause.code, reason);
  const outcomes = [];
  for (const station of Object.values(state.stations)) {
    if (station.reservation?.plan === plan.id) outcomes.push(unwind(state, station, { ...ctx, actor }, cause));
  }
  return { id: plan.id, outcomes };
}

export function stopTrial(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'trial', 'reason']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'operator');
  ensure(station.trial?.id === raw.trial && station.trial, 'trial_binding', '尚无指定试启可停止');
  return unwind(state, station, { ...ctx, actor }, { code: 'operator-stop', note: phrase(raw.reason) });
}

function scheduledCause(state, station, now) {
  if (!station.reservation) return null;
  const plan = planOf(state, station.reservation.plan);
  if (!planLive(state, plan, now)) return 'plan-closed';
  if (station.trial && station.trial.deadline <= now) return 'trial-timeout';
  if (!stationKeyUsable(state, station, now)) return 'station-key-inactive';
  return null;
}

export function sweepPool(state, actor, raw, ctx) {
  fields(raw, ['kind', 'pool', 'note'], ['limit', 'after']);
  const pool = poolOf(state, raw.pool);
  permit(state, actor, 'controller', pool.id);
  const note = phrase(raw.note);
  const candidates = Object.values(state.stations).filter((row) => row.pool === pool.id)
    .map((row) => ({ id: row.id, cause: scheduledCause(state, row, ctx.now) })).filter((row) => row.cause);
  const selection = page(candidates, raw, 40);
  const outcomes = selection.items.map(({ id, cause }) =>
    unwind(state, own(state.stations, id), { ...ctx, actor }, { code: cause, note }));
  return { pool: pool.id, outcomes, next: selection.next, total: selection.total };
}
