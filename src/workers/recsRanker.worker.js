import { buildUpNextRecommendations, rankContextualSongs } from '../services/contextualRecommendationService.js';
import { buildTasteDeck } from '../services/tasteDeck.js';
import { buildTastePassport } from '../services/tastePassportService.js';
import { buildExploreMixes } from '../services/exploreService.js';
import { fitAndEvaluatePersonalRanker } from '../services/personalRankerCompute.js';

let librarySongs = [];
let gemmaVectors = null;
let playbackEvents = [];
let recommendationOptions = {};

self.onmessage = async event => {
  const { requestId, mode, payload, sync } = event.data || {};
  try {
    if (mode === 'fit-personal-ranker') {
      self.postMessage({ requestId, result: fitAndEvaluatePersonalRanker(payload || {}) });
      return;
    }
    if (sync) {
      for (const key of sync.removedOptions || []) delete recommendationOptions[key];
      Object.assign(recommendationOptions, sync.options);
      if ('librarySongs' in sync) librarySongs = sync.librarySongs;
      if ('gemmaVectors' in sync) gemmaVectors = sync.gemmaVectors;
      playbackEvents = sync.eventsReset ? sync.events : playbackEvents.concat(sync.events || []);
    }
    if (mode === 'taste-deck') {
      self.postMessage({ requestId, result: buildTasteDeck({ ...payload, songs: librarySongs, gemmaVectors, playbackEvents }) });
      return;
    }
    if (mode === 'taste-passport') {
      self.postMessage({ requestId, result: buildTastePassport({ ...payload, songs: librarySongs, gemmaVectors, playbackEvents }) });
      return;
    }
    if (mode === 'explore-mixes') {
      self.postMessage({ requestId, result: buildExploreMixes(librarySongs, { ...payload, playbackEvents, ...(gemmaVectors ? { gemmaVectors } : {}) }) });
      return;
    }
    if (mode === 'up-next') {
      const songs = await buildUpNextRecommendations({ ...recommendationOptions, ...payload, librarySongs, gemmaVectors, playbackEvents });
      self.postMessage({ requestId, songKeys: songs.map(s => s.songKey), items: songs });
      return;
    }
    if (mode === 'rank-contextual') {
      const ranked = rankContextualSongs(payload?.songs || [], payload?.options || {});
      self.postMessage({ requestId, songKeys: ranked.map(s => s.songKey), items: ranked });
      return;
    }
    self.postMessage({ requestId, error: `Unknown recs worker mode: ${mode}` });
  } catch (error) {
    self.postMessage({ requestId, error: error?.message || String(error) });
  }
};
