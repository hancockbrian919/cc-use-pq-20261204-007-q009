import { option } from '../protocol/value.mjs';

// 质量通道只有时延与丢失率；profile 是配置归属/隔离凭据，不是质量读数。
export const qualityChannels = ['latency', 'loss'];

export function qualityChannel(value) {
  return option(value, qualityChannels);
}

// 干扰区间按现场时间（回证正文的 observed）匹配，而不是收录时间 received：
// 延迟交到的观察只要现场时间落在同一区间，同样被判定为受干扰。
export function interferenceAt(state, stationId, channel, observedMs) {
  for (const record of Object.values(state.interferences ?? {})) {
    if (record.station !== stationId) continue;
    if (!record.channels.includes(channel)) continue;
    if (record.from <= observedMs && observedMs <= record.to) return record;
  }
  return null;
}

export function sampleTaint(state, stationId, sample) {
  if (!sample || sample.channel === 'profile') return null;
  return interferenceAt(state, stationId, sample.channel, sample.observed);
}

// 一条质量读数能否作为质量依据：当时判定达标，且其现场时间不在任何已登记干扰区间内。
export function usableQualitySample(state, stationId, sample) {
  return Boolean(sample && qualityChannels.includes(sample.channel) && sample.passed &&
    !interferenceAt(state, stationId, sample.channel, sample.observed));
}

function basisCandidate(source, sourceId, channel, sample, extra = {}) {
  const taint = extra.taintedBy ?? null;
  return {
    source, sourceId, channel,
    observed: sample.observed, received: sample.received ?? null,
    value: sample.evidence?.value ?? null, passed: Boolean(sample.passed),
    taintedBy: taint, usable: Boolean(sample.passed && !taint),
    ...extra,
  };
}

// 汇总某台架某份已确认工作的质量依据：原试启签名回证 + 针对同一原配置的已确认补测。
// 原回证的签名与当时判定永不修改；这里只给出“现时能否作为下一阶段质量依据”的派生结论。
export function workQualityBasis(state, plan, stationId, work) {
  const supplements = Object.values(state.supplements ?? {}).filter((sup) =>
    sup.plan === plan.id && sup.station === stationId && sup.trial === work?.trial &&
    sup.status === 'confirmed');
  const channels = qualityChannels.map((channel) => {
    const candidates = [];
    for (const sample of Object.values(work?.samples ?? {})) {
      if (sample.channel !== channel) continue;
      const taint = interferenceAt(state, stationId, channel, sample.observed);
      candidates.push(basisCandidate('trial', work.trial, channel, sample, {
        actor: sample.actor ?? null, key: sample.key ?? null,
        taintedBy: taint?.id ?? null,
      }));
    }
    for (const sup of supplements) {
      const sample = sup.samples?.[channel];
      if (!sample) continue;
      const taint = interferenceAt(state, stationId, channel, sample.observed);
      candidates.push(basisCandidate('supplement', sup.id, channel, sample, {
        interference: sup.interference, actor: sample.actor ?? null, key: sample.key ?? null,
        proof: sup.confirmation?.proof ?? null, taintedBy: taint?.id ?? null,
      }));
    }
    const valid = candidates.some((row) => row.usable);
    return { channel, valid, candidates };
  });
  return {
    plan: plan.id, station: stationId, trial: work?.trial ?? null,
    status: work?.status ?? null, channels,
    complete: channels.every((row) => row.valid),
    missing: channels.filter((row) => !row.valid).map((row) => row.channel),
  };
}

// 找出一条干扰记录在现有全部回证（在途试启、原试启归档与补测）中命中的读数。
export function findInterferenceMatches(state, record) {
  const matches = [];
  const consider = (context, samples) => {
    if (context.station !== record.station) return;
    for (const sample of Object.values(samples ?? {})) {
      if (!qualityChannels.includes(sample.channel) || !record.channels.includes(sample.channel)) continue;
      if (record.from <= sample.observed && sample.observed <= record.to) {
        matches.push({
          plan: context.plan, station: context.station, workStatus: context.workStatus,
          trial: context.trial, source: context.source, sourceId: context.sourceId,
          channel: sample.channel, observed: sample.observed, received: sample.received ?? null,
          value: sample.evidence?.value ?? null, passed: Boolean(sample.passed),
          actor: sample.actor ?? null,
        });
      }
    }
  };
  for (const station of Object.values(state.stations ?? {})) {
    if (station.trial) {
      consider({ plan: station.trial.plan, station: station.id, workStatus: 'trial',
        trial: station.trial.id, source: 'trial-active', sourceId: station.trial.id }, station.trial.samples);
    }
  }
  for (const plan of Object.values(state.plans ?? {})) {
    for (const [stationId, work] of Object.entries(plan.progress ?? {})) {
      consider({ plan: plan.id, station: stationId, workStatus: work.status, trial: work.trial,
        source: 'trial', sourceId: work.trial }, work.samples);
    }
  }
  for (const sup of Object.values(state.supplements ?? {})) {
    consider({ plan: sup.plan, station: sup.station, workStatus: sup.status, trial: sup.trial,
      source: 'supplement', sourceId: sup.id }, sup.samples);
  }
  matches.sort((a, b) => a.observed - b.observed || a.channel.localeCompare(b.channel, 'en'));
  return matches;
}
