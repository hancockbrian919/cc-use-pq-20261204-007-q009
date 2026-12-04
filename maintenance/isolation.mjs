import { parseEnvelope } from '../protocol/signature.mjs';
import { digest, ensure, fields, named, own, phrase, time } from '../protocol/value.mjs';
import { availableSlot, stationOf, stationRole } from '../stations/slots.mjs';
import { trustedEnvelope } from '../trust/keys.mjs';
import { unwind } from './recovery.mjs';

export function isolateStation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'reason']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  ensure(!station.isolation, 'isolation_exists', '台架已暂停现场更新');
  const reason = phrase(raw.reason);
  const cleanup = unwind(state, station, { ...ctx, actor }, { code: 'station-isolated', note: reason });
  const isolation = { id: ctx.request, station: station.id, pool: station.pool, actor, at: ctx.now,
    reason, slot: station.boot, cleared: null };
  station.isolation = isolation.id;
  state.isolations[isolation.id] = isolation;
  return { id: isolation.id, station: station.id, cleanup, boot: station.boot, floor: station.floor };
}

function validateBinding(body, station, isolation, now) {
  fields(body, ['station', 'isolation', 'slot', 'manifest', 'observed', 'proof']);
  ensure(named(body.station) === station.id && named(body.isolation) === isolation.id && body.slot === station.boot,
    'clearance_binding', '解除记录必须指向当前台架、暂停记录与槽位');
  ensure(body.manifest === station.slots[station.boot].manifest, 'clearance_manifest', '现场凭证的版本不符');
  const observed = time(body.observed);
  ensure(observed >= isolation.at && observed <= now, 'clearance_time', '需要暂停发生后的现场证据');
  return { observed, proof: digest(body.proof) };
}

export function clearStation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'isolation', 'evidence', 'note']);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  const isolation = own(state.isolations, named(raw.isolation));
  ensure(isolation && station.isolation === isolation.id && !isolation.cleared && actor !== isolation.actor,
    'clearance_decision', '解除判断须独立且针对当前暂停记录');
  ensure(station.boot && !station.blocked && availableSlot(state, station.slots[station.boot]),
    'clearance_unavailable', '现场仍无可信槽位，须先完成恢复');
  const signed = parseEnvelope(raw.evidence);
  const { observed, proof } = validateBinding(signed.body, station, isolation, ctx.now);
  ensure(!own(state.clearanceProofs, proof), 'clearance_proof', '同一现场证据不能解除多次暂停');
  const key = trustedEnvelope(state, signed, 'station', station.family, observed, ctx.now, station.key, 'station-clearance');
  const note = phrase(raw.note);
  state.clearanceProofs[proof] = isolation.id;
  isolation.cleared = { actor, at: ctx.now, observed, proof, key: key.id, note, evidence: signed };
  station.isolation = null;
  return { id: isolation.id, station: station.id, boot: station.boot, status: 'cleared' };
}
