import { quarantineKey, quarantineRelease } from '../maintenance/incidents.mjs';
import { ensure, fields, named, option, own, page } from '../protocol/value.mjs';
import { permit } from '../trust/scope.mjs';

export function previewImpact(state, actor, raw, at) {
  fields(raw, ['target', 'id'], ['limit', 'after']);
  permit(state, actor, 'admin');
  const kind = option(raw.target, ['release', 'key']);
  const id = named(raw.id);
  const future = structuredClone(state);
  const ctx = { now: at, request: 'preview' };
  const reason = '计划中的隔离或撤信';
  const impact = kind === 'release' ?
    quarantineRelease(future, actor, { kind: 'quarantine-release', release: id, reason }, ctx) :
    quarantineKey(future, actor, { kind: 'withdraw-key', key: id, reason }, ctx);
  const rows = impact.stations.map(({ id, changes }) => {
    const before = own(state.stations, id);
    const after = own(future.stations, id);
    ensure(before && after, 'preview_station', '无法核算台架影响');
    return {
      id, currentBoot: before.boot, resultingBoot: after.boot,
      currentWork: before.reservation?.plan ?? null, remainingWork: after.reservation?.plan ?? null,
      operations: changes.map((change) => change.status), floor: after.floor,
    };
  });
  return {
    kind, id, work: impact.work, releases: impact.releases ?? [id],
    totals: {
      staged: rows.filter((row) => row.operations.includes('cancelled')).length,
      reverted: rows.filter((row) => row.operations.includes('rolled-back')).length,
      blocked: rows.filter((row) => row.operations.includes('blocked')).length,
    },
    ...page(rows, raw),
  };
}
