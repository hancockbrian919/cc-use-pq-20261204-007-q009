import { parseManifest } from './manifest.mjs';
import { parseEnvelope } from '../protocol/signature.mjs';
import { digest, ensure, fields, flag, indexed, list, named, option, phrase, time } from '../protocol/value.mjs';
import { familyOf, permit, readThresholds } from '../trust/scope.mjs';
import { keyOf, trustedEnvelope } from '../trust/keys.mjs';

const checks = ['isolation', 'format', 'startup'];

function parseReport(raw) {
  fields(raw, ['release', 'manifest', 'signedAt', 'baseline', 'measurements', 'checks', 'note']);
  const checklist = list(raw.checks, 3, 3, (row) => {
    fields(row, ['check', 'passed']);
    return { check: option(row.check, checks), passed: flag(row.passed) };
  }, (row) => row.check);
  return { release: named(raw.release), manifest: digest(raw.manifest), signedAt: time(raw.signedAt),
    baseline: digest(raw.baseline), measurements: readThresholds(raw.measurements), checks: checklist, note: phrase(raw.note) };
}

export function releaseOf(state, id) {
  return indexed(state.releases, id, 'release', '配置版本');
}

export function acceptRelease(state, actor, raw, ctx) {
  fields(raw, ['kind', 'artifact', 'inspection']);
  permit(state, actor, 'admin');
  const artifact = parseEnvelope(raw.artifact);
  const inspection = parseEnvelope(raw.inspection);
  const manifest = parseManifest(artifact.body);
  const family = familyOf(state, manifest.family);
  const report = parseReport(inspection.body);
  ensure(manifest.id === ctx.request, 'release_identity', '登记请求号应与清单版本代号一致');
  const supplier = trustedEnvelope(state, artifact, 'supplier', family.id, manifest.signedAt, ctx.now);
  const verifier = trustedEnvelope(state, inspection, 'inspector', family.id, report.signedAt, ctx.now);
  ensure(report.release === manifest.id && report.manifest === manifest.digest && report.signedAt >= manifest.signedAt,
    'report_binding', '检验证需要针对已签名的同一清单');
  ensure(report.checks.every((row) => row.passed) && report.measurements.latency <= family.latency &&
    report.measurements.loss <= family.loss, 'report_result', '独立检测未达到台架族阈值');
  ensure(supplier.fingerprint !== verifier.fingerprint, 'report_independence', '供应方与检验方必须独立');
  ensure(!Object.values(state.releases).some((r) => r.family === manifest.family && r.version === manifest.version),
    'version_reused', '此台架族的版本号已登记');
  const release = { ...manifest, received: ctx.now, supplier: supplier.id, inspector: verifier.id,
    artifact, inspection, report, quarantine: null };
  state.releases[release.id] = release;
  return { id: release.id, version: release.version, manifest: release.digest };
}

export function releaseAvailable(state, release) {
  return Boolean(release && !release.quarantine && !keyOf(state, release.supplier).withdrawal &&
    !keyOf(state, release.inspector).withdrawal);
}

export function suspendRelease(state, actor, raw, ctx) {
  fields(raw, ['kind', 'release', 'reason']);
  permit(state, actor, 'admin');
  const entry = releaseOf(state, raw.release);
  ensure(!entry.quarantine, 'release_suspended', '该配置版本已经隔离');
  entry.quarantine = { actor, at: ctx.now, reason: phrase(raw.reason) };
  return entry;
}
