import { planOf } from '../campaign/plan.mjs';
import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { ensure, fields, option, own } from '../protocol/value.mjs';
import { stationOf } from '../stations/slots.mjs';
import { permit } from '../trust/scope.mjs';
import { proofView } from './trial-proof.mjs';

function checkFactory(state, slot, station) {
  if (!slot.proof) return { basis: 'initial-factory', recovery: null };
  const recovery = own(state.factoryProofs, slot.proof);
  ensure(recovery?.station === station.id && recovery.at === slot.installedAt,
    'factory_custody', '恢复槽位与登记的工厂来件不一致');
  return { basis: 'recovered-factory', recovery: { ...recovery, proof: slot.proof } };
}

function checkVersion(state, actor, slot, station) {
  const plan = planOf(state, slot.confirmation.plan);
  const release = releaseOf(state, slot.release);
  const detail = own(plan.progress, station.id);
  ensure(plan.approval && plan.release === release.id && plan.manifest === slot.manifest &&
    slot.version === release.version && detail?.confirmed === slot.confirmedAt &&
    detail?.trial === slot.confirmation.trial && detail?.proof === slot.confirmation.proof,
  'slot_custody', '槽位与原批准、启用和复核记录不匹配');
  const proof = proofView(state, actor, { station: station.id, plan: plan.id });
  return { basis: 'reviewed-trial', release: release.id, plan: plan.id, approvedBy: plan.approval.actor,
    confirmedBy: detail.confirmedBy, confirmed: detail.confirmed, proof, usableRelease: releaseAvailable(state, release) };
}

export function slotCustody(state, actor, raw) {
  fields(raw, ['station', 'slot']);
  permit(state, actor, 'auditor');
  const station = stationOf(state, raw.station);
  const position = option(raw.slot, ['a', 'b']);
  const slot = station.slots[position];
  ensure(slot && slot.confirmedAt !== null, 'slot_custody', '此槽位没有可核验的已确认记录');
  ensure(slot.release === null || slot.confirmation, 'slot_custody', '槽位缺少原试启复核');
  const detail = slot.release === null ? checkFactory(state, slot, station) : checkVersion(state, actor, slot, station);
  return { station: station.id, position, active: station.boot === position, version: slot.version,
    floor: station.floor, manifest: slot.manifest, ...detail };
}

export function floorHistory(state) {
  const high = new Map();
  for (const plan of Object.values(state.plans)) {
    const release = own(state.releases, plan.release);
    if (!release) continue;
    for (const [id, record] of Object.entries(plan.progress)) {
      if (record.status === 'confirmed') high.set(id, Math.max(high.get(id) ?? 0, release.version));
    }
  }
  return high;
}
