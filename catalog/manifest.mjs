import { checksum, digest, encoded, ensure, fields, int, list, named, order, phrase, stamp, time } from '../protocol/value.mjs';

export const maxBundleBytes = 64 * 1024;
const maxItemBytes = 24 * 1024;

function fileId(value) {
  ensure(typeof value === 'string' && /^(?:[a-z][a-z0-9-]{0,23}\/){0,2}[a-z][a-z0-9-]{0,32}\.cfg$/.test(value),
    'member_name', '仅支持规范的合成 cfg 条目标识');
  return value;
}

function member(raw) {
  fields(raw, ['path', 'bytes', 'sha256']);
  return { path: fileId(raw.path), bytes: int(raw.bytes, 1, maxItemBytes), sha256: digest(raw.sha256) };
}

export function parseManifest(raw) {
  fields(raw, ['id', 'family', 'version', 'creator', 'signedAt', 'files']);
  const files = list(raw.files, 1, 32, member, (row) => row.path);
  ensure(files.every((row, index) => index === 0 || order(files[index - 1].path, row.path) < 0),
    'member_order', '清单条目需要按名称排序');
  ensure(files.reduce((sum, row) => sum + row.bytes, 0) <= maxBundleBytes, 'bundle_size', '合成配置包超过限额');
  return { id: named(raw.id), family: named(raw.family), version: int(raw.version, 1, 2147483647),
    creator: phrase(raw.creator, 70), signedAt: time(raw.signedAt), files, digest: stamp(raw) };
}

export function checkBundle(manifest, raw) {
  const entries = list(raw, manifest.files.length, manifest.files.length, (item) => {
    fields(item, ['path', 'content']);
    return { path: fileId(item.path), content: item.content };
  }, (item) => item.path);
  const byPath = new Map(entries.map((row) => [row.path, row.content]));
  for (const expected of manifest.files) {
    ensure(byPath.has(expected.path), 'bundle_member', '包内容与清单条目不一致');
    const bytes = encoded(byPath.get(expected.path), expected.bytes);
    ensure(bytes.length === expected.bytes && checksum(bytes) === expected.sha256,
      'bundle_digest', '包条目大小或摘要与签名清单不一致');
  }
  return { digest: manifest.digest, members: manifest.files.length,
    bytes: manifest.files.reduce((sum, row) => sum + row.bytes, 0) };
}
