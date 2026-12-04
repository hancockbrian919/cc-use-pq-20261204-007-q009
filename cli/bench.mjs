#!/usr/bin/env node
import { resolve } from 'node:path';
import { inspectState } from '../inspection/invariants.mjs';
import { query } from '../inspection/views.mjs';
import { ensure, int } from '../protocol/value.mjs';
import { archiveBytes } from '../storage/chain.mjs';
import { Ledger } from '../storage/ledger.mjs';
import { readDocument } from './input.mjs';

const help = [
  'bench DB init ACTOR AT REQUEST ROSTER.json',
  'bench DB submit ACTOR AT REQUEST MATERIAL.json',
  'bench DB query ACTOR AT QUERY.json',
  'bench DB as-of ACTOR POSITION AT QUERY.json',
  'bench DB events ACTOR AFTER LIMIT',
  'bench DB audit ACTOR',
  'bench DB rebuild ACTOR',
  'bench DB inspect ACTOR',
  'bench DB export ACTOR POSITION',
  'bench DB restore ACTOR ARCHIVE.json ANCHOR.json',
].join('\n');

function checkArgs(args, count) {
  ensure(args.length === count, 'arguments', '参数数量有误，请查看 --help');
}

function positive(token) {
  ensure(/^\d{1,16}$/.test(token ?? ''), 'arguments', '应为非负整数');
  return int(Number(token), 0, Number.MAX_SAFE_INTEGER);
}

function protectedQuery(db, actor, args) {
  const at = args[0];
  const document = readDocument(args[1]);
  return db.transaction(() => query(db.state(), actor, document, at));
}

function dispatch(db, action, actor, args) {
  switch (action) {
    case 'init':
    case 'submit': {
      checkArgs(args, 3);
      const [at, request, file] = args;
      const body = readDocument(file);
      ensure(action === 'init' || body?.kind !== 'initialize', 'initialization', '名册须使用 init');
      const material = action === 'init' ? { kind: 'initialize', roster: body } : body;
      return db.submit(actor, at, request, material);
    }
    case 'query':
      checkArgs(args, 2);
      return protectedQuery(db, actor, args);
    case 'as-of': {
      checkArgs(args, 3);
      const [where, at, file] = args;
      const since = db.asOf(actor, positive(where));
      return { seq: since.seq, hash: since.hash, data: query(since.state, actor, readDocument(file), at) };
    }
    case 'events':
      checkArgs(args, 2);
      return db.events(actor, positive(args[0]), positive(args[1]));
    case 'audit':
    case 'rebuild':
      checkArgs(args, 0);
      return db.audit(actor, action === 'rebuild');
    case 'inspect':
      checkArgs(args, 0);
      return db.transaction(() => {
        const state = db.state();
        ensure(state, 'initialization', '台账尚未初始化');
        return inspectState(state, actor);
      });
    case 'export':
      checkArgs(args, 1);
      return db.export(actor, positive(args[0]));
    case 'restore':
      checkArgs(args, 2);
      ensure(args[0] !== '-' || args[1] !== '-', 'arguments', '归档和检查点应使用不同输入');
      return db.restore(actor, readDocument(args[0], archiveBytes), readDocument(args[1], 4096));
    default:
      ensure(false, 'arguments', '未知操作，请查看 --help');
  }
}

function main([file, action, actor, ...args]) {
  if (!file || file === '--help') {
    process.stdout.write(help + '\n');
    return;
  }
  ensure(action && actor, 'arguments', '需要操作和人员');
  process.umask(0o077);
  const db = new Ledger(resolve(file));
  try {
    const result = dispatch(db, action, actor, args);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (['inconsistent', 'projection_changed'].includes(result.status)) process.exitCode = 2;
  } finally {
    db.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code ?? 'failed', message: error.message }) + '\n');
  process.exitCode = 1;
}
