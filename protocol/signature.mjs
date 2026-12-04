import { createPublicKey, verify } from 'node:crypto';
import { canonical, checksum, encoded, ensure, fields, named } from './value.mjs';

export function publicVerifier(encodedKey) {
  const bytes = encoded(encodedKey, 44);
  ensure(bytes.length === 44, 'public_key', '需要一把 Ed25519 公钥');
  let key;
  try {
    key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  } catch {
    ensure(false, 'public_key', '公钥格式无效');
  }
  ensure(key.asymmetricKeyType === 'ed25519' && key.export({ type: 'spki', format: 'der' }).equals(bytes),
    'public_key', '需要规范 Ed25519 公钥');
  return { key, fingerprint: checksum(bytes) };
}

export function signatureBytes(domain, body) {
  return Buffer.from('bench-update/v1/' + domain + '\u0000' + canonical(body), 'utf8');
}

export function parseEnvelope(raw) {
  fields(raw, ['key', 'body', 'signature']);
  named(raw.key);
  ensure(encoded(raw.signature, 64).length === 64, 'signature', '签名长度无效');
  ensure(raw.body && Object.getPrototypeOf(raw.body) === Object.prototype, 'body', '签名正文必须是对象');
  return raw;
}

export function authenticate(raw, publicKey, domain) {
  const { key } = publicVerifier(publicKey);
  ensure(verify(null, signatureBytes(domain, raw.body), key, encoded(raw.signature, 64)),
    'signature', '签名与正文不匹配');
}
