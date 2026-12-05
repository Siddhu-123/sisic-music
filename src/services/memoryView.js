// Read-only views of the listening memory and recommender constants for the UI.
// Every number shown to the user is imported from the module that uses it, so the page cannot drift from the code.
import {
  APP_PICKERS, APP_SKIP_MULTIPLIER, COOLDOWN_MS, COOLDOWN_SKIPS, EARLY_APP_SKIP_SECONDS, FADING_PENALTY_MIN, FORGIVENESS,
  LATE_SKIP_WEIGHT, MAX_PENALTY, NEAR_COMPLETE_RATIO, REAL_LISTEN_FRACTION, REAL_LISTEN_SECONDS, SKIP_HALF_LIFE_MS,
  SKIP_WEIGHT_TIERS, EXPOSURE_HALF_LIFE_MS, EXPOSURE_WINDOW_MS, EXPOSURE_DEDUPE_MS, EXPOSURE_MAX_PENALTY, EXPOSURE_PENALTY_SCALE, buildListeningMemory,
} from './listeningMemory.js';
import { WEIGHTS } from './behaviourLearning.js';
import { DJ_SKIP_THRESHOLD } from './djModeService.js';

const HOUR_MS = 60 * 60 * 1000;

export const PICKED_BY_LABELS = Object.freeze({ user: 'You', context: 'Playlist', autoplay: 'Up Next', dj: 'DJ', radio: 'Radio' });

export function pickedByLabel(pickedBy) {
  return PICKED_BY_LABELS[pickedBy] || null;
}

export function clockLabel(time) {
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Cooling, fading and forgiven songs, newest/strongest first. `memory` is a Map from buildListeningMemory. */
export function describeMemory(memory, songs = [], { now = Date.now(), forgivenWindowMs = SKIP_HALF_LIFE_MS } = {}) {
  const byKey = new Map(songs.map(song => [song.songKey, song]));
  const cooling = [];
  const fading = [];
  const forgiven = [];
  for (const [key, entry] of memory instanceof Map ? memory : []) {
    const song = byKey.get(key) || { songKey: key, track: 'Unknown track', artist: '' };
    const reasons = entry.reasons.filter(text => !text.startsWith('cooling'));
    if (entry.exposureCountToday) reasons.push(`suggested ${entry.exposureCountToday}× today, not played`);
    else if (entry.exposureCount) reasons.push(`suggested ${entry.exposureCount}× recently, not played`);
    const reason = reasons.join(' · ');
    if (entry.cooldownUntil && entry.cooldownUntil > now) {
      cooling.push({ song, until: entry.cooldownUntil, untilLabel: clockLabel(entry.cooldownUntil), penalty: entry.penalty, reason });
    } else if (entry.penalty >= FADING_PENALTY_MIN || entry.exposurePenalty > 0) {
      const penalty = entry.penalty + (entry.exposurePenalty || 0);
      fading.push({ song, penalty, share: Math.min(1, penalty / MAX_PENALTY), reason });
    }
    const completedAt = entry.lastCompleteAt;
    const pickedAt = entry.lastUserPickAt;
    const at = Math.max(completedAt ?? -Infinity, pickedAt ?? -Infinity);
    if (Number.isFinite(at) && now - at <= forgivenWindowMs) {
      forgiven.push({ song, at, kind: completedAt !== null && completedAt >= (pickedAt ?? -Infinity) ? 'completed' : 'picked by you' });
    }
  }
  cooling.sort((a, b) => a.until - b.until);
  fading.sort((a, b) => b.penalty - a.penalty);
  forgiven.sort((a, b) => b.at - a.at);
  return { cooling, fading, forgiven };
}

export function memoryFromEvents(events, now = Date.now()) {
  return buildListeningMemory(events || [], { now });
}

const hours = ms => `${Math.round(ms / HOUR_MS)} h`;

/** The numbers the recommender really uses, as label/value rows. */
export function recommenderNumbers() {
  const tiers = SKIP_WEIGHT_TIERS.map(([below, weight], index) => `${index ? SKIP_WEIGHT_TIERS[index - 1][0] : 0}-${below} s: ${weight}`);
  tiers.push(`later: ${LATE_SKIP_WEIGHT}`, `over ${Math.round(NEAR_COMPLETE_RATIO * 100)}% played: 0`);
  return [
    { label: 'Skip penalty half-life', value: hours(SKIP_HALF_LIFE_MS), note: 'a skip fades by half every this long' },
    { label: 'Suggestion penalty half-life', value: hours(EXPOSURE_HALF_LIFE_MS), note: `only the last ${hours(EXPOSURE_WINDOW_MS)} count` },
    { label: 'Suggestion repeat window', value: `${EXPOSURE_DEDUPE_MS / 60000} min`, note: 'repeated suggestions on the same surface count once' },
    { label: 'Largest suggestion penalty', value: `${Math.round(EXPOSURE_MAX_PENALTY * 100)}%`, note: `of score; saturates with scale ${EXPOSURE_PENALTY_SCALE}, never a ban` },
    { label: 'Autoplay cooldown', value: hours(COOLDOWN_MS), note: `after ${COOLDOWN_SKIPS} early skips (under ${EARLY_APP_SKIP_SECONDS} s) of an app pick; never applies to songs you tap` },
    { label: 'Skip weight by position', value: tiers.join(' · '), note: `skipping an app pick counts x${APP_SKIP_MULTIPLIER}` },
    { label: 'Largest penalty', value: `${Math.round(MAX_PENALTY * 100)}%`, note: 'taken off a song score, never a ban' },
    { label: 'Forgiveness', value: `x${FORGIVENESS}`, note: 'finishing, liking or picking a song yourself cuts its skip score to this share' },
    { label: 'You pick a song', value: `+${WEIGHTS.searchPlay}`, note: 'taste signal; songs the app picks add 0' },
    { label: 'Completed / liked', value: `+${WEIGHTS.complete} / +${WEIGHTS.like}`, note: 'taste signal' },
    { label: 'Real listen', value: `${REAL_LISTEN_SECONDS} s or ${Math.round(REAL_LISTEN_FRACTION * 100)}%`, note: 'what counts as a play in play counts' },
    { label: 'DJ mix trigger', value: `${Math.round(DJ_SKIP_THRESHOLD * 100)}%`, note: 'predicted skip chance at which DJ mode mixes into the next song' },
  ];
}

export { explainPick } from './contextualRecommendationService.js';
