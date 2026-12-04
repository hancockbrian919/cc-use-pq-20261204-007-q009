import { canonical, digest, ensure, fields, int, list, named, stamp, time } from '../protocol/value.mjs';
import { permit } from '../trust/scope.mjs';
import { transition } from './transition.mjs';

export const genesis = '0'.repeat(64);
export const archiveLimit = 750;
export const archiveBytes = 12 * 1024 * 1024;

export function origin() {
  return { seq: 0, hash: genesis, state: null };
}

export function fromRow(row) {
  return {
    seq: row.seq, prev: row.prev, actor: row.actor, request: row.request, at: row.at,
    material: JSON.parse(row.material), answer: JSON.parse(row.answer), hash: row.hash,
  };
}

export function advance(known, entry) {
  const { hash, ...body } = entry;
  ensure(entry.seq === known.seq + 1 && entry.prev === known.hash && stamp(body) === hash,
    'event_integrity', '流水缺失或摘要不匹配');
  const updated = transition(known.state, entry);
  ensure(canonical(updated.answer) === canonical(entry.answer), 'event_answer', '重算办理结果与历史不一致');
  return { seq: entry.seq, hash, state: updated.state };
}

function parseEvent(raw) {
  fields(raw, ['seq', 'prev', 'actor', 'request', 'at', 'material', 'answer', 'hash']);
  int(raw.seq, 1, archiveLimit);
  digest(raw.prev);
  digest(raw.hash);
  named(raw.actor);
  named(raw.request);
  time(raw.at);
  return raw;
}

export function validateArchive(bundle, anchor, actor) {
  fields(bundle, ['format', 'events']);
  fields(anchor, ['seq', 'hash']);
  ensure(bundle.format === 1, 'archive_format', '归档版本不支持');
  const length = int(anchor.seq, 1, archiveLimit);
  digest(anchor.hash);
  const entries = list(bundle.events, length, length, parseEvent, (row) => row.request);
  const verified = entries.reduce(advance, origin());
  ensure(verified.hash === anchor.hash, 'archive_anchor', '归档未匹配独立保存的检查点');
  permit(verified.state, actor, 'auditor');
  return { ...verified, entries };
}

export function archive(events) {
  const bundle = { format: 1, events };
  ensure(Buffer.byteLength(canonical(bundle)) <= archiveBytes, 'archive_size', '归档超过读取边界');
  return bundle;
}
