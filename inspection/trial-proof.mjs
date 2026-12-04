import { planOf } from '../campaign/plan.mjs';
import { releaseOf } from '../catalog/releases.mjs';
import { authenticate } from '../protocol/signature.mjs';
import { ensure, fields, own, stamp, time } from '../protocol/value.mjs';
import { channels, observationMatches } from '../observations/receipt.mjs';
import { stationOf } from '../stations/slots.mjs';
import { keyOf } from '../trust/keys.mjs';
import { familyOf, permit } from '../trust/scope.mjs';

function checkSample(channel, sample, key, work, stage, station, family, release) {
  const raw = sample.receipt.body;
  ensure(channels.includes(channel) && raw.channel === channel && sample.key === work.observationKey &&
    sample.receipt.key === key.id && key.family === station.family && key.purpose === 'station' &&
    raw.station === station.id && raw.trial === work.trial && raw.release === release.id &&
    raw.nonce === work.nonce && raw.observed && time(raw.observed) === sample.observed,
  'trial_archive_binding', '历史回证与原启动绑定不符');
  ensure(sample.observed >= work.activated && sample.observed <= sample.received && sample.received < work.deadline &&
    key.starts <= sample.observed && sample.received < key.ends && stage <= work.activated,
  'trial_archive_time', '证据发生时间不在当时窗口');
  authenticate(sample.receipt, key.publicKey, 'station');
  ensure(stamp(raw.evidence) === stamp(sample.evidence) && observationMatches(sample, family, release) === sample.passed,
    'trial_archive_decision', '原回证结果与记录的判定不一致');
  return { channel, confirmed: sample.passed, at: sample.observed };
}

export function proofView(state, actor, raw) {
  fields(raw, ['plan', 'station']);
  permit(state, actor, 'auditor');
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  const work = own(plan.progress, station.id);
  ensure(work && work.trial && work.proof && !['staged', 'trial'].includes(work.status),
    'trial_unfinished', '此工作单台架尚无已结的试启凭据');
  const release = releaseOf(state, plan.release);
  const key = keyOf(state, work.observationKey);
  const family = familyOf(state, station.family);
  const evidence = Object.entries(work.samples).sort(([left], [right]) => left.localeCompare(right, 'en'));
  const checked = evidence.map(([channel, sample]) =>
    checkSample(channel, sample, key, work, work.staged, station, family, release));
  ensure(stamp(work.samples) === work.proof, 'trial_archive_digest', '历史证据集与归档摘要不同');
  if (work.status === 'confirmed') {
    ensure(checked.length === channels.length && checked.every((item) => item.confirmed) && work.confirmed < work.deadline,
      'trial_archive_decision', '归档确认缺少充分证据');
  }
  return { plan: plan.id, station: station.id, trial: work.trial, status: work.status, version: release.version,
    proof: work.proof, observed: checked, signer: key.id, withdrawal: key.withdrawal, verified: true };
}
