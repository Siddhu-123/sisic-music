import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';

// The device's own store, in memory: Node has no IndexedDB.
const store = globalThis.__importStore = { songs: new Map(), outbox: [], jobs: [] };
const fakeDb = `data:text/javascript,${encodeURIComponent(`
  const store = globalThis.__importStore;
  export const createImportJob = async job => ({ ...job, jobId: String(store.jobs.push(job)) });
  export const updateImportJob = async () => {};
  export const enqueueEmbeddingJob = async () => {};
  export const enqueueSyncOutbox = async item => { store.outbox.push(item); };
  export const findSongByFileIdentity = async id => [...store.songs.values()].find(song => song.fileIdentity === id);
  export const upsertSongToDb = async song => { const next = { ...store.songs.get(song.songKey), ...song }; store.songs.set(song.songKey, next); return next; };
`)}`;
const noEmbedding = 'data:text/javascript,export const getEmbeddingProvider = () => null;';
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/importService.js')) {
      if (specifier === '../db.js') return { url: fakeDb, shortCircuit: true };
      if (specifier === './embeddingService.js') return { url: noEmbedding, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { importAudioFile } = await import('./importService.js');

test('choosing the same file again sends what never reached Drive, once, and makes no second song', async () => {
  const uploads = [];
  let down = true;
  const driveService = { createImportedAudioJob: async (song, file) => {
    if (down) throw new Error('offline');
    uploads.push([song.songKey, file.name]);
    return { jobId: `job-${uploads.length}` };
  } };
  const withDrive = { driveService, driveFolderId: 'folder' };
  for (const [name, first] of [['A - Offline.mp3', {}], ['A - Failed.mp3', withDrive]]) {
    store.songs.clear(); store.outbox.length = 0; uploads.length = 0; down = true;
    const file = new File([name], name, { type: 'audio/mpeg' });
    assert.equal((await importAudioFile(file, first)).status, first.driveService ? 'failed' : 'complete');
    assert.equal((await importAudioFile(file, {})).status, 'duplicate', 'nothing to send it with yet');
    down = false;
    const again = await importAudioFile(file, withDrive);
    assert.equal(again.status, 'complete');
    assert.equal(again.driveJob.jobId, 'job-1');
    assert.equal((await importAudioFile(file, withDrive)).status, 'duplicate');
    assert.deepEqual([uploads.length, store.songs.size, store.outbox.length], [1, 1, 1]);
    assert.equal([...store.songs.values()][0].driveImportJobId, 'job-1');
  }
});
