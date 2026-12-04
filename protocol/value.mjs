import { createHash } from 'node:crypto';

export class Rejected extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function ensure(valid, code, message) {
  if (!valid) throw new Rejected(code, message);
}

export function fields(value, required, optional = []) {
  ensure(value && Object.getPrototypeOf(value) === Object.prototype, 'object', '需要一个 JSON 对象');
  const allowed = new Set([...required, ...optional]);
  ensure(required.every((field) => Object.hasOwn(value, field)), 'field_required', '办理材料字段不完整');
  ensure(Object.keys(value).every((field) => allowed.has(field)), 'field_unknown', '办理材料含有未知字段');
  return value;
}

export function named(value, label = '代号') {
  ensure(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value), 'identifier', label + '格式不正确');
  return value;
}

export function digest(value) {
  ensure(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), 'digest', '需要小写 SHA-256 摘要');
  return value;
}

export function phrase(value, max = 240) {
  ensure(typeof value === 'string' && value.length && value.length <= max && value.trim() === value &&
    !/[\p{Cc}\p{Cs}\p{Cf}]/u.test(value), 'phrase', '备注内容无效');
  return value;
}

export function int(value, low, high) {
  ensure(Number.isSafeInteger(value) && value >= low && value <= high, 'number', '整数超出约定范围');
  return value;
}

export function time(value) {
  ensure(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value),
    'timestamp', '时间必须采用 UTC 且含毫秒');
  const ms = Date.parse(value);
  ensure(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'timestamp', '无效的 UTC 时间');
  return ms;
}

export function option(value, choices) {
  ensure(choices.includes(value), 'choice', '选项无效');
  return value;
}

export function flag(value) {
  ensure(typeof value === 'boolean', 'boolean', '应为布尔值');
  return value;
}

export function list(value, low, high, parse, identify = null) {
  ensure(Array.isArray(value) && value.length >= low && value.length <= high, 'list', '条目数量超出约定范围');
  const items = value.map((row) => parse(row));
  if (identify) ensure(new Set(items.map(identify)).size === items.length, 'duplicate', '存在重复条目');
  return items;
}

export function names(value, low, high) {
  return list(value, low, high, (row) => named(row), (row) => row).sort();
}

export function own(record, key) {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function indexed(record, key, code, label) {
  const entry = own(record, named(key));
  ensure(entry, code, label + '不存在');
  return entry;
}

export function order(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  ensure(value && Object.getPrototypeOf(value) === Object.prototype, 'canonical', '值不能安全编码');
  return '{' + Object.keys(value).sort(order).map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function stamp(value) {
  return checksum(canonical(value));
}

export function encoded(value, limit) {
  ensure(typeof value === 'string' && value.length <= Math.ceil(limit / 3) * 4 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0, 'base64', '二进制材料编码无效');
  const bytes = Buffer.from(value, 'base64');
  ensure(bytes.length <= limit && bytes.toString('base64') === value, 'base64', '二进制材料大小或编码无效');
  return bytes;
}

export function page(rows, raw, maximum = 100) {
  const start = raw.after === undefined ? '' : named(raw.after);
  const limit = int(raw.limit ?? 30, 1, maximum);
  const ordered = [...rows].sort((a, b) => order(a.id, b.id));
  const filtered = ordered.filter((row) => row.id > start);
  const items = filtered.slice(0, limit);
  return { items, next: filtered.length > items.length ? items.at(-1).id : null, total: ordered.length };
}
