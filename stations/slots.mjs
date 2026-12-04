import { releaseAvailable } from '../catalog/releases.mjs';
import { digest, ensure, fields, indexed, own, phrase } from '../protocol/value.mjs';
import { keyOf, keyValid } from '../trust/keys.mjs';
import { familyOf, permit, poolOf } from '../trust/scope.mjs';

export function stationOf(state, id) {
  return indexed(state.stations, id, 'station', '台架');
}

export const otherSlot = (slot) => slot === 'a' ? 'b' : 'a';

export function factory(at, proof = null) {
  return { release: null, version: 0, manifest: null, installedAt: at, confirmedAt: at, proof };
}

function stationCredential(state, family, id, now, except = null) {
  const key = keyOf(state, id);
  ensure(key.family === family && key.purpose === 'station' && keyValid(key, now),
    'station_key', '台架签名资格与台架族或当前时间不匹配');
  ensure(!Object.values(state.stations).some((item) => item.id !== except && item.key === key.id),
    'station_key_used', '台架签名资格已绑定至另一台架');
  return key.id;
}

export function enrollStation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'pool', 'label', 'key']);
  const pool = poolOf(state, raw.pool);
  permit(state, actor, 'maintainer', pool.id);
  const family = familyOf(state, pool.family);
  ensure(Object.values(state.stations).filter((item) => item.family === family.id).length < family.stationLimit,
    'station_limit', '此台架族已达到登记上限');
  const key = stationCredential(state, family.id, raw.key, ctx.now);
  const station = { id: ctx.request, pool: pool.id, family: family.id, label: phrase(raw.label), key,
    slots: { a: factory(ctx.now), b: null }, boot: 'a', floor: 0, reservation: null, trial: null,
    blocked: null, isolation: null, lastMaintenance: null };
  state.stations[station.id] = station;
  return { id: station.id, pool: station.pool, boot: station.boot, floor: station.floor };
}

export function rebindStation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'station', 'key', 'reason', 'proof']);
  const station = stationOf(state, raw.station);
  permit(state, actor, 'controller', station.pool);
  ensure(!station.reservation && !station.trial, 'station_busy', '台架有待办理的更新');
  const old = keyOf(state, station.key);
  ensure(!keyValid(old, ctx.now), 'station_key_live', '原签名资格尚可使用');
  const key = stationCredential(state, station.family, raw.key, ctx.now, station.id);
  ensure(key !== old.id, 'station_key', '应使用新登记的签名资格');
  station.key = key;
  station.lastMaintenance = { actor, at: ctx.now, kind: 'rebind', prior: old.id,
    next: key, reason: phrase(raw.reason), proof: digest(raw.proof) };
  return { id: station.id, previous: old.id, key };
}

export function availableSlot(state, slot) {
  return Boolean(slot && slot.confirmedAt !== null &&
    (slot.release === null || releaseAvailable(state, own(state.releases, slot.release))));
}

export function stableSlot(state, station) {
  ensure(!station.blocked && !station.isolation && !station.trial && station.boot && availableSlot(state, station.slots[station.boot]),
    'station_unavailable', '现场没有可确认的稳定运行位置');
  return station.boot;
}

export function installCandidate(station, release, file, plan, ctx) {
  const slot = otherSlot(station.boot);
  station.slots[slot] = { release: release.id, version: release.version, manifest: release.digest,
    installedAt: ctx.now, confirmedAt: null, proof: file.digest };
  station.reservation = { plan: plan.id, slot, stage: ctx.request, stagedAt: ctx.now };
  return station.reservation;
}

export function discardCandidate(station) {
  const reservation = station.reservation;
  if (reservation) {
    station.slots[reservation.slot] = null;
    station.reservation = null;
  }
  return reservation;
}

export function stationRole(state, actor, station, role) {
  return permit(state, actor, role, station.pool);
}

export function stationKeyUsable(state, station, now) {
  return keyValid(keyOf(state, station.key), now);
}

