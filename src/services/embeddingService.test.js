import assert from 'node:assert/strict';
import test from 'node:test';
import { areVectorSpacesCompatible, buildUpNextRecommendations } from './contextualRecommendationService.js';
import {
  DEFAULT_AUDIO_EMBEDDING_MODEL,
  EMBEDDING_PROVIDERS,
  EMBEDDINGGEMMA2_VECTOR_SPACE,
  getPreferredVectorSpace,
} from './embeddingService.js';
import { GEMMA2_MODEL, RECS_V3_MODEL, RECS_V4_DIMENSIONS, RECS_V4_MODEL } from './gemmaVectors.js';

test('registers Gemma 2 and Recs v3/v4 metadata and prefers v4 > v3 > gemma2 when present', () => {
  assert.deepEqual(EMBEDDINGGEMMA2_VECTOR_SPACE, {
    model: GEMMA2_MODEL,
    dimensions: 256,
    provider: 'embeddinggemma2-service',
    vectorType: 'learned-audio',
  });
  assert.deepEqual(EMBEDDING_PROVIDERS.recsV4, {
    model: RECS_V4_MODEL,
    dimensions: 256,
    provider: 'sisic-recs-v4-pack',
    vectorType: 'learned-audio',
  });
  assert.equal(getPreferredVectorSpace([
    { songKey: 'g', embeddingModel: GEMMA2_MODEL },
    { songKey: 'v3', embeddingModel: RECS_V3_MODEL },
    { songKey: 'v4', embeddingModel: RECS_V4_MODEL },
  ]), EMBEDDING_PROVIDERS.recsV4);
  assert.equal(getPreferredVectorSpace([
    { songKey: 'g', embeddingModel: GEMMA2_MODEL },
    { songKey: 'v3', embeddingModel: RECS_V3_MODEL },
  ]), EMBEDDING_PROVIDERS.recsV3);
  assert.equal(getPreferredVectorSpace([{ songKey: 'a', embeddingModel: GEMMA2_MODEL }]), EMBEDDINGGEMMA2_VECTOR_SPACE);
  assert.equal(getPreferredVectorSpace([{ model: 'msd-musicnn-1', dimensions: 200, vectorType: 'learned-audio' }]).model, 'msd-musicnn-1');
  assert.equal(getPreferredVectorSpace([]), DEFAULT_AUDIO_EMBEDDING_MODEL);
});

test('Gemma, Recs v3, Recs v4, and MusiCNN vectors are incompatible spaces across different models', async () => {
  assert.equal(areVectorSpacesCompatible(
    { model: GEMMA2_MODEL, dimensions: 256, vectorType: 'learned-audio' },
    { model: 'msd-musicnn-1', dimensions: 200, vectorType: 'learned-audio' },
  ), false);
  assert.equal(areVectorSpacesCompatible(
    { model: RECS_V4_MODEL, dimensions: 256, vectorType: 'learned-audio' },
    { model: GEMMA2_MODEL, dimensions: 256, vectorType: 'learned-audio' },
  ), false);

  const unit256 = idx => Array.from({ length: RECS_V4_DIMENSIONS }, (_, i) => (i === idx ? 1 : 0));
  const unit64 = idx => Array.from({ length: 64 }, (_, i) => (i === idx ? 1 : 0));
  const songs = [
    { songKey: 'seed', artist: 'A', track: 'Seed', driveFileId: 'f1' },
    { songKey: 'near', artist: 'B', track: 'Near', driveFileId: 'f2' },
    { songKey: 'far', artist: 'C', track: 'Far', driveFileId: 'f3' },
  ];
  const gemmaVectors = new Map([
    ['seed', { embeddingModel: RECS_V4_MODEL, dimensions: 256, vector: unit256(7), endVector: unit64(3) }],
    ['near', { embeddingModel: RECS_V4_MODEL, dimensions: 256, vector: unit256(7), startVector: unit64(3) }],
    ['far', { embeddingModel: RECS_V4_MODEL, dimensions: 256, vector: unit256(99), startVector: unit64(1) }],
  ]);
  const recs = await buildUpNextRecommendations({
    currentSong: songs[0],
    librarySongs: songs,
    gemmaVectors,
    limit: 2,
  });
  assert.equal(recs[0].songKey, 'near');
  assert.equal(recs[0].embeddingModel, RECS_V4_MODEL);
  assert.ok(recs[0].similarityScore > 0.99);
});
