import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { ensure } from '../protocol/value.mjs';

export function readDocument(name, maximum = 128 * 1024) {
  const standard = name === '-';
  let file = 0;
  if (!standard) {
    file = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  try {
    const shape = fstatSync(file);
    ensure(standard || shape.isFile(), 'input_file', '请提供普通 JSON 文件或标准输入');
    ensure(!shape.isFile() || shape.size <= maximum, 'input_size', '输入超出允许的大小');
    const chunks = [];
    let length = 0;
    while (length <= maximum) {
      const buffer = Buffer.alloc(Math.min(8192, maximum - length + 1));
      const size = readSync(file, buffer, 0, buffer.length, null);
      if (!size) break;
      chunks.push(buffer.subarray(0, size));
      length += size;
    }
    ensure(length <= maximum, 'input_size', '输入超出允许的大小');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      ensure(false, 'input_encoding', '请提供 UTF-8 编码');
    }
    try {
      return JSON.parse(text);
    } catch {
      ensure(false, 'input_json', '无法读取 JSON 文档');
    }
  } finally {
    if (!standard) closeSync(file);
  }
}
