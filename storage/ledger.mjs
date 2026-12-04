import { DatabaseSync } from 'node:sqlite';
import { canonical, ensure, int, named, stamp, time } from '../protocol/value.mjs';
import { permit } from '../trust/scope.mjs';
import { advance, archive, archiveLimit, fromRow, origin, validateArchive } from './chain.mjs';
import { transition } from './transition.mjs';

const schema = [
  'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY CHECK(seq>0), request TEXT NOT NULL UNIQUE,',
  ' actor TEXT NOT NULL, at TEXT NOT NULL, prev TEXT NOT NULL, material TEXT NOT NULL CHECK(json_valid(material)),',
  ' answer TEXT NOT NULL CHECK(json_valid(answer)), hash TEXT NOT NULL UNIQUE) STRICT;',
  'CREATE TABLE IF NOT EXISTS checkpoint(slot INTEGER PRIMARY KEY CHECK(slot=1),',
  ' seq INTEGER NOT NULL REFERENCES events(seq), hash TEXT NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),',
  ' integrity TEXT NOT NULL) STRICT;',
].join('\n');

export class Ledger {
  constructor(location) {
    this.db = new DatabaseSync(location);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
      this.db.exec(schema);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  transaction(fn, write = false) {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  boundary() {
    return this.db.prepare('SELECT seq, hash, at FROM events ORDER BY seq DESC LIMIT 1').get();
  }

  projection() {
    return this.db.prepare('SELECT * FROM checkpoint WHERE slot=1').get();
  }

  state() {
    const last = this.boundary();
    const cached = this.projection();
    if (!last && !cached) return null;
    ensure(last && cached && last.seq === cached.seq && last.hash === cached.hash,
      'checkpoint_head', '快速状态与流水位置不匹配');
    const result = JSON.parse(cached.snapshot);
    ensure(stamp(result) === cached.integrity && result.now === time(last.at),
      'checkpoint_digest', '快速状态摘要不匹配');
    return result;
  }

  save({ seq, hash, state }) {
    this.db.prepare('INSERT INTO checkpoint VALUES (1,?,?,?,?) ON CONFLICT(slot) DO UPDATE SET ' +
      'seq=excluded.seq, hash=excluded.hash, snapshot=excluded.snapshot, integrity=excluded.integrity')
      .run(seq, hash, canonical(state), stamp(state));
  }

  append(entry) {
    this.db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?)').run(
      entry.seq, entry.request, entry.actor, entry.at, entry.prev, canonical(entry.material),
      canonical(entry.answer), entry.hash);
  }

  submit(actor, at, request, material) {
    named(actor);
    named(request);
    time(at);
    canonical(material);
    return this.transaction(() => {
      const state = this.state();
      const prior = this.db.prepare('SELECT * FROM events WHERE request=?').get(request);
      if (prior) {
        ensure(prior.actor === actor && prior.material === canonical(material),
          'request_reused', '请求号已用于其他办理材料或人员');
        return { seq: prior.seq, hash: prior.hash, duplicate: true, answer: JSON.parse(prior.answer) };
      }
      const previous = this.boundary() ?? origin();
      const seq = previous.seq + 1;
      const updated = transition(state, { actor, request, at, material });
      const data = { seq, prev: previous.hash, actor, request, at, material, answer: updated.answer };
      const hash = stamp(data);
      this.append({ ...data, hash });
      this.save({ seq, hash, state: updated.state });
      return { seq, hash, answer: updated.answer, duplicate: false };
    }, true);
  }

  replay(end) {
    let cursor = origin();
    const rows = this.db.prepare('SELECT * FROM events WHERE seq<=? ORDER BY seq').iterate(end);
    for (const row of rows) cursor = advance(cursor, fromRow(row));
    return cursor;
  }

  asOf(actor, seq) {
    int(seq, 1, Number.MAX_SAFE_INTEGER);
    return this.transaction(() => {
      const result = this.replay(seq);
      ensure(result.seq === seq, 'history_missing', '没有该历史位置');
      permit(result.state, actor, 'auditor');
      return result;
    });
  }

  audit(actor, rebuild) {
    return this.transaction(() => {
      const last = this.boundary();
      ensure(last, 'initialization', '台账尚未初始化');
      const expected = this.replay(last.seq);
      permit(expected.state, actor, 'auditor');
      const current = this.projection();
      const matches = current?.seq === expected.seq && current.hash === expected.hash &&
        current.snapshot === canonical(expected.state) && current.integrity === stamp(expected.state);
      if (!matches && rebuild) this.save(expected);
      return { seq: expected.seq, hash: expected.hash,
        status: matches ? 'verified' : rebuild ? 'rebuilt' : 'projection_changed' };
    }, rebuild);
  }

  events(actor, after, limit) {
    int(after, 0, Number.MAX_SAFE_INTEGER);
    int(limit, 1, 120);
    return this.transaction(() => {
      const state = this.state();
      ensure(state, 'initialization', '台账尚未初始化');
      permit(state, actor, 'auditor');
      const rows = this.db.prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after, limit + 1);
      const items = rows.slice(0, limit).map((row) => ({
        seq: row.seq, request: row.request, actor: row.actor, at: row.at, kind: JSON.parse(row.material).kind, hash: row.hash,
      }));
      return { items, next: rows.length > limit ? items.at(-1).seq : null };
    });
  }

  export(actor, seq) {
    int(seq, 1, archiveLimit);
    return this.transaction(() => {
      const checked = this.replay(seq);
      ensure(checked.seq === seq, 'history_missing', '没有该归档位置');
      permit(checked.state, actor, 'auditor');
      return archive(this.db.prepare('SELECT * FROM events WHERE seq<=? ORDER BY seq').all(seq).map(fromRow));
    });
  }

  restore(actor, bundle, anchor) {
    return this.transaction(() => {
      ensure(!this.boundary() && !this.projection(), 'restore_nonempty', '归档只能恢复到空台账');
      const result = validateArchive(bundle, anchor, actor);
      for (const entry of result.entries) this.append(entry);
      this.save(result);
      return { seq: result.seq, hash: result.hash, status: 'restored' };
    }, true);
  }
}
