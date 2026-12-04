import { authenticate, parseEnvelope, publicVerifier } from '../protocol/signature.mjs';
import { ensure, fields, indexed, named, option, phrase, time } from '../protocol/value.mjs';
import { familyOf, permit } from './scope.mjs';

const purposes = ['supplier', 'inspector', 'station'];
const maxDays = 180 * 86400000;

export function keyOf(state, id) {
  return indexed(state.keys, id, 'key_unknown', '签名资格');
}

export function registerKey(state, actor, raw, ctx) {
  fields(raw, ['kind', 'purpose', 'family', 'publicKey', 'starts', 'ends', 'note']);
  permit(state, actor, 'admin');
  const purpose = option(raw.purpose, purposes);
  const family = familyOf(state, raw.family).id;
  const { fingerprint } = publicVerifier(raw.publicKey);
  ensure(!Object.values(state.keys).some((item) => item.fingerprint === fingerprint),
    'key_reused', '同一公钥只能登记为一种签名资格');
  const starts = time(raw.starts);
  const ends = time(raw.ends);
  ensure(starts >= ctx.now && starts < ends && ends - starts <= maxDays, 'key_window', '签名资格窗口无效');
  const record = { id: ctx.request, actor, purpose, family, fingerprint, publicKey: raw.publicKey,
    starts, ends, note: phrase(raw.note), withdrawal: null };
  state.keys[record.id] = record;
  return { id: record.id, fingerprint, purpose, starts, ends };
}

export function keyValid(key, at) {
  return key.starts <= at && at < key.ends && !key.withdrawal;
}

export function trustedEnvelope(state, raw, domain, family, signedAt, recordedAt, expected = null, signingDomain = domain) {
  const envelope = parseEnvelope(raw);
  const key = keyOf(state, envelope.key);
  ensure(key.purpose === domain && key.family === family && (!expected || expected === key.id),
    'key_scope', '签名资格与对象不符');
  ensure(signedAt <= recordedAt && keyValid(key, signedAt) && keyValid(key, recordedAt), 'key_inactive', '签名资格当前无法接收证据');
  authenticate(envelope, key.publicKey, signingDomain);
  return key;
}

export function withdrawKey(state, actor, raw, ctx) {
  fields(raw, ['kind', 'key', 'reason']);
  named(raw.key);
  permit(state, actor, 'admin');
  const key = keyOf(state, raw.key);
  ensure(!key.withdrawal, 'key_withdrawn', '该签名资格已经撤信');
  key.withdrawal = { actor, at: ctx.now, reason: phrase(raw.reason) };
  return key;
}
