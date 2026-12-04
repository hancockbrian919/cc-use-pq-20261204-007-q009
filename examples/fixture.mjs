import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signatureBytes } from '../protocol/signature.mjs';
import { checksum, stamp } from '../protocol/value.mjs';

export function at(seconds) {
  return new Date(Date.UTC(2026, 11, 4, 4, 0, seconds)).toISOString();
}

export function roster() {
  return {
    site: '合成通信台架',
    families: [{ id: 'link-bench', title: '合成通信族', latency: 25, loss: 10, sampleTimeout: 120, stationLimit: 14 }],
    pools: [
      { id: 'east', title: '东台区', family: 'link-bench', trialLimit: 2 },
      { id: 'west', title: '西台区', family: 'link-bench', trialLimit: 2 },
    ],
    people: [
      { id: 'admin', roles: ['admin'], pools: [] },
      { id: 'audit', roles: ['auditor'], pools: [] },
      { id: 'planner', roles: ['maintainer'], pools: ['east', 'west'] },
      { id: 'controller', roles: ['controller'], pools: ['east', 'west'] },
      { id: 'operator', roles: ['operator'], pools: ['east'] },
      { id: 'remote', roles: ['operator'], pools: ['west'] },
      { id: 'dual', roles: ['operator', 'controller', 'maintainer'], pools: ['east'] },
    ],
  };
}

export const keyReceipt = (purpose, key, ends = 3600) => ({
  kind: 'register-key', purpose, family: 'link-bench', publicKey: key.publicKey, starts: at(1),
  ends: at(ends), note: '合成签名方',
});

export function keyPair(id) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { id, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey };
}

export function evidence(key, purpose, body) {
  return { key: key.id, body, signature: sign(null, signatureBytes(purpose, body), key.privateKey).toString('base64') };
}

export function packageDocuments(id, version, supplier, inspector, options = {}) {
  const buffers = Object.entries({ 'routing.cfg': '合成配置 ' + id, 'test/markers.cfg': '场景占位 ' + version })
    .map(([path, text]) => [path, Buffer.from(text)]);
  const files = buffers.map(([path, buffer]) => ({
    path, bytes: buffer.length, sha256: checksum(buffer),
  }));
  const manifest = { id, family: 'link-bench', version, creator: '合成试制组', signedAt: at(5), files, ...options.manifest };
  const report = { release: id, manifest: stamp(manifest), signedAt: at(6), baseline: stamp({ local: 'reference' }),
    measurements: { latency: 19, loss: 2 }, checks: ['isolation', 'format', 'startup'].map((check) => ({ check, passed: true })),
    note: '合成材料的独立检测', ...options.report };
  return { action: { kind: 'accept-release', artifact: evidence(supplier, 'supplier', manifest),
    inspection: evidence(inspector, 'inspector', report) },
  files: buffers.map(([path, buffer]) => ({ path, content: buffer.toString('base64') })), manifest };
}

export function plan(release, options = {}) {
  return { kind: 'submit-plan', pool: 'east', release, stations: ['bench-a', 'bench-b', 'bench-c'],
    pilots: ['bench-a'], minimum: 1, concurrent: 1, starts: at(20), ends: at(300),
    note: '分批启用合成配置', ...options };
}

export function observation(key, trial, release, channel, seconds, evidenceBody) {
  const body = { trial: trial.trial, station: trial.station, release, nonce: trial.nonce, channel,
    observed: at(seconds), evidence: evidenceBody };
  return { kind: 'observe', receipt: evidence(key, 'station', body) };
}

export function supplementObservation(key, supplement, release, channel, seconds, value, observedSeconds = seconds) {
  const body = { supplement: supplement.id, station: supplement.station, plan: supplement.plan,
    trial: supplement.trial, release, nonce: supplement.nonce, channel,
    observed: at(observedSeconds), evidence: { value } };
  return { kind: 'supplement-observe', receipt: evidence(key, 'station', body) };
}

export function interferenceDocument(station, channels, fromSeconds, toSeconds, reason, extra = {}) {
  return { kind: 'register-interference', station, channels, from: at(fromSeconds), to: at(toSeconds),
    reason, ...extra };
}

export function supplementDocument(plan, station, interference, channels, note = '干扰后针对原配置补采') {
  return { kind: 'start-supplement', plan, station, interference, channels, note };
}

export function directory(work) {
  const path = mkdtempSync(join(tmpdir(), 'bench-custody-'));
  try { return work(path); } finally { rmSync(path, { force: true, recursive: true }); }
}
