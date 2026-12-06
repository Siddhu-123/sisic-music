#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildContextualTasteProfile, extractContextualCandidateFeatures, getPlaybackContext, CONTEXTUAL_PRIOR_WEIGHTS } from '../src/services/contextualRecommendationService.js';
import { sortEventsChronologically } from '../src/services/personalRankerCompute.js';
import { buildListeningMemory, exposurePenalty, isAppPick, isCompletion, resolvePicker, skipWeight } from '../src/services/listeningMemory.js';
import { predictSkip } from '../src/services/behaviourLearning.js';
import { getSongKey } from '../src/songIdentity.js';
import { prepareInterestsLogSumExp } from '../src/services/tasteInterests.js';

// Rank-based ROC AUC, with tied predictions receiving half credit.
export function rocAuc(labels, scores) {
  const rows = labels.map((label, i) => ({ label, score: scores[i] })).filter(r => (r.label === 0 || r.label === 1) && Number.isFinite(r.score)).sort((a, b) => a.score - b.score);
  const positives = rows.filter(r => r.label === 1).length, negatives = rows.length - positives;
  if (!positives || !negatives) return null;
  let sum = 0;
  for (let i = 0; i < rows.length;) {
    let j = i + 1; while (j < rows.length && rows[j].score === rows[i].score) j++;
    const rank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (rows[k].label) sum += rank;
    i = j;
  }
  return (sum - positives * (positives + 1) / 2) / (positives * negatives);
}

const timeOf = event => typeof event.createdAt === 'number' ? event.createdAt : Date.parse(event.createdAt);
const validVector = v => Array.isArray(v) && v.length && v.every(Number.isFinite) && v.some(x => x !== 0);
const normalise = v => { const n = Math.hypot(...v); return n ? v.map(x => x / n) : null; };
const dot = (a, b) => { if (!a || !b || a.length !== b.length) return 0; let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function stats() { return { count: 0, sum: 0, sample: [], samplesSeen: 0 }; }
function finishStat(s) {
  s.sample.sort((a, b) => a - b);
  const percentile = p => s.count ? s.sample[Math.floor((s.sample.length - 1) * p)] : null;
  return { count: s.count, mean: s.count ? s.sum / s.count : null, p10: percentile(.1), p50: percentile(.5), p90: percentile(.9), sampleSize: s.sample.length };
}
function bucket() { return { queries: 0, hits10: 0, hits60: 0, reciprocal: 0, vectored: stats(), unvectored: stats(), topVectored: 0, topTotal: 0 }; }
function finishBucket(b) { return { queries: b.queries, hitAt10: b.queries ? b.hits10 / b.queries : null, hitAt60: b.queries ? b.hits60 / b.queries : null, mrr: b.queries ? b.reciprocal / b.queries : null, scoreDistribution: { vectored: finishStat(b.vectored), unvectored: finishStat(b.unvectored) }, top10VectoredShare: b.topTotal ? b.topVectored / b.topTotal : null }; }

export function evaluateReplay({ events = [], songs = [], vectors = {}, warmup = 20, progress = false } = {}) {
  if (!Array.isArray(events) || !Array.isArray(songs)) throw new Error('events and songs must be arrays');
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error('warmup must be a non-negative integer');
  const supplied = vectors instanceof Map ? vectors : new Map(Object.entries(vectors || {}));
  const library = [], seen = new Set(), vectorMap = new Map();
  let dimensions = 0;
  for (const song of songs) {
    const key = song && getSongKey(song); if (!key || seen.has(key) || song.deleted || song.isDeleted || song.isDuplicate) continue;
    seen.add(key);
    const row = supplied.get(key); const v = row?.vector || row || song.vector;
    if (validVector(v)) { dimensions ||= v.length; if (v.length === dimensions) vectorMap.set(key, { vector: normalise(v), dimensions, embeddingModel: 'replay-vector' }); }
    // Play counts, likes and playlist membership are present-day aggregates, not historical facts.
    library.push({ ...song, songKey: key, playCount: 0, playlistKeys: [], vector: undefined });
  }
  const byKey = new Map(library.map(s => [s.songKey, s]));
  const wrapped = events.filter(e => (e?.songKey || (e?.eventType === 'recommendation-shown' && Array.isArray(e.songKeys))) && Number.isFinite(timeOf(e)) && Number.isFinite(new Date(timeOf(e)).getTime())).map(e => ({ ...e, songKey: e.songKey || '__replay_exposure__', createdAt: typeof e.createdAt === 'number' ? new Date(e.createdAt).toISOString() : e.createdAt, _replayExposure: !e.songKey }));
  const sorted = sortEventsChronologically(wrapped).map(e => e._replayExposure ? { ...e, songKey: undefined } : e), previous = [], pending = new Map(), playCountByKey = new Map();
  const splitSums = [0, 1, 2].map(() => dimensions ? new Float64Array(dimensions) : null);
  const buckets = { current: bucket(), split: bucket() }, labels = [], scores = [];
  let skippedMissing = 0, cachedProfile = null, profileEventCount = -Infinity, profileTime = 0;
  function predict(now, target) {
    // Rebuild the costly clustered taste profile at most once per 20 events.
    // Counts and listening memory below still include every preceding event.
    if (!cachedProfile || previous.length - profileEventCount >= 20) {
      cachedProfile = buildContextualTasteProfile(library, previous, { now, gemmaVectors: vectorMap });
      profileEventCount = previous.length; profileTime = now;
    }
    const profile = { ...cachedProfile, currentContext: getPlaybackContext(now), sequenceWeight: cachedProfile.sequenceWeight * 2 ** (-Math.max(0, now - profileTime) / (6 * 60 * 60 * 1000)) };
    const memory = buildListeningMemory(previous, { now });
    const splitVectors = splitSums.map(v => v && normalise(Array.from(v)));
    const contextEntry = profile.contextVectors?.[profile.currentContext?.timeBucket];
    const preparedInterests = profile.interests?.length > 1 ? prepareInterestsLogSumExp(profile.interests, { sessionVector: profile.sequenceWeight > .05 ? profile.recentVector : null, beta: 6 * profile.sequenceWeight, tau: 10 }) : null;
    const ctx = { profile, gemmaVectors: vectorMap, memory, now, playCountByKey, preparedInterests, sequenceWeight: profile.sequenceWeight, contextEntry, contextBlendWeight: contextEntry?.vector ? contextEntry.sessions / (contextEntry.sessions + 6) : 0 };
    const current = [], split = []; let risk = null;
    for (const song of library) {
      const extracted = extractContextualCandidateFeatures(song, ctx), f = extracted.features;
      let score = 0; for (let i = 0; i < CONTEXTUAL_PRIOR_WEIGHTS.length; i++) score += CONTEXTUAL_PRIOR_WEIGHTS[i] * (f[i] || 0);
      score -= exposurePenalty(memory, song.songKey);
      const vector = vectorMap.get(song.songKey)?.vector;
      const splitAffinity = vector ? dot(vector, splitVectors[0]) + .6 * dot(vector, splitVectors[1]) + .25 * dot(vector, splitVectors[2]) : f[3];
      current.push({ key: song.songKey, score, vectored: Boolean(vector) });
      split.push({ key: song.songKey, score: score + CONTEXTUAL_PRIOR_WEIGHTS[3] * (splitAffinity - f[3]), vectored: Boolean(vector) });
      if (song.songKey === target) risk = predictSkip({ affinity: Math.max(0, f[0]), hourOfDay: new Date(now).getHours(), sourceType: 'radio' });
    }
    return { current, split, risk };
  }
  function summarize(prediction, target) {
    if (!byKey.has(target)) return null;
    const summaries = {};
    for (const variant of ['current', 'split']) {
      const rows = prediction[variant], targetRow = rows.find(r => r.key === target), top = [];
      const groups = { vectored: { count: 0, sum: 0, sample: [] }, unvectored: { count: 0, sum: 0, sample: [] } };
      let rank = 1;
      const compare = (a, c) => c.score - a.score || a.key.localeCompare(c.key);
      for (const r of rows) {
        const group = groups[r.vectored ? 'vectored' : 'unvectored']; group.count++; group.sum += r.score;
        if (group.sample.length < 64) group.sample.push(r.score);
        else { const index = (Math.imul(group.count, 2654435761) >>> 0) % group.count; if (index < 64) group.sample[index] = r.score; }
        if (compare(r, targetRow) < 0) rank++;
        if (top.length < 10 || compare(r, top[top.length - 1]) < 0) { let j = top.length; while (j && compare(r, top[j - 1]) < 0) j--; top.splice(j, 0, r); if (top.length > 10) top.pop(); }
      }
      summaries[variant] = { rank, groups, topTotal: top.length, topVectored: top.filter(r => r.vectored).length };
    }
    return summaries;
  }
  function recordSummary(summary) {
    if (!summary) { skippedMissing++; return; }
    for (const variant of ['current', 'split']) {
      const b = buckets[variant], s = summary[variant]; b.queries++; if (s.rank <= 10) b.hits10++; if (s.rank <= 60) b.hits60++; b.reciprocal += 1 / s.rank; b.topTotal += s.topTotal; b.topVectored += s.topVectored;
      for (const group of ['vectored', 'unvectored']) {
        const dest = b[group], source = s.groups[group];
        for (const value of source.sample) { dest.samplesSeen++; if (dest.sample.length < 50000) dest.sample.push(value); else { const index = (Math.imul(dest.samplesSeen, 2654435761) >>> 0) % dest.samplesSeen; if (index < 50000) dest.sample[index] = value; } }
        dest.count += source.count; dest.sum += source.sum;
      }
    }
  }
  function record(prediction, target) { recordSummary(summarize(prediction, target)); }
  for (let i = 0; i < sorted.length; i++) {
    const event = sorted[i], key = event.songKey, now = timeOf(event);
    if (event.eventType === 'playback-start') {
      const eligible = !isAppPick(resolvePicker(event));
      const prediction = predict(now, key);
      const recorded = i >= warmup && eligible;
      if (recorded) record(prediction, key);
      pending.set(key, { summary: recorded ? null : summarize(prediction, key), risk: prediction.risk, recorded });
    } else if (event.eventType === 'user-skip' || isCompletion(event)) {
      const entry = pending.get(key);
      if (entry && i >= warmup) {
        const risk = entry.risk;
        if (Number.isFinite(risk)) { labels.push(event.eventType === 'user-skip' ? 1 : 0); scores.push(risk); }
        if (isCompletion(event) && !entry.recorded) recordSummary(entry.summary);
      }
      if (isCompletion(event) && !entry && i >= warmup) record(predict(now, key), key);
      pending.delete(key);
      if (event.eventType === 'user-skip' && dimensions) {
        const v = vectorMap.get(key)?.vector, position = Number(event.positionSeconds ?? event.currentTime ?? 0);
        const tier = position < 10 ? 0 : position < 60 ? 1 : 2;
        if (v) for (let j = 0; j < dimensions; j++) splitSums[tier][j] += v[j] * skipWeight(event);
      }
    }
    if (event.eventType === 'playback-start') playCountByKey.set(key, (playCountByKey.get(key) || 0) + 1);
    previous.push(event);
    if (progress && ((i + 1) % 100 === 0 || i + 1 === sorted.length)) console.error(`Replay ${i + 1}/${sorted.length} events`);
  }
  return { events: sorted.length, songs: library.length, warmup, profileRefreshEvents: 20, skippedMissing, variants: { current: finishBucket(buckets.current), split: finishBucket(buckets.split) }, skipRiskAuc: rocAuc(labels, scores), skipRiskOutcomes: labels.length };
}

export function markdownTable(result) {
  const fmt = n => n == null ? '—' : n.toFixed(4);
  return ['| Variant | Queries | Hit@10 | Hit@60 | MRR | Vectored top-10 share |', '|---|---:|---:|---:|---:|---:|', ...Object.entries(result.variants).map(([name, v]) => `| ${name} | ${v.queries} | ${fmt(v.hitAt10)} | ${fmt(v.hitAt60)} | ${fmt(v.mrr)} | ${fmt(v.top10VectoredShare)} |`), `\nSkip-risk AUC: ${fmt(result.skipRiskAuc)} (${result.skipRiskOutcomes} outcomes)`].join('\n');
}

async function main() {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]; if (!['--events', '--songs', '--vectors', '--warmup'].includes(flag) || args[i + 1] === undefined) throw new Error(`Invalid option: ${flag}`);
    options[flag.slice(2)] = args[i + 1];
  }
  if (!options.events || !options.songs) throw new Error('Usage: node scripts/replay-eval.mjs --events events.json --songs songs.json [--vectors vectors.json] [--warmup 20]');
  const load = async path => JSON.parse(await readFile(path, 'utf8'));
  const result = evaluateReplay({ events: await load(options.events), songs: await load(options.songs), vectors: options.vectors ? await load(options.vectors) : {}, warmup: options.warmup === undefined ? 20 : Number(options.warmup), progress: true });
  console.log(JSON.stringify(result, null, 2)); console.error(markdownTable(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
