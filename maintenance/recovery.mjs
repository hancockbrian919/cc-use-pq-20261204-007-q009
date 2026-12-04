import { planOf, recordProgress } from '../campaign/plan.mjs';
import { digest, ensure, fields, own, phrase, stamp } from '../protocol/value.mjs';
import { availableSlot, discardCandidate, factory, otherSlot, stationOf, stationRole } from '../stations/slots.mjs';

function causeRecord(ctx, cause, note) {
  return { at: ctx.now, actor: ctx.actor, request: ctx.request, cause, note };
}

function recordFallback(state, station, preferred, ctx, cause, prior) {
  const slot = [preferred, otherSlot(preferred)].find((key) => availableSlot(state, station.slots[key])) ?? null;
  const incident = causeRecord(ctx, cause.code, cause.note);
  station.boot = slot;
  station.blocked = slot ? null : incident;
  station.lastMaintenance = { ...incident, kind: 'fallback', prior, slot };
  return { station: station.id, status: slot ? 'rolled-back' : 'blocked', boot: slot, floor: station.floor };
}

export function unwind(state, station, ctx, cause) {
  const reservation = station.reservation;
  if (!reservation) return null;
  const plan = planOf(state, reservation.plan);
  const trial = station.trial;
  const previousState = own(plan.progress, station.id);
  const prior = station.slots[reservation.slot].release;
  discardCandidate(station);
  station.trial = null;
  const result = trial ? recordFallback(state, station, trial.previous, ctx, cause, prior) :
    { station: station.id, status: 'cancelled', boot: station.boot, floor: station.floor };
  const event = causeRecord(ctx, cause.code, cause.note);
  recordProgress(plan, station, { ...previousState, status: result.status, stop: event,
    samples: trial?.samples ?? {}, proof: trial ? stamp(trial.samples) : null });
  if (!trial) station.lastMaintenance = { ...event, kind: 'discard', prior, slot: station.boot };
  return result;
}

export function protectActiveSlot(state, station, ctx, cause) {
  if (!station.boot || !station.slots[station.boot] || availableSlot(state, station.slots[station.boot])) return null;
  const prior = station.slots[station.boot].release;
  return recordFallback(state, station, otherSlot(station.boot), ctx, cause, prior);
}

export function recoverFactory(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'proof', 'reason']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  ensure(station.blocked && !station.reservation && !station.trial && !station.boot,
    'recovery_state', '仅可为无可用槽位的台架办理工厂恢复');
  const proof = digest(raw.proof);
  ensure(!own(state.factoryProofs, proof), 'recovery_proof', '工厂恢复凭据已用过');
  const reason = phrase(raw.reason);
  state.factoryProofs[proof] = { station: station.id, at: ctx.now, actor };
  const slot = Object.keys(station.slots).find((key) => station.slots[key] === null) ??
    Object.keys(station.slots).sort((a, b) => station.slots[a].installedAt - station.slots[b].installedAt)[0];
  station.slots[slot] = factory(ctx.now, proof);
  const prior = station.blocked;
  station.boot = slot;
  station.blocked = null;
  station.lastMaintenance = { ...causeRecord({ ...ctx, actor }, 'factory', reason), kind: 'factory',
    prior, slot, proof, floor: station.floor };
  return { station: station.id, status: 'factory', boot: slot, floor: station.floor };
}
