import { ensure, fields, indexed, int, list, named, names, option, phrase } from '../protocol/value.mjs';

const roles = ['admin', 'maintainer', 'controller', 'operator', 'auditor'];
const measureKeys = ['latency', 'loss'];
const global = new Set(['admin', 'auditor']);

function family(raw) {
  fields(raw, ['id', 'title', 'latency', 'loss', 'sampleTimeout', 'stationLimit']);
  return {
    id: named(raw.id), title: phrase(raw.title),
    latency: int(raw.latency, 1, 12000), loss: int(raw.loss, 0, 9999),
    sampleTimeout: int(raw.sampleTimeout, 30, 3600), stationLimit: int(raw.stationLimit, 1, 100),
  };
}

function pool(raw) {
  fields(raw, ['id', 'family', 'title', 'trialLimit']);
  return { id: named(raw.id), family: named(raw.family), title: phrase(raw.title), trialLimit: int(raw.trialLimit, 1, 20) };
}

function person(raw) {
  fields(raw, ['id', 'roles', 'pools']);
  const chosen = list(raw.roles, 1, roles.length, (role) => option(role, roles), (role) => role);
  ensure(!(chosen.includes('admin') && chosen.includes('controller')), 'roster', '名册管理员与上线审批人须分离');
  return { id: named(raw.id), roles: chosen.sort(), pools: names(raw.pools, 0, 30) };
}

export function loadRoster(raw) {
  fields(raw, ['site', 'families', 'pools', 'people']);
  const families = list(raw.families, 1, 20, family, (row) => row.id);
  const pools = list(raw.pools, 1, 30, pool, (row) => row.id);
  const people = list(raw.people, 4, 100, person, (row) => row.id);
  const known = new Set(families.map((row) => row.id));
  ensure(pools.every((row) => known.has(row.family)), 'roster', '班组引用未知台架族');
  const active = new Set(pools.map((row) => row.id));
  ensure(people.every((row) => row.pools.every((key) => active.has(key))), 'roster', '成员引用未知班组');
  ensure(people.some((row) => row.roles.includes('admin')) && people.some((row) => row.roles.includes('auditor')),
    'roster', '需要管理员及审计人员');
  for (const row of pools) {
    const staff = people.filter((member) => member.pools.includes(row.id));
    ensure(staff.some((member) => member.roles.includes('operator')) &&
      staff.some((member) => member.roles.includes('maintainer') &&
        staff.some((other) => other.id !== member.id && other.roles.includes('controller'))),
    'roster', '每个班组需要现场人员及独立批准');
  }
  const index = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
  return { site: phrase(raw.site), families: index(families), pools: index(pools), people: index(people) };
}

export function actorOf(state, actor) {
  return indexed(state.roster.people, actor, 'actor', '办理人');
}

export function poolOf(state, id) {
  return indexed(state.roster.pools, id, 'pool', '班组');
}

export function familyOf(state, id) {
  return indexed(state.roster.families, id, 'family', '台架族');
}

export function hasRole(state, actor, role, pool = null) {
  const person = actorOf(state, actor);
  return person.roles.includes(role) && (pool === null ? global.has(role) : person.pools.includes(pool));
}

export function permit(state, actor, role, pool = null) {
  ensure(hasRole(state, actor, role, pool), 'scope', '办理人缺少所需职责或班组权限');
  return actorOf(state, actor);
}

export function mayInspect(state, actor, pool) {
  const member = actorOf(state, actor);
  return member.roles.includes('auditor') || member.pools.includes(pool);
}

export function readThresholds(raw) {
  fields(raw, measureKeys);
  return { latency: int(raw.latency, 1, 12000), loss: int(raw.loss, 0, 9999) };
}
