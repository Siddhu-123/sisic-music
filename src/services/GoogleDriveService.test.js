import test from 'node:test';
import { setImmediate } from 'node:timers';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { escapeDriveQuery, GoogleDriveService, isAudioFileMetadata, normalizeStorageQuota, uniqueSongsByKey, SCOPES, SOURCE_FEEDBACK_FILENAME } from './GoogleDriveService.js';
import { getKnownDurationSeconds } from './downloadPolicy.js';

const revisionsUpTo = version => Response.json({ revisions: Array.from({ length: version }, (_, i) => ({ id: String(i + 1) })) });

test('index update merges a concurrent write from another device instead of losing it', async () => {
  const service = new GoogleDriveService();
  service.indexFileCache = new Map();
  service.findJsonIndexFile = async () => ({ id: 'index' });
  let version = 1;
  let remote = { songs: [{ songKey: 'a' }] };
  let reads = 0;
  let writes = 0;
  service.authorizedFetch = async (url, options) => {
    if (options.method === 'PATCH') {
      writes++;
      remote = JSON.parse(options.body);
      version++;
      return Response.json({ id: 'index', headRevisionId: String(version) });
    }
    if (url.includes('/revisions?')) return revisionsUpTo(version);
    if (url.includes('alt=media')) {
      const body = remote;
      // Another device (the Mac worker) writes right after our read.
      if (++reads === 1) { version++; remote = { songs: [{ songKey: 'a' }, { songKey: 'remote' }] }; }
      return Response.json(body);
    }
    return Response.json({ id: 'index', version: String(version), headRevisionId: String(version) });
  };
  await service.mutateJsonIndex('folder', 'index.json', 'songs', [], songs => [...songs, { songKey: 'local' }]);
  assert.equal(writes, 1);
  assert.deepEqual(remote.songs.map(song => song.songKey).sort(), ['a', 'local', 'remote']);
});

test('an unchanged index is read from the stored copy, a changed one from Drive', async () => {
  const kept = new Map();
  globalThis.caches = { open: async () => ({
    match: async url => kept.get(url)?.clone(),
    put: async (url, response) => { kept.set(url, response); },
  }) };
  try {
    let version = 1, remote = { songs: [{ songKey: 'a' }] }, reads = 0;
    const device = () => {
      const service = new GoogleDriveService();
      service.findJsonIndexFile = async () => ({ id: 'index' });
      service.authorizedFetch = async (url, options) => {
        if (options.method === 'PATCH') { remote = JSON.parse(options.body); version += 1; return Response.json({ id: 'index', version: String(version), headRevisionId: String(version) }); }
        if (url.includes('/revisions?')) return revisionsUpTo(version);
        if (url.includes('alt=media')) { reads += 1; return Response.json(remote); }
        return Response.json({ id: 'index', version: String(version), headRevisionId: String(version) });
      };
      return service;
    };
    const settle = async () => { // the copy is packed and kept in the background
      for (let i = 0; i < 400 && kept.values().next().value?.headers.get('X-Index-Version') !== String(version); i += 1) await new Promise(resolve => setTimeout(resolve, 5));
    };
    assert.deepEqual(await device().readJsonIndex('folder', 'index.json'), remote);
    await settle();
    assert.deepEqual(await device().readJsonIndex('folder', 'index.json'), remote);
    assert.equal(reads, 1);
    await device().mutateJsonIndex('folder', 'index.json', 'songs', [], songs => [...songs, { songKey: 'b' }]);
    await settle();
    assert.equal((await device().readJsonIndex('folder', 'index.json')).songs.length, 2);
    assert.equal(reads, 1, 'its own write is not downloaded again');
    remote = { songs: [] }; version += 1;
    assert.deepEqual(await device().readJsonIndex('folder', 'index.json'), { songs: [] });
    assert.equal(reads, 2);
  } finally { delete globalThis.caches; }
});

test('index requests retry rate limits and leave other 403 errors alone', async () => {
  const service = new GoogleDriveService();
  let calls = 0;
  service.authorizedFetch = async () => {
    calls++;
    return calls === 1 ? Response.json({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }, { status: 403 }) : new Response('{}');
  };
  assert.equal((await service.indexFetch('url', {}, 'index')).status, 200);
  assert.equal(calls, 2);
  service.authorizedFetch = async () => { calls++; return new Response('permission denied', { status: 403 }); };
  assert.equal((await service.indexFetch('url', {}, 'index')).status, 403);
  assert.equal(calls, 3);
});

test('song-index rebuild keeps newer DJ analysis instead of stale cached metadata', async () => {
  const service = new GoogleDriveService();
  service.listAudioFiles = async () => [{ id: 'audio', name: 'Artist - Track.mp3', mimeType: 'audio/mpeg',
    appProperties: { sisicSongKey: 'artist::track', sisicBpm: '121', sisicDjMetadataUpdatedAt: '2026-09-09T00:00:00Z' } }];
  service.readJsonIndex = async () => ({ songs: [{ songKey: 'artist::track', driveFileId: 'audio', bpm: 90,
    djMetadataUpdatedAt: '2026-09-08T00:00:00Z', genre: 'Jazz' }] });
  service.writeJsonIndex = async () => {};
  const result = await service.syncSongIndex('folder');
  assert.equal(result.songs[0].bpm, 121);
  assert.equal(result.songs[0].genre, 'Jazz');
});

test('isAudioFileMetadata rejects Sisic JSON records', () => {
  assert.equal(isAudioFileMetadata({ name: 'sisic-job-song.json', mimeType: 'application/json' }), false);
  assert.equal(isAudioFileMetadata({ name: 'Artist - Track.mp3', mimeType: 'audio/mpeg' }), true);
});

test('findSongInIndex does not trust a stale non-audio Drive ID', async () => {
  const service = new GoogleDriveService();
  service.readSongIndex = async () => ({ songs: [{
    songKey: 'artist::track',
    artist: 'Artist',
    track: 'Track',
    driveFileId: 'job-json-id',
    filename: 'Artist - Track.mp3',
  }] });
  service.getAudioFileMetadata = async () => null;

  const result = await service.findSongInIndex({ artist: 'Artist', track: 'Track' }, 'folder-id');
  assert.equal(result, null);
});

test('SCOPES allows shared index reads and writes across OAuth clients', () => {
  assert.equal(SCOPES, 'https://www.googleapis.com/auth/drive');
});

test('escapeDriveQuery sanitizes single quotes, backslashes, and control characters', () => {
  assert.strictEqual(escapeDriveQuery("Don't Stop Believin'"), "Don\\'t Stop Believin\\'");
  assert.strictEqual(escapeDriveQuery('Path\\To\\Song'), 'Path\\\\To\\\\Song');
  assert.strictEqual(escapeDriveQuery("AC/DC - Back in Black (1980)\0"), "AC/DC - Back in Black (1980)");
  assert.strictEqual(escapeDriveQuery("Line1\nLine2\r\t"), "Line1Line2");
  assert.strictEqual(escapeDriveQuery("Artist 'name' with \\slash\\ and 'quotes'"), "Artist \\'name\\' with \\\\slash\\\\ and \\'quotes\\'");
  assert.strictEqual(escapeDriveQuery(null), '');
  assert.strictEqual(escapeDriveQuery(undefined), '');
});

test('selectDownloadCandidate requeues the existing canonical job with the chosen URL', async () => {
  const service = new GoogleDriveService();
  const originalJob = {
    jobId: 'job-1',
    songKey: 'artist::track',
    artist: 'Artist',
    track: 'Track',
    status: 'needs-review',
    attempts: 1,
    replacementForFileId: 'old-audio',
    reviewCandidates: [{ candidateId: 'old-result' }],
  };
  let queue = { schemaVersion: 1, revision: 4, storageMode: 'canonical', jobs: [originalJob] };
  const feedback = [];
  service.readQueueIndex = async () => queue;
  service.writeJsonIndex = async (_folderId, filename, body) => {
    assert.equal(filename, 'sisic-queue.json');
    queue = body;
  };
  service.recordSourceFeedback = async (_folderId, _song, candidate, decision) => {
    feedback.push({ candidate, decision });
  };

  const result = await service.selectDownloadCandidate(
    'folder-id',
    { artist: 'Artist', track: 'Track', songKey: 'artist::track', downloadJob: originalJob },
    {
      candidateId: 'new-result',
      videoId: 'new-result',
      url: 'https://www.youtube.com/watch?v=new-result',
      title: 'Artist - Track Lyrics',
      uploader: 'Artist - Topic',
      duration: 200,
    },
  );

  assert.equal(result.queued, true);
  assert.equal(result.job.jobId, 'job-1');
  assert.equal(result.job.status, 'queued');
  assert.equal(result.job.attempts, 0);
  assert.equal(result.job.sourceUrl, 'https://www.youtube.com/watch?v=new-result');
  assert.equal(result.job.sourceSelectionMode, 'reviewed-youtube-candidate');
  assert.equal(result.job.durationSeconds, 200);
  assert.equal(result.job.allowLongDownload, false);
  assert.deepEqual(result.job.reviewCandidates, []);
  assert.equal(result.job.replacementForFileId, 'old-audio');
  assert.deepEqual(feedback, [{
    candidate: {
      candidateId: 'new-result',
      videoId: 'new-result',
      url: 'https://www.youtube.com/watch?v=new-result',
      title: 'Artist - Track Lyrics',
      uploader: 'Artist - Topic',
      duration: 200,
    },
    decision: 'accepted',
  }]);
  assert.equal(queue.jobs[0].sourceVideoId, 'new-result');
});

test('trashDownloadRequest cancels a review job without deleting the song', async () => {
  const service = new GoogleDriveService();
  const reviewJob = {
    jobId: 'job-review',
    songKey: 'artist::track',
    artist: 'Artist',
    track: 'Track',
    status: 'needs-review',
    reviewCandidates: [{ candidateId: 'long-result' }],
  };
  let queue = { schemaVersion: 1, revision: 1, storageMode: 'canonical', jobs: [reviewJob] };
  service.readQueueIndex = async () => queue;
  service.writeJsonIndex = async (_folderId, filename, body) => {
    assert.equal(filename, 'sisic-queue.json');
    queue = body;
  };

  const result = await service.trashDownloadRequest(
    'folder-id',
    { artist: 'Artist', track: 'Track', songKey: 'artist::track', downloadJob: reviewJob },
  );

  assert.equal(result.trashed, true);
  assert.equal(queue.jobs[0].status, 'cancelled');
  assert.equal(queue.jobs[0].reviewState, 'trashed');
  assert.equal(queue.jobs[0].lastError, 'Download request trashed by user.');
});

test('recordSourceFeedback writes one shared feedback index', async () => {
  const service = new GoogleDriveService();
  let written = null;
  service.mutateJsonIndex = async (_folderId, filename, key, defaults, mutator) => {
    assert.equal(filename, SOURCE_FEEDBACK_FILENAME);
    assert.equal(key, 'decisions');
    const decisions = await mutator([], {});
    written = { filename, decisions };
    return written;
  };

  const entry = await service.recordSourceFeedback(
    'folder-id',
    { artist: 'Artist', track: 'Track' },
    { candidateId: 'result-1', url: 'https://youtu.be/result-1', title: 'Track Lyrics', uploader: 'Artist' },
    'rejected',
  );

  assert.equal(written.filename, SOURCE_FEEDBACK_FILENAME);
  assert.equal(written.decisions.length, 1);
  assert.equal(written.decisions[0].songKey, 'artist::track');
  assert.equal(entry.decision, 'rejected');
});

test('writePlaylistIndex preserves empty playlists alongside populated ones', async () => {
  const service = new GoogleDriveService();
  let captured = null;
  service.mutateJsonIndex = async (_folderId, filename, key, defaults, mutator) => {
    assert.equal(filename, 'sisic-playlists.json');
    assert.equal(key, 'playlists');
    captured = await mutator(defaults, {});
    return captured;
  };

  await service.writePlaylistIndex('folder-id', [
    { playlistKey: 'empty', name: 'Empty Mix', songKeys: [] },
    { playlistKey: 'bass', name: 'Bass', songKeys: ['dzyz::chaos'] },
  ]);

  assert.deepEqual(captured.map(p => ({ key: p.playlistKey, count: p.songKeys.length })), [
    { key: 'empty', count: 0 },
    { key: 'bass', count: 1 },
  ]);
});

test('normalizeStorageQuota keeps omitted quota fields null and real zeros as 0', () => {
  const unlimited = normalizeStorageQuota({ usage: '2048' });
  assert.equal(unlimited.limitBytes, null);
  assert.equal(unlimited.usageBytes, 2048);
  assert.equal(unlimited.usageInDriveBytes, null);
  const empty = normalizeStorageQuota({ limit: '1000', usage: '0' });
  assert.equal(empty.limitBytes, 1000);
  assert.equal(empty.usageBytes, 0);
  assert.equal(normalizeStorageQuota(undefined).limitBytes, null);
});

test('uniqueSongsByKey keeps one entry per songKey and prefers the entry with a Drive file', () => {
  const songs = uniqueSongsByKey([
    { songKey: 'a::1', driveFileId: '' },
    { songKey: 'a::1', driveFileId: 'file-b' },
    { songKey: 'a::1', driveFileId: 'file-c' },
    { songKey: 'b::2', driveFileId: 'file-d' },
    { track: 'no key' },
  ]);
  assert.equal(songs.length, 3);
  assert.deepEqual(songs.filter(song => song.songKey === 'a::1').map(song => song.driveFileId), ['file-b']);
  assert.equal(songs.at(-1).track, 'no key');
  assert.deepEqual(uniqueSongsByKey(), []);
});

test('a start finds all its index files with one listing, versions included', async () => {
  const service = new GoogleDriveService();
  const urls = [];
  service.authorizedFetch = async url => {
    urls.push(url);
    if (url.includes('alt=media')) return Response.json({ songs: [], jobs: [] });
    return Response.json({ files: [{ id: 's', name: 'sisic-songs.json', version: '4' }, { id: 'q', name: 'sisic-queue.json', version: '9' }] });
  };
  await Promise.all([service.readJsonIndex('folder', 'sisic-songs.json'), service.readJsonIndex('folder', 'sisic-queue.json'), service.readJsonIndex('folder', 'sisic-deleted.json')]);
  assert.equal(urls.filter(url => url.includes('alt=media')).length, 2);
  assert.equal(urls.length, 3);
});

test('a replacement job never expects the length of the file it replaces', async () => {
  const service = new GoogleDriveService();
  service.readDeletedIndex = async () => ({ deleted: [] });
  service.findDeletedMatch = () => null;
  service.findDownloadJob = async () => null;
  service.createJobFile = async job => ({ ...job, jobFileId: 'queue:1' });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'old-audio', durationSeconds: 245, sourceDuration: 245 };

  const official = await service.requestSongDownload(song, 'folder-id', '', { replaceExisting: true, facts: { durationSeconds: 288 } });
  const unknown = await service.requestSongDownload(song, 'folder-id', '', { replaceExisting: true });
  const picked = await service.requestSongDownload(song, 'folder-id', 'https://www.youtube.com/watch?v=aaaaaaaaaaa', { replaceExisting: true, durationSeconds: 200 });

  assert.equal(official.job.durationSeconds, 288);
  assert.equal(unknown.job.durationSeconds, null);
  assert.equal(picked.job.durationSeconds, 200);
  assert.deepEqual([official, unknown, picked].map(result => result.job.durationSource), ['catalogue', '', 'video']);
});

test('a job keeps its length only while it still describes the chosen source', async () => {
  const service = new GoogleDriveService();
  service.updateQueueIndexJob = async (folder, existing, patch) => ({ ...existing, ...patch(existing) });
  service.recordSourceFeedback = async () => {};
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const select = async (job, candidate) => (await service.selectDownloadCandidate(
    'folder-id', { ...song, downloadJob: { jobId: 'job', durationSeconds: 245, ...job } }, candidate,
  )).job.durationSeconds;
  const sourced = { sourceVideoId: 'aaaaaaaaaaa', selectedSourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' };
  const other = { id: 'bbbbbbbbbbb', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' };

  assert.equal(await select(sourced, other), null);
  assert.equal(await select(sourced, { id: 'aaaaaaaaaaa', url: sourced.selectedSourceUrl }), 245);
  assert.equal(await select({}, other), 245);
  assert.equal(await select({ durationLimitExceeded: true }, other), null);
  assert.equal(await select(sourced, { ...other, duration: 200 }), 200);

  const retry = async job => (await service.retryDownloadSearch(
    'folder-id', { ...song, downloadJob: { jobId: 'job', durationSeconds: 245, ...job } },
  )).job.durationSeconds;
  assert.equal(await retry({}), 245);
  assert.equal(await retry({ replacementForFileId: 'old-audio' }), null);
  assert.equal(await retry({ durationLimitExceeded: true }), null);
  assert.equal(await retry({ reviewAction: 'accepted-candidate' }), null);

  // A replacement without a source: 245 is the old file's length unless the job says where it came from.
  const replacement = { replacementForFileId: 'old-audio' };
  assert.equal(await select(replacement, other), null);
  assert.equal(await select({ ...replacement, durationSource: 'catalogue', durationSeconds: 288 }, other), 288);
  assert.equal(await select({ ...replacement, ...sourced, durationSource: 'catalogue', durationSeconds: 288 }, other), 288);
  assert.equal(await retry({ ...replacement, durationSource: 'catalogue', durationSeconds: 288 }), 288);
  assert.equal(await retry({ durationSource: 'video' }), null);
});

test('an old replacement without a source loses the replaced file\'s length everywhere it can pass through', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const other = { id: 'bbbbbbbbbbb', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' };
  const base = { jobId: 'job', ...song, status: 'failed', durationSeconds: 245, updatedAt: '2026-01-01T00:00:00Z' };
  const open = job => {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs: [{ ...base, ...job }] }, 'sisic-source-feedback.json': { decisions: [] } });
    return { service: drive.device(), row: () => drive.body('sisic-queue.json').jobs.find(item => item.status === 'queued') };
  };
  const length = row => [getKnownDurationSeconds(row), row.durationSource];
  const signs = [{ replacementForFileId: 'old' }, { previousUploadedFileId: 'old' }, { replacementStatus: 'pending' }, { qualityStatus: 'pending-replacement' }, { reviewAction: 'reject-video' }];
  for (const sign of signs) {
    // The worker also reads these names, so an empty durationSeconds alone is not enough.
    const row = { ...sign, durationMs: 245000, duration: 245, sourceDuration: 245 };
    // What this device remembers of the job is older than what Drive has.
    const stale = { ...song, downloadJob: base };
    const picked = open(row); await picked.service.selectDownloadCandidate('folder', stale, other);
    assert.deepEqual(length(picked.row()), [null, ''], JSON.stringify(sign));
    const again = open(row); await again.service.retryDownloadSearch('folder', stale);
    assert.deepEqual(length(again.row()), [null, ''], JSON.stringify(sign));
    // Asked for afresh after the replacement failed.
    const fresh = open(row); await fresh.service.requestSongDownload({ ...song, durationSeconds: 245 }, 'folder');
    assert.deepEqual(length(fresh.row()), [null, ''], JSON.stringify(sign));
    // Still waiting: asking again puts the row right instead of leaving it for the worker.
    const waiting = open({ ...row, status: 'queued' });
    const result = await waiting.service.requestSongDownload(song, 'folder', '', { replaceExisting: true, facts: Promise.resolve({ durationSeconds: 288 }) });
    assert.deepEqual([result.queued, result.alreadyQueued, ...length(waiting.row())], [false, true, 288, 'catalogue'], JSON.stringify(sign));
  }
  const kept = open({ replacementForFileId: 'old', status: 'queued', durationSource: 'catalogue', durationSeconds: 288 });
  await kept.service.requestSongDownload(song, 'folder', '', { replaceExisting: true });
  assert.equal(kept.row().durationSeconds, 288);
  const chosen = open({ replacementForFileId: 'old', status: 'queued', sourceVideoId: 'aaaaaaaaaaa', durationSeconds: 200 });
  await chosen.service.requestSongDownload(song, 'folder', '', { replaceExisting: true });
  assert.equal(chosen.row().durationSeconds, 200);
  const plain = open({}); await plain.service.retryDownloadSearch('folder', { ...song, downloadJob: base });
  assert.equal(plain.row().durationSeconds, 245);
});

test('a finished download whose file has gone from Drive can be requested again', async () => {
  const service = new GoogleDriveService();
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const done = { jobId: 'old', songKey: song.songKey, status: 'done', uploadedFileId: 'audio' };
  let file = { id: 'audio', name: 'Artist - Track.mp3', mimeType: 'audio/mpeg', trashed: true };
  service.readDeletedIndex = async () => ({ deleted: [] });
  service.findDownloadJob = async () => done;
  service.createJobFile = async job => ({ ...job, jobFileId: 'queue:1' });
  service.driveGet = async () => Response.json(file);
  assert.equal(await service.getAudioFileMetadata('audio'), null, 'a file in the Drive trash is not playable');
  const again = await service.requestSongDownload(song, 'folder-id', '', { allowRedownload: true });
  assert.equal(again.queued, true);
  assert.notEqual(again.job.jobId, 'old');
  file = { ...file, trashed: false };
  assert.equal((await service.requestSongDownload(song, 'folder-id', '', { allowRedownload: true })).job, done);
});

test('a look-up that fails for another reason than a missing file does not call the song gone', async () => {
  const service = new GoogleDriveService();
  service.authorizedFetch = async () => Response.json({ error: { message: 'File not found' } }, { status: 404 });
  assert.equal(await service.getAudioFileMetadata('audio'), null);
  service.authorizedFetch = async () => Response.json({ error: { message: 'Rate limit' } }, { status: 403 });
  await assert.rejects(service.getAudioFileMetadata('audio'), /403/);
  service.authorizedFetch = async () => { throw new TypeError('Load failed'); };
  await assert.rejects(service.getAudioFileMetadata('audio'), /Load failed/);
});

test('a song whose file is already gone from Drive can still be deleted', async () => {
  const service = new GoogleDriveService();
  const written = {};
  service.mutateJsonIndex = async (folder, name, key, start, change) => ({ [key]: written[name] = await change([]) });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'audio' };
  service.authorizedFetch = async () => new Response('File not found', { status: 404 });
  assert.equal((await service.deleteReadySong('folder', song)).songKey, song.songKey);
  service.authorizedFetch = async () => new Response('no', { status: 403 });
  await assert.rejects(service.deleteReadySong('folder', song), /403/);
});

test('a song the Mac adds while the list is rebuilt stays in the list', async () => {
  const service = new GoogleDriveService();
  service.findJsonIndexFile = async () => ({ id: 'index' });
  let version = 1, remote = { songs: [{ songKey: 'a::a', driveFileId: '1' }] };
  service.listAudioFiles = async () => {
    const files = [{ id: '1', name: 'a - a.mp3', appProperties: { sisicSongKey: 'a::a' } }];
    version += 1; remote = { songs: [...remote.songs, { songKey: 'b::b', driveFileId: '2' }] };
    return files;
  };
  service.authorizedFetch = async (url, options) => {
    if (options.method === 'PATCH') { remote = JSON.parse(options.body); version += 1; return Response.json({ id: 'index', headRevisionId: String(version) }); }
    if (url.includes('/revisions?')) return revisionsUpTo(version);
    return Response.json(url.includes('alt=media') ? remote : { id: 'index', version: String(version), headRevisionId: String(version) });
  };
  await service.syncSongIndex('folder');
  assert.deepEqual(remote.songs.map(song => song.songKey).sort(), ['a::a', 'b::b']);
});

test('one failed look-up of the Drive user is not remembered', async () => {
  const service = new GoogleDriveService();
  service.getValidAccessToken = async () => 'token';
  let down = true;
  service.driveGet = async () => { if (down) throw new Error('offline'); return Response.json({ user: { permissionId: 'me' } }); };
  assert.equal(await service.getCurrentDriveUser(), null);
  down = false;
  assert.equal((await service.getCurrentDriveUser())?.permissionId, 'me');
});

test('a job change keeps what the Mac wrote while the queue was being changed', async () => {
  const service = new GoogleDriveService();
  service.findJsonIndexFile = async () => ({ id: 'index' });
  const job = (jobId, status, updatedAt) => ({ jobId, songKey: `${jobId}::song`, artist: jobId, track: 'song', status, updatedAt });
  let version = 1, remote = { storageMode: 'canonical-queue-index', jobs: [job('a', 'queued', '2026-01-01'), job('b', 'queued', '2026-01-01')] };
  service.authorizedFetch = async (url, options) => {
    if (options.method === 'PATCH') { remote = JSON.parse(options.body); version += 1; return Response.json({ id: 'index', headRevisionId: String(version) }); }
    if (url.includes('/revisions?')) return revisionsUpTo(version);
    return Response.json(url.includes('alt=media') ? remote : { id: 'index', version: String(version), headRevisionId: String(version) });
  };
  service.assertJobRequester = async () => {
    // The Mac finishes job b, and the app's own poll reads that, between our read and our write.
    version += 1; remote = { ...remote, jobs: [remote.jobs[0], job('b', 'done', '2026-01-02')] };
    await service.readQueueIndex('folder');
  };
  await service.updateQueueIndexJob('folder', { jobId: 'a' }, { status: 'cancelled' });
  assert.deepEqual(Object.fromEntries(remote.jobs.map(item => [item.jobId, item.status])), { a: 'cancelled', b: 'done' });
});

// One Drive folder with its revisions, and any number of devices writing to it. `hold` stops one write until it is released.
function fakeDrive(start) {
  let clock = Date.parse('2026-01-01T00:00:00Z'), made = 0;
  const make = (id, name, text, revision = `${id}-0`) => ({ id, name, createdTime: new Date(clock += 1000).toISOString(), revisions: [{ id: revision, text }], version: 1 });
  const files = new Map(Object.entries(start).map(([name, body]) => [name, make(name, name, JSON.stringify(body))]));
  const trashed = [];
  const drive = {
    files, trashed, renamed: [], fail: () => null,
    body: name => JSON.parse(files.get(name).revisions.at(-1).text),
    device() {
      const service = new GoogleDriveService();
      service.getValidAccessToken = async () => 'token';
      service.getCurrentDriveUser = async () => null;
      service.driveList = async query => {
        if (query.includes("key='sisicImport")) return [];
        const names = [...query.matchAll(/name='([^']+)'/g)].map(match => match[1]);
        return [...files.values()].filter(file => (!file.trashed || (query.includes("key='sisicMerging'") && file.appProperties?.sisicMerging === 'true')) && (!names.length || names.includes(file.name)))
          .map(({ id, name, createdTime, appProperties, trashed: gone, revisions }) => ({ id, name, createdTime, modifiedTime: createdTime, appProperties, trashed: Boolean(gone), headRevisionId: revisions.at(-1).id }));
      };
      service.authorizedFetch = async (url, options = {}) => {
        const { pathname, searchParams } = new URL(url);
        if (options.method === 'POST') {
          await drive.fail({ url, options, name: '', service });
          const { name } = JSON.parse(await options.body.get('metadata').text()), id = `${name}#${++made}`;
          files.set(id, make(id, name, await options.body.get('file').text()));
          return Response.json({ id, name });
        }
        const parts = pathname.split('/files/')[1].split('/').map(decodeURIComponent), file = files.get(parts[0]);
        const refused = await drive.fail({ url, options, name: parts[0], service });
        if (refused) return new Response('refused', { status: refused });
        if (options.method === 'PATCH' && !file && !JSON.parse(options.body).trashed) { drive.renamed.push([parts[0], JSON.parse(options.body).name]); return Response.json({ id: parts[0] }); }
        if (options.method === 'PATCH' && !file) { trashed.push(parts[0]); return Response.json({ id: parts[0], trashed: true }); }
        if (options.method === 'PATCH' && !searchParams.has('uploadType')) {
          const change = JSON.parse(options.body), marks = Object.entries({ ...file.appProperties, ...change.appProperties }).filter(([, value]) => value !== null);
          Object.assign(file, { trashed: change.trashed ?? file.trashed, appProperties: Object.fromEntries(marks), version: file.version + 1 });
          return Response.json({ id: file.id, trashed: file.trashed });
        }
        if (options.method === 'PATCH') {
          const revision = { id: `${file.name}-${file.revisions.length}`, text: options.body };
          file.revisions.push(revision); file.version += 1;
          return Response.json({ id: file.id, name: file.name, version: String(file.version), headRevisionId: revision.id, trashed: Boolean(file.trashed) });
        }
        if (parts[1] === 'revisions' && !parts[2]) return Response.json({ revisions: file.revisions.map(({ id }) => ({ id })) });
        const revision = parts[2] ? file.revisions.find(item => item.id === parts[2]) : file.revisions.at(-1);
        if (searchParams.get('alt') === 'media') return new Response(revision.text);
        return Response.json({ id: file.id, version: String(file.version), headRevisionId: file.revisions.at(-1).id, trashed: Boolean(file.trashed) });
      };
      return service;
    },
    /** Every device passes its version check before any of them writes. */
    together(count) {
      let waiting = [];
      drive.fail = ({ options }) => {
        if (options.method !== 'PATCH' || !waiting) return null;
        return new Promise(resolve => {
          waiting.push(resolve);
          if (waiting.length === count) { const all = waiting; waiting = null; all.forEach(go => go(null)); }
        });
      };
    },
  };
  return drive;
}
const emptyFolder = { 'sisic-songs.json': { songs: [] }, 'sisic-queue.json': { storageMode: 'canonical', jobs: [] }, 'sisic-deleted.json': { deleted: [] }, 'sisic-duplicates.json': { duplicates: [] } };

test('devices that all checked the same version keep each other\'s changes', async t => {
  // Every try of every device at the same moment, which is the worst order there is, and then in any order.
  const realTimeout = globalThis.setTimeout;
  let spread = 0;
  t.mock.method(globalThis, 'setTimeout', run => realTimeout(run, Math.random() * spread));
  for (let round = 0; round < 60; round += 1) {
    const count = 2 + (round % 4), drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'old' }, { songKey: 'removed' }] } });
    spread = round < 20 ? 0 : 4;
    drive.together(count);
    await Promise.all(Array.from({ length: count }, (_, i) => drive.device().mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => (
      i ? [...songs, { songKey: `new-${i}` }] : songs.filter(song => song.songKey !== 'removed')
    ))));
    assert.deepEqual(drive.body('sisic-songs.json').songs.map(song => song.songKey).sort(), [...Array.from({ length: count - 1 }, (_, i) => `new-${i + 1}`), 'old']);
  }
});

const songKeys = (drive, name = 'sisic-songs.json') => drive.body(name).songs.map(song => song.songKey).sort();
const addSong = (service, songKey) => service.mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => [...songs, { songKey }]);
const removeSong = (service, songKey) => service.mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => songs.filter(song => song.songKey !== songKey));

test('putting a lost change back does not undo what a third device removed meanwhile', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  for (const removed of ['b', 'kept']) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'kept' }] } });
    // A and B have read the same list. A writes, B writes over it, and before B looks at what it replaced, C removes a song.
    const a = drive.device(), b = drive.device();
    let done = false;
    drive.fail = async ({ options, url, service }) => {
      if (service !== b || done) return null;
      if (options.method === 'PATCH') await addSong(a, 'a');
      if (url.includes('/revisions?')) { done = true; await removeSong(drive.device(), removed); }
      return null;
    };
    await addSong(b, 'b');
    assert.equal(done, true);
    assert.deepEqual(songKeys(drive), ['a', 'b', 'kept'].filter(key => key !== removed));
  }
});

test('a write by the Mac worker, which does not look at what it replaced, removes nothing by accident', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { revision: 4, songs: [{ songKey: 'kept' }, { songKey: 'gone' }] } });
  const file = drive.files.get('sisic-songs.json'), a = drive.device(), b = drive.device();
  const worker = songs => { file.version += 1; file.revisions.push({ id: `worker-${file.revisions.length}`, text: JSON.stringify({ revision: 5, updatedBy: 'mac-worker', songs }) }); };
  let done = false;
  drive.fail = async ({ options, service }) => {
    if (service !== b || options.method !== 'PATCH' || done) return null;
    done = true;
    await addSong(a, 'a');
    worker([{ songKey: 'kept' }, { songKey: 'worker' }]); // read before A wrote: it took out "gone", and knows nothing of "a"
    return null;
  };
  await addSong(b, 'b');
  assert.deepEqual(songKeys(drive), ['a', 'b', 'kept', 'worker']);
});

test('changes survive when Drive no longer lists the older revisions, or lists them in pages', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  for (const listing of ['short', 'paged']) {
    const drive = fakeDrive(emptyFolder);
    const a = drive.device(), b = drive.device(), fetch = b.authorizedFetch;
    let done = false;
    drive.fail = async ({ options, service }) => {
      if (service === b && options.method === 'PATCH' && !done) { done = true; await addSong(a, 'a'); }
      return null;
    };
    b.authorizedFetch = async (url, options) => {
      const answer = await fetch(url, options);
      if (!url.includes('/revisions?')) return answer;
      const { revisions } = await answer.json();
      if (listing === 'short') return Response.json({ revisions: revisions.slice(-2) });
      const at = Number(new URL(url).searchParams.get('pageToken')) || 0;
      return Response.json({ revisions: revisions.slice(at, at + 1), ...(at + 1 < revisions.length ? { nextPageToken: String(at + 1) } : {}) });
    };
    await addSong(b, 'b');
    assert.deepEqual(songKeys(drive), ['a', 'b'], listing);
  }
});

test('two devices that each make a missing list end up with one, holding both changes', async t => {
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const { 'sisic-songs.json': _, ...withoutSongs } = emptyFolder;
  const alive = drive => [...drive.files.values()].filter(file => file.name === 'sisic-songs.json' && !file.trashed);
  for (const order of ['same moment', 'one after the other', 'one stopped']) {
    const drive = fakeDrive(withoutSongs), a = drive.device(), b = drive.device();
    let waiting = [];
    drive.fail = ({ options }) => (options.method !== 'POST' || !waiting ? null : new Promise(resolve => {
      waiting.push(resolve);
      if (waiting.length < 2) return;
      const [first, second] = waiting; waiting = null;
      first(null);
      if (order === 'same moment') second(null); else realTimeout(() => second(null), 5);
    }));
    if (order === 'one stopped') { const find = b.findJsonIndexFile.bind(b); let looks = 0; b.findJsonIndexFile = (...args) => { if (++looks > 3) throw new Error('closed'); return find(...args); }; }
    const results = await Promise.allSettled([addSong(a, 'a'), addSong(b, 'b')]);
    if (order === 'one stopped') { assert.equal(results[1].status, 'rejected'); await addSong(drive.device(), 'c'); } else assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
    assert.equal(alive(drive).length, 1, order);
    const keys = JSON.parse(alive(drive)[0].revisions.at(-1).text).songs.map(song => song.songKey).sort();
    assert.deepEqual(keys, order === 'one stopped' ? ['a', 'b', 'c'] : ['a', 'b'], order);
    // A device that still holds the merged-away file goes on in the one that is left.
    await addSong(b, 'later').catch(() => {});
    if (order !== 'one stopped') assert.ok(JSON.parse(alive(drive)[0].revisions.at(-1).text).songs.some(song => song.songKey === 'later'));
  }
});

test('a change that reaches a second copy of a list while it is merged away is kept, or reported', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const extra = { songs: [{ songKey: 'both' }, { songKey: 'taken out' }] };
  for (const [change, expected] of [['adds', ['both', 'late', 'mine', 'taken out']], ['removes', ['both', 'mine']], ['never stops', null]]) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'both' }] }, 'copy': extra });
    const copy = drive.files.get('copy');
    copy.name = 'sisic-songs.json';
    let writes = 0;
    const write = songs => { writes += 1; copy.version += 1; copy.revisions.push({ id: `late-${writes}`, text: JSON.stringify({ songs }) }); };
    drive.fail = ({ name, options, url }) => {
      if (name !== 'copy') return null;
      const trashing = options.method === 'PATCH' && !url.includes('uploadType');
      if (change === 'never stops') { if (!options.method && url.includes('fields=')) write([{ songKey: `late-${writes}` }]); }
      else if (trashing && !writes) write(change === 'adds' ? [...extra.songs, { songKey: 'late' }] : [{ songKey: 'both' }]);
      return null;
    };
    const run = addSong(drive.device(), 'mine');
    if (!expected) { await assert.rejects(run, /Another device/); continue; }
    await run;
    assert.equal(writes, 1);
    assert.deepEqual(songKeys(drive), expected, change);
    assert.equal(copy.trashed, true);
  }
});

test('where Drive does not show what a write replaced, the write is reported as not confirmed', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  for (const listing of ['only the newest', 'nothing', 'up to the old head', 'late', 'no name for ours']) {
    const drive = fakeDrive(emptyFolder), a = drive.device(), b = drive.device(), fetch = b.authorizedFetch;
    let done = false, looks = 0;
    drive.fail = async ({ options, service }) => {
      if (service === b && options.method === 'PATCH' && !done) { done = true; await addSong(a, 'a'); }
      return null;
    };
    b.authorizedFetch = async (url, options) => {
      const answer = await fetch(url, options);
      if (listing === 'no name for ours' && options?.method === 'PATCH') { const { headRevisionId: _, ...rest } = await answer.json(); return Response.json(rest); }
      if (!url.includes('/revisions?')) return answer;
      const { revisions } = await answer.json();
      looks += 1;
      return Response.json({ revisions: listing === 'nothing' ? [] : listing === 'up to the old head' ? revisions.slice(0, 1) : listing === 'late' && looks > 1 ? revisions : revisions.slice(-1) });
    };
    if (listing === 'late') { await addSong(b, 'b'); assert.deepEqual(songKeys(drive), ['a', 'b']); } else await assert.rejects(addSong(b, 'b'), /does not show whether another device/, listing);
  }
});

test('a tab closed right after trashing a second copy of a list loses nothing: the next start goes on from there', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const settled = async () => { for (let i = 0; i < 400; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  for (const late of [true, false]) {
    for (const next of ['a start', 'a change']) {
      const drive = fakeDrive(emptyFolder), a = drive.device();
      const copy = { ...drive.files.get('sisic-songs.json'), id: 'copy', createdTime: '2026-01-01T00:00:30Z', revisions: [{ id: 'copy-0', text: '{"songs":[{"songKey":"merged"}]}' }] };
      drive.files.set('copy', copy);
      drive.fail = ({ name, options, service }) => {
        if (service !== a) return null;
        if (copy.trashed) return new Promise(() => {}); // the tab is closed
        if (late && name === 'copy' && options.method === 'PATCH') copy.revisions.push({ id: 'copy-1', text: '{"songs":[{"songKey":"merged"},{"songKey":"late"}]}' });
        return null;
      };
      addSong(a, 'a');
      await settled();
      assert.deepEqual([copy.trashed, copy.appProperties, songKeys(drive)], [true, { sisicMerging: 'true', sisicMergedRevision: 'copy-0' }, ['a', 'merged']]);
      const b = drive.device();
      const before = drive.files.get('sisic-songs.json').version;
      if (next === 'a start') { await b.loadDriveIndexes('folder', { perUser: true }); await settled(); } else await addSong(b, 'b');
      assert.deepEqual(songKeys(drive), ['a', 'merged', ...(late ? ['late'] : []), ...(next === 'a change' ? ['b'] : [])].sort(), `${late}, ${next}`);
      assert.deepEqual([copy.trashed, copy.appProperties], [true, {}]);
      if (!late && next === 'a start') assert.equal(drive.files.get('sisic-songs.json').version, before, 'nothing was missing, nothing is written');
    }
  }
});

test('a tab closed right after writing over another device\'s change: the next change of the list puts it back', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'old' }, { songKey: 'removed' }] } }), a = drive.device(), b = drive.device();
  let closed = false;
  drive.fail = async ({ url, options, service }) => {
    if (service !== b) return null;
    if (closed) return 500;
    if (options.method === 'PATCH') await a.mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => [...songs.filter(song => song.songKey !== 'removed'), { songKey: 'a' }]);
    if (url.includes('/revisions?')) { closed = true; return 500; }
    return null;
  };
  await assert.rejects(addSong(b, 'b'), /500/);
  assert.deepEqual(songKeys(drive), ['b', 'old', 'removed']);
  await addSong(drive.device(), 'c');
  assert.deepEqual(songKeys(drive), ['a', 'b', 'c', 'old']);
  let reads = 0;
  drive.fail = ({ url }) => { reads += /revisions\/[^?]+\?alt/.test(url) ? 1 : 0; return null; };
  await addSong(drive.device(), 'd');
  assert.equal(reads, 0, 'looked at once');
});

/** The Mac worker as it is: it reads the whole list, changes it, and writes it back one number up, without looking. */
const macWorker = drive => {
  const file = drive.files.get('sisic-queue.json');
  return {
    read: () => drive.body('sisic-queue.json'),
    write: (read, change) => {
      const { storageMode } = read;
      file.version += 1;
      file.revisions.push({ id: `mac-${file.revisions.length}`, text: JSON.stringify({ schemaVersion: 1, revision: (read.revision || 0) + 1, updatedAt: '2026-01-02T00:00:00Z', updatedBy: 'mac-worker', jobs: change(read.jobs), ...(storageMode ? { storageMode } : {}) }) });
    },
  };
};
const queued = (jobId, more = {}) => ({ jobId, songKey: `artist::${jobId}`, artist: 'Artist', track: jobId, status: 'queued', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...more });
const states = jobs => Object.fromEntries(jobs.map(job => [job.jobId, job.status]));
const taking = jobId => jobs => jobs.map(job => (job.jobId === jobId ? { ...job, status: 'downloading', updatedAt: '2026-01-02T00:00:00.000Z' } : job));

test('a change that was saved while the Mac worker held an older list is there again for every device', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  for (const next of ['opens', 'changes the list']) {
    for (const saved of [1, 2]) {
      const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('x'), queued('cancelled here')] } });
      const mac = macWorker(drive), read = mac.read();
      const a = drive.device();
      await a.createJobFile(queued('ack'), 'folder');
      if (saved === 2) await drive.device().updateQueueIndexJob('folder', queued('cancelled here'), { status: 'cancelled' });
      mac.write(read, taking('x'));
      const wanted = { x: 'downloading', ack: 'queued', 'cancelled here': saved === 2 ? 'cancelled' : 'queued' };
      const third = drive.device();
      if (next === 'opens') assert.deepEqual(states((await third.readQueueIndex('folder')).jobs), wanted);
      else { await third.createJobFile(queued('later'), 'folder'); wanted.later = 'queued'; }
      assert.deepEqual(states(drive.body('sisic-queue.json').jobs), wanted, `${next}, ${saved}`);
    }
  }
});

test('what the Mac worker takes out of the list it read stays out, and its writes in a row are not looked through', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('x'), queued('y')] } });
  const mac = macWorker(drive);
  await drive.device().createJobFile(queued('ack'), 'folder');
  mac.write(mac.read(), jobs => jobs.filter(job => job.jobId !== 'y'));
  assert.deepEqual(states((await drive.device().readQueueIndex('folder')).jobs), { ack: 'queued', x: 'queued' });
  for (let i = 0; i < 20; i += 1) mac.write(mac.read(), taking('x'));
  const { version } = drive.files.get('sisic-queue.json');
  let looks = 0;
  drive.fail = ({ url, options }) => { if (url.includes('/revisions/')) { looks += 1; assert.match(options.headers.Range, /^bytes=0-\d+$/, 'only the beginning'); } return null; };
  assert.deepEqual(states((await drive.device().readQueueIndex('folder')).jobs), { ack: 'queued', x: 'downloading' });
  assert.equal(looks, 1);
  assert.equal(drive.files.get('sisic-queue.json').version, version, 'nothing was missing, nothing is written');
});

test('where Drive refuses to show the earlier versions, the list can be read but is not written over', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('x')] } });
  const mac = macWorker(drive), read = mac.read();
  await drive.device().createJobFile(queued('ack'), 'folder');
  mac.write(read, taking('x'));
  const { version } = drive.files.get('sisic-queue.json'), device = drive.device();
  let denied = true;
  drive.fail = ({ url, service }) => (denied && service === device && url.includes('/revisions') ? 403 : null);
  assert.deepEqual(states((await device.readQueueIndex('folder')).jobs), { x: 'downloading' });
  await assert.rejects(device.createJobFile(queued('mine'), 'folder'), /nothing was changed/);
  assert.equal(drive.files.get('sisic-queue.json').version, version);
  denied = false;
  await device.createJobFile(queued('mine'), 'folder');
  assert.deepEqual(states(drive.body('sisic-queue.json').jobs), { x: 'downloading', ack: 'queued', mine: 'queued' });
});

test('two devices and the Mac worker that all read the same list each keep their change', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('x')] } });
  const mac = macWorker(drive), read = mac.read(), a = drive.device(), b = drive.device();
  let closed = false;
  drive.fail = async ({ options, service }) => {
    if (service !== b) return null;
    if (closed) return 500;
    if (options.method === 'PATCH') { await a.createJobFile(queued('a'), 'folder'); closed = true; } // closed before it looked at what it replaced
    return null;
  };
  await assert.rejects(b.createJobFile(queued('b'), 'folder'), /500/);
  mac.write(read, taking('x'));
  await drive.device().readQueueIndex('folder');
  assert.deepEqual(states(drive.body('sisic-queue.json').jobs), { x: 'downloading', a: 'queued', b: 'queued' });
});

test('a device that writes between two writes of the Mac worker keeps its change, also when it is closed at once', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('x')] } });
  const mac = macWorker(drive), device = drive.device();
  let closed = false, read;
  drive.fail = ({ options, service }) => {
    if (service !== device) return null;
    if (closed) return 500;
    if (options.method === 'PATCH') { mac.write(mac.read(), taking('x')); read = mac.read(); closed = true; }
    return null;
  };
  await assert.rejects(device.createJobFile(queued('ack'), 'folder'), /500/);
  mac.write(read, jobs => jobs.map(job => ({ ...job, progress: 50 }))); // as many up as the device's own write
  assert.deepEqual(states((await drive.device().readQueueIndex('folder')).jobs), { x: 'downloading', ack: 'queued' });
});

test('a request left out for another one of the same song does not come back when that one is cancelled', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [] } }), a = drive.device(), b = drive.device(), c = drive.device();
  const song = { songKey: 'artist::track' }, kept = queued('kept', { ...song, sourceFileId: 'own file' });
  let done = false, blind = 1;
  drive.fail = async ({ url, options, service }) => {
    if (service === b && options.method === 'PATCH' && !done) { done = true; await a.createJobFile(queued('left out', song), 'folder'); }
    return service === c && url.includes('/revisions?') && blind-- > 0 ? 500 : null; // it cannot look back when it reads
  };
  await b.createJobFile(kept, 'folder');
  assert.deepEqual(states(drive.body('sisic-queue.json').jobs), { kept: 'queued' });
  await c.updateQueueIndexJob('folder', kept, { status: 'cancelled' });
  assert.deepEqual(states((await drive.device().readQueueIndex('folder')).jobs), { kept: 'cancelled' });
});

test('every write counts higher than the one it replaces, also when it was made from an older list', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { revision: 3, songs: [] } });
  const a = drive.device(), b = drive.device(), read = await b.readJsonIndex('folder', 'sisic-songs.json');
  for (const key of ['one', 'two', 'three']) await addSong(a, key);
  await b.writeJsonIndex('folder', 'sisic-songs.json', { ...read, revision: 4, songs: [{ songKey: 'late' }] }, read);
  const numbers = drive.files.get('sisic-songs.json').revisions.map(({ text }) => JSON.parse(text).revision);
  assert.deepEqual(numbers, [3, 4, 5, 6, 7]);
  assert.deepEqual(songKeys(drive), ['late', 'one', 'three', 'two']);
});

test('a device closed after writing over another one\'s request for the same song leaves one job, not two', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const same = { songKey: 'artist::track', track: 'Track' };
  for (const [first, second, kept] of [
    [{}, { createdAt: '2026-01-01T00:00:01.000Z' }, ['a']],
    [{}, { sourceFileId: 'own file', createdAt: '2026-01-01T00:00:01.000Z' }, ['b']],
    [{ replacementForFileId: 'old file', createdAt: '2026-01-01T00:00:01.000Z' }, {}, ['a']],
    [{ sourceFileId: 'one' }, { sourceFileId: 'two' }, ['a', 'b']], // two files someone chose: neither is thrown away
  ]) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { revision: 7, storageMode: 'canonical', jobs: [queued('other')] } }), a = drive.device(), b = drive.device();
    let closed = false;
    drive.fail = async ({ options, service }) => {
      if (service !== b) return null;
      if (closed) return 500;
      if (options.method === 'PATCH') { await a.createJobFile(queued('a', { ...same, ...first }), 'folder'); closed = true; }
      return null;
    };
    await assert.rejects(b.createJobFile(queued('b', { ...same, ...second }), 'folder'), /500/);
    const shown = (await drive.device().readQueueIndex('folder')).jobs;
    for (const jobs of [shown, drive.body('sisic-queue.json').jobs]) assert.deepEqual(jobs.map(job => job.jobId).sort(), [...kept, 'other']);
  }
});

test('a job file from before the one list does not stand in the way of a new request', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const drive = fakeDrive(emptyFolder), device = drive.device(), list = device.driveList;
  drive.files.set('old', { id: 'old', name: 'sisic-job-old.json', version: 1, revisions: [{ id: 'old-0', text: JSON.stringify(queued('old', song)) }] });
  device.driveList = async query => (query.includes('sisic-job-') ? [{ id: 'old', name: 'sisic-job-old.json' }] : list(query));
  const { alreadyQueued, job } = await device.requestSongDownload(song, 'folder');
  assert.ok(!alreadyQueued);
  assert.deepEqual(drive.body('sisic-queue.json').jobs.map(item => item.jobId), [job.jobId]);
});

test('copies of a list from long ago are left alone, and the newest is used as the Mac worker does', async () => {
  const drive = fakeDrive(emptyFolder), device = drive.device();
  device.driveList = async () => [
    { id: 'sisic-songs.json', name: 'sisic-songs.json', createdTime: '2026-05-01T00:00:00Z', modifiedTime: '2026-12-01T00:00:00Z' },
    { id: 'old', name: 'sisic-songs.json', createdTime: '2026-01-01T00:00:00Z', modifiedTime: '2026-02-01T00:00:00Z' },
  ];
  await addSong(device, 'a');
  assert.deepEqual(songKeys(drive), ['a']);
  assert.deepEqual(drive.trashed, []);
});

test('a list that never stops changing gives an error, not a lost change', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive(emptyFolder);
  const file = drive.files.get('sisic-songs.json');
  let other = 0;
  drive.fail = ({ options }) => {
    if (options.method === 'PATCH') { other += 1; file.version += 1; file.revisions.push({ id: `other-${other}`, text: JSON.stringify({ songs: [{ songKey: `other-${other}` }] }) }); }
    return null;
  };
  await assert.rejects(drive.device().mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => [...songs, { songKey: 'mine' }]), /Another device/);
});

test('asking twice for a song makes one job: a double click, and two devices at once', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const twice = fakeDrive(emptyFolder), device = twice.device();
  const [first, second] = await Promise.all([device.requestSongDownload(song, 'folder'), device.requestSongDownload(song, 'folder')]);
  assert.equal(first.job.jobId, second.job.jobId);
  assert.equal(twice.body('sisic-queue.json').jobs.length, 1);
  const elsewhere = await fakeDrive(emptyFolder).device().requestSongDownload(song, 'folder');
  assert.equal(elsewhere.job.jobId, first.job.jobId, 'two devices that cannot see each other give the job one name');

  const apart = fakeDrive(emptyFolder);
  apart.together(2);
  const results = await Promise.all([apart.device(), apart.device()].map(service => service.requestSongDownload(song, 'folder')));
  const { jobs } = apart.body('sisic-queue.json');
  assert.equal(jobs.length, 1);
  assert.deepEqual(results.map(result => result.job.jobId), [jobs[0].jobId, jobs[0].jobId], 'both were told of the job there is');
  // Either device can cancel it, and a request after that is a new job.
  await apart.device().updateQueueIndexJob('folder', results[1].job, { status: 'cancelled' });
  assert.equal(apart.body('sisic-queue.json').jobs[0].status, 'cancelled');
  const anew = await apart.device().requestSongDownload(song, 'folder');
  assert.notEqual(anew.job.jobId, jobs[0].jobId);
  assert.match(anew.job.jobId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'a name the Mac worker takes');
  await apart.device().requestSongDownload({ ...song, track: 'Other', songKey: 'artist::other' }, 'folder');
  assert.equal(apart.body('sisic-queue.json').jobs.length, 3);
});

test('a deletion that stops at any step is finished by the next start, and the song is never downloaded again', async t => {
  t.mock.method(console, 'warn', () => {});
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'audio' };
  const other = { artist: 'Artist', track: 'Other', songKey: 'artist::other', driveFileId: 'other-audio' };
  for (const reason of ['one song', 'duplicates']) {
    for (const stopAt of ['audio', 'sisic-songs.json', 'sisic-duplicates.json', 'sisic-deleted.json']) {
      const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song, other] }, 'sisic-duplicates.json': { duplicates: reason === 'duplicates' ? [song] : [] } });
      let writes = 0;
      drive.fail = ({ name, options }) => (options.method === 'PATCH' && name === stopAt && (name !== 'sisic-deleted.json' || ++writes > 1) ? 500 : null);
      const device = drive.device();
      const run = reason === 'duplicates' ? device.removeDuplicateSongs('folder', [song]) : device.deleteReadySong('folder', song);
      await run.catch(() => {});
      drive.fail = () => null;
      const blocked = await drive.device().requestSongDownload(song, 'folder', '', { auto: true });
      assert.equal(blocked.blocked, true, `${reason}, stopped at ${stopAt}`);
      const next = drive.device();
      const shown = await next.loadDriveIndexes('folder', { perUser: true });
      assert.deepEqual(shown.songs.map(item => item.songKey), ['artist::other']);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.deepEqual(drive.body('sisic-songs.json').songs.map(item => item.songKey), ['artist::other']);
      assert.deepEqual(drive.body('sisic-deleted.json').deleted.map(({ songKey, pending }) => [songKey, pending]), [['artist::track', undefined]]);
      if (reason === 'duplicates') assert.deepEqual(drive.body('sisic-duplicates.json').duplicates, []);
      assert.ok(drive.trashed.includes('audio'));
      assert.ok(!drive.trashed.includes('other-audio'));
      const count = drive.trashed.length;
      await drive.device().loadDriveIndexes('folder', { perUser: true });
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(drive.trashed.length, count, 'a file taken back out of the Drive trash later stays');
    }
  }
});

test('a file Drive refuses to trash keeps its song and leaves no Deleted entry', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'audio' };
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song] } });
  drive.fail = ({ name }) => (name === 'audio' ? 403 : null);
  await assert.rejects(drive.device().deleteReadySong('folder', song), /403/);
  assert.equal(drive.body('sisic-songs.json').songs.length, 1);
  assert.deepEqual(drive.body('sisic-deleted.json').deleted, []);
});

test('a failed replacement asked for again from Downloads keeps the file it replaces and forgets that file\'s length', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const failed = { jobId: 'job', ...song, status: 'failed', durationSeconds: 245, replacementForFileId: 'old-audio', updatedAt: '2026-01-01T00:00:00Z' };
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs: [failed] } });
  await drive.device().requestSongDownload(song, 'folder', '', { durationSeconds: 245 }); // as App.jsx asks
  const waiting = drive.body('sisic-queue.json').jobs.filter(job => job.status === 'queued');
  assert.deepEqual(waiting.map(job => [job.durationSeconds, job.durationSource, job.replacementForFileId]), [[null, '', 'old-audio']]);
});

test('both devices that asked for one song find its one job when they look again', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const drive = fakeDrive(emptyFolder), devices = [drive.device(), drive.device()];
  drive.together(2);
  await Promise.all(devices.map(service => service.requestSongDownload(song, 'folder')));
  const [{ jobId }] = drive.body('sisic-queue.json').jobs;
  for (const service of devices) assert.equal((await service.requestSongDownload(song, 'folder')).job.jobId, jobId);
  assert.equal(drive.body('sisic-queue.json').jobs.length, 1);
});

test('of two jobs made for one song at once, the one left out stays out when another device changes the list', async () => {
  const other = { jobId: 'other', songKey: 'artist::other', artist: 'Artist', track: 'Other', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z' };
  for (const first of ['one', 'two']) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs: [other] } }), devices = [drive.device(), drive.device()];
    drive.together(2);
    // Named apart: the two did not see the same earlier jobs of this song.
    await Promise.all(['one', 'two'].map((jobId, at) => devices[at].createJobFile({
      jobId, songKey: 'artist::track', artist: 'Artist', track: 'Track', status: 'queued', createdAt: `2026-01-02T00:00:00.00${jobId === first ? 1 : 2}Z`,
    }, 'folder')));
    await drive.device().updateQueueIndexJob('folder', other, { status: 'cancelled' });
    assert.deepEqual(drive.body('sisic-queue.json').jobs.map(job => job.jobId).sort(), [first, 'other'].sort());
  }
});

test('an import whose confirmation is lost keeps its source, and the same file again makes no second job', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', fileIdentity: 'a'.repeat(64) }, file = { name: 'song.mp3', size: 9 };
  for (const lost of ['the confirmation', 'the write', 'the connection']) {
    const drive = fakeDrive(emptyFolder), device = drive.device();
    const sources = [];
    device.uploadImportSource = async () => { sources.push(`source-${sources.length}`); return { id: sources.at(-1) }; };
    let written = false, down = true;
    drive.fail = ({ name, options }) => {
      if (name !== 'sisic-queue.json' || !down) return null;
      if (options.method === 'PATCH') { if (lost === 'the write') return 500; written = true; return null; }
      if (written) { down = lost === 'the connection'; return 500; } // the look at what was just written
      return null;
    };
    const first = await device.createImportedAudioJob(song, file, 'folder').catch(() => null);
    drive.fail = () => null;
    const again = await device.createImportedAudioJob(song, file, 'folder');
    const { jobs } = drive.body('sisic-queue.json');
    assert.equal(jobs.length, 1, lost);
    assert.deepEqual([again.jobId, again.sourceFileId], [jobs[0].jobId, jobs[0].sourceFileId]);
    assert.ok(!drive.trashed.includes(jobs[0].sourceFileId), `${lost}: the source of the job is there`);
    if (lost === 'the confirmation') assert.deepEqual([first?.jobId, sources.length, drive.trashed], [jobs[0].jobId, 1, []]);
    else assert.deepEqual([first, sources.length, drive.trashed], lost === 'the write' ? [null, 2, []] : [null, 1, []]);
  }
});

test('an import that fails never takes the source another try is about to use; only old ones no job names are thrown away', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', fileIdentity: 'c'.repeat(64) }, file = { name: 'song.mp3', size: 9 };
  const hours = count => new Date(Date.now() - count * 3600000).toISOString();
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs: [{ jobId: 'waits', songKey: 'x::x', artist: 'x', track: 'x', status: 'failed', sourceFileId: 'named' }] } });
  const own = { sisicImportSource: 'true', sisicImportJobId: `import-${song.fileIdentity}` };
  const sources = [{ id: 'shared', size: 9, createdTime: hours(1), appProperties: own }, ...['named', 'forgotten'].map(id => ({ id, size: 5, createdTime: hours(30), appProperties: { sisicImportSource: 'true', sisicImportJobId: id } })), { id: 'recent', size: 5, createdTime: hours(20), appProperties: { sisicImportSource: 'true', sisicImportJobId: 'recent' } }];
  const device = () => {
    const service = drive.device(), list = service.driveList;
    return Object.assign(service, { uploads: 0, driveList: async query => (query.includes("key='sisicImportSource'") ? sources.filter(item => !drive.trashed.includes(item.id)) : list(query)), async uploadImportSource() { this.uploads += 1; return { id: 'fresh' }; } });
  };
  const a = device(), b = device();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  drive.fail = async ({ name, options, service }) => {
    if (name !== 'sisic-queue.json' || options.method !== 'PATCH') return null;
    if (service === b) return 500;
    await held;
    return null;
  };
  const first = a.createImportedAudioJob(song, file, 'folder');
  await assert.rejects(b.createImportedAudioJob(song, file, 'folder'), /500/);
  release();
  assert.equal((await first).sourceFileId, 'shared');
  assert.deepEqual([...new Set(drive.trashed)], ['forgotten']);
  assert.equal(drive.body('sisic-queue.json').jobs.find(job => job.sourceFileId === 'shared').status, 'queued');
  // A source old enough for someone to be throwing it away is not used again.
  sources[0].createdTime = hours(13);
  drive.fail = () => null;
  drive.files.get('sisic-queue.json').revisions.push({ id: 'emptied', text: JSON.stringify({ storageMode: 'canonical', jobs: [] }) });
  drive.files.get('sisic-queue.json').version += 1;
  const later = device();
  assert.equal((await later.createImportedAudioJob(song, file, 'folder')).sourceFileId, 'fresh');
  assert.equal(later.uploads, 1);
});

test('finishing a deletion leaves a newer file of the same song in the library', async t => {
  t.mock.method(console, 'warn', () => {});
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'audio' };
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song] } });
  drive.fail = ({ name, options }) => (options.method === 'PATCH' && name === 'audio' ? 500 : null); // stops after noting it
  await drive.device().deleteReadySong('folder', song).catch(() => {});
  drive.fail = () => null;
  await drive.device().mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], () => [{ ...song, driveFileId: 'newer' }]);
  const shown = await drive.device().loadDriveIndexes('folder', { perUser: true });
  assert.deepEqual(shown.songs.map(item => item.driveFileId), ['newer']);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(drive.body('sisic-songs.json').songs.map(item => item.driveFileId), ['newer']);
  assert.deepEqual(drive.body('sisic-deleted.json').deleted, []);
  assert.ok(!drive.trashed.includes('newer'));
});

test('two editors opened on the same song each keep what the other changed', async () => {
  const song = { artist: 'Artist', track: 'Old name', songKey: 'artist::track', driveFileId: 'audio', lyrics: '' };
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song] } });
  const editor = () => Object.assign(drive.device(), { getAudioFileMetadata: async () => ({ id: 'audio', name: 'Artist - Old name.mp3', mimeType: 'audio/mpeg', appProperties: {} }) });
  await editor().updateSongMetadata('folder', song, { track: 'New name' });
  await editor().updateSongMetadata('folder', song, { lyrics: 'La la' }); // this device still has the old name
  const [row] = drive.body('sisic-songs.json').songs;
  assert.deepEqual([row.track, row.lyrics], ['New name', 'La la']);
  assert.match(drive.renamed.at(-1)[1], /New name/);
});

test('an import whose confirmation is lost keeps its source also when the Mac worker is done with the job by then', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', fileIdentity: 'b'.repeat(64) }, file = { name: 'song.mp3', size: 9 };
  for (const status of ['done', 'failed', 'needs-review']) {
    const drive = fakeDrive(emptyFolder), queue = drive.files.get('sisic-queue.json');
    const device = () => Object.assign(drive.device(), {
      uploads: 0,
      async uploadImportSource() { this.uploads += 1; return { id: 'source' }; },
      getAudioFileMetadata: async id => (id === 'finished-audio' ? { id } : null),
    });
    let written = false;
    drive.fail = ({ name, options }) => {
      if (name !== 'sisic-queue.json') return null;
      if (options.method === 'PATCH') { written = true; return null; }
      if (!written) return null;
      drive.fail = () => null; // the look at what was just written is lost, and the worker has been there
      const body = drive.body('sisic-queue.json');
      queue.version += 1;
      queue.revisions.push({ id: 'worker', text: JSON.stringify({ ...body, revision: body.revision + 1, jobs: body.jobs.map(job => ({ ...job, status, uploadedFileId: status === 'done' ? 'finished-audio' : '' })) }) });
      return 500;
    };
    const first = await device().createImportedAudioJob(song, file, 'folder');
    assert.equal(first.status, status);
    assert.deepEqual(drive.trashed, [], status);
    const later = device();
    later.driveList = (list => async query => (query.includes("key='sisicImportSource'") ? [{ id: 'source', size: 9, createdTime: '2026-01-01T00:00:00Z', appProperties: { sisicImportJobId: `import-${song.fileIdentity}` } }] : list(query)))(drive.device().driveList);
    const again = await later.createImportedAudioJob(song, file, 'folder');
    assert.deepEqual([again.status, again.jobId, again.sourceFileId, later.uploads], [status === 'done' ? 'done' : 'queued', first.jobId, 'source', 0]);
    assert.equal(drive.body('sisic-queue.json').jobs.length, 1);
    // A second try that never reaches Drive must not take the source of the job that is there.
    if (status === 'done') continue;
    const jobs = drive.body('sisic-queue.json').jobs.map(job => ({ ...job, status, createdAt: '2026-01-01T00:00:00.000Z' }));
    queue.version += 1; queue.revisions.push({ id: 'failed again', text: JSON.stringify({ storageMode: 'canonical', jobs }) });
    drive.fail = ({ name, options }) => (name === 'sisic-queue.json' && options.method === 'PATCH' ? 500 : null);
    const refused = Object.assign(device(), { driveList: later.driveList });
    await assert.rejects(refused.createImportedAudioJob(song, file, 'folder'), /500/);
    assert.deepEqual(drive.trashed, []);
  }
});

test('finishing an old deletion leaves the newer deletion of the same song waiting, and both files go in the end', async t => {
  t.mock.method(console, 'warn', () => {});
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'file-a' };
  for (const order of ['A finishes on another device', 'only the next start finishes both']) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song] } });
    const stopped = name => ({ name: at, options }) => (options.method === 'PATCH' && at === name ? 500 : null);
    drive.fail = stopped('file-a');
    await drive.device().deleteReadySong('folder', song).catch(() => {});
    const [oldEntry] = drive.body('sisic-deleted.json').deleted;
    drive.fail = () => null;
    await drive.device().mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], () => [{ ...song, driveFileId: 'file-b' }]);
    drive.fail = stopped('file-b');
    await drive.device().deleteReadySong('folder', { ...song, driveFileId: 'file-b' }).catch(() => {});
    const waiting = () => drive.body('sisic-deleted.json').deleted.filter(entry => entry.pending).map(entry => entry.previousDriveFileId).sort();
    assert.deepEqual(waiting(), ['file-a', 'file-b']);
    if (order.startsWith('A')) {
      await drive.device().finishDeletions('folder', [oldEntry]);
      assert.deepEqual([waiting(), drive.body('sisic-songs.json').songs.map(item => item.driveFileId)], [['file-b'], ['file-b']]);
    }
    drive.fail = () => null;
    const shown = await drive.device().loadDriveIndexes('folder', { perUser: true });
    assert.deepEqual([shown.songs, shown.deleted.length], [[], 1]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual([...new Set(drive.trashed)].sort(), ['file-a', 'file-b']);
    assert.deepEqual(drive.body('sisic-songs.json').songs, []);
    assert.deepEqual(drive.body('sisic-deleted.json').deleted.map(({ songKey, pending }) => [songKey, pending]), [['artist::track', undefined]]);
  }
});

test('a waiting replacement nobody touches loses the length of the file it replaces, unless the worker has it already', async () => {
  const job = { jobId: 'old', songKey: 'a::a', artist: 'a', track: 'a', status: 'queued', durationSeconds: 245, duration: 245, replacementForFileId: 'audio', updatedAt: '2026-01-01T00:00:00Z' };
  const jobs = [job,
    { ...job, jobId: 'catalogue', songKey: 'b::b', durationSource: 'catalogue' },
    { ...job, jobId: 'video', songKey: 'c::c', selectedSourceUrl: 'https://www.youtube.com/watch?v=x' },
    { ...job, jobId: 'plain', songKey: 'd::d', replacementForFileId: '' }];
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs } });
  const lengths = () => Object.fromEntries(drive.body('sisic-queue.json').jobs.map(item => [item.jobId, getKnownDurationSeconds(item)]));
  const start = async () => { await drive.device().loadDriveIndexes('folder', { perUser: true }); await new Promise(resolve => setTimeout(resolve, 20)); };
  await start();
  assert.deepEqual(lengths(), { old: null, catalogue: 245, video: 245, plain: 245 });
  const { version } = drive.files.get('sisic-queue.json');
  await start();
  assert.equal(drive.files.get('sisic-queue.json').version, version, 'nothing to correct, nothing written');

  const taken = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs: [job] } });
  const queue = taken.files.get('sisic-queue.json');
  taken.fail = ({ name, options }) => {
    if (name === 'sisic-queue.json' && options.method === 'PATCH' && queue.revisions.length === 1) {
      queue.version += 1;
      queue.revisions.push({ id: 'worker', text: JSON.stringify({ storageMode: 'canonical', jobs: [{ ...job, status: 'downloading', updatedAt: '2026-01-02T00:00:00Z' }] }) });
    }
    return null;
  };
  await taken.device().forgetReplacedLengths('folder');
  assert.equal(taken.body('sisic-queue.json').jobs[0].status, 'downloading');
});

test('two devices that change different fields of a song at one moment leave one name on the row, the file and the lists', async () => {
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', driveFileId: 'audio', filename: 'Artist - Track.mp3' };
  const job = { jobId: 'job', songKey: song.songKey, artist: 'Artist', track: 'Track', expectedFilename: 'Artist - Track.mp3', status: 'done', updatedAt: '2026-01-01T00:00:00Z' };
  for (const slow of ['neither', 'first', 'second']) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [song] }, 'sisic-duplicates.json': { duplicates: [song] }, 'sisic-queue.json': { storageMode: 'canonical', jobs: [job] } });
    let onDrive = {};
    const editor = wait => Object.assign(drive.device(), {
      getAudioFileMetadata: async () => ({ id: 'audio', name: 'x.mp3', mimeType: 'audio/mpeg', appProperties: {} }),
      async updateAudioFileMetadata(id, change) { if (wait) { await new Promise(resolve => setTimeout(resolve, 15)); wait = 0; } onDrive = change; },
    });
    drive.together(2);
    await Promise.all([
      editor(slow === 'first').updateSongMetadata('folder', { ...song, driveImportJobId: 'job' }, { artist: 'New artist' }),
      editor(slow === 'second').updateSongMetadata('folder', { ...song, driveImportJobId: 'job' }, { track: 'New track' }),
    ]);
    const [row] = drive.body('sisic-songs.json').songs;
    assert.deepEqual([row.artist, row.track], ['New artist', 'New track'], slow);
    assert.match(row.filename, /^New artist - New track/);
    assert.deepEqual([onDrive.name, onDrive.appProperties.sisicArtist, onDrive.appProperties.sisicTrack], [row.filename, 'New artist', 'New track'], slow);
    const [queued] = drive.body('sisic-queue.json').jobs;
    assert.deepEqual([queued.artist, queued.track, queued.expectedFilename, queued.status], ['New artist', 'New track', row.filename, 'done'], slow);
  }
});

const settledDrive = async () => { for (let i = 0; i < 400; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test('a change that was confirmed and then written over by a tab that closed is there again when the list is next read', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  t.mock.method(console, 'warn', () => {});
  for (const reader of ['may write', 'may only read', 'may not see the revisions']) {
    const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'old' }, { songKey: 'removed' }] } }), a = drive.device(), b = drive.device();
    let closed = false;
    drive.fail = async ({ url, options, service }) => {
      if (service !== b) return null;
      if (closed) return new Promise(() => {}); // the tab is gone, without an error anyone could act on
      if (options.method === 'PATCH') await a.mutateJsonIndex('folder', 'sisic-songs.json', 'songs', [], songs => [...songs.filter(song => song.songKey !== 'removed'), { songKey: 'a' }]);
      if (url.includes('/revisions?')) { closed = true; return new Promise(() => {}); }
      return null;
    };
    addSong(b, 'b');
    await settledDrive();
    assert.deepEqual(songKeys(drive), ['b', 'old', 'removed'], 'what A was told is saved is gone');
    const c = drive.device();
    let looks = 0;
    drive.fail = ({ url, options, service }) => {
      if (service !== c) return null;
      looks += /revisions/.test(url) ? 1 : 0;
      if (reader === 'may only read' && options.method === 'PATCH') return 403;
      return reader === 'may not see the revisions' && url.includes('/revisions') ? 403 : null;
    };
    const shown = (await c.loadDriveIndexes('folder', { perUser: true })).songs.map(song => song.songKey).sort();
    if (reader === 'may not see the revisions') { assert.deepEqual(shown, ['b', 'old', 'removed']); continue; }
    assert.deepEqual(shown, ['a', 'b', 'old'], reader);
    assert.deepEqual(songKeys(drive), reader === 'may write' ? ['a', 'b', 'old'] : ['b', 'old', 'removed']);
    if (reader !== 'may write') continue;
    const { version } = drive.files.get('sisic-songs.json');
    const d = drive.device();
    looks = 0;
    drive.fail = ({ url }) => { looks += /revisions\/[^?]+\?alt/.test(url) ? 1 : 0; return null; };
    await d.loadDriveIndexes('folder', { perUser: true });
    assert.deepEqual([looks, drive.files.get('sisic-songs.json').version], [0, version], 'put right once, and nothing more is read or written');
  }
});

// A is told that its song is saved, B writes over it and is closed before it looks.
async function closedAfterWritingOver(drive) {
  const a = drive.device(), b = drive.device();
  let closed = false;
  drive.fail = async ({ url, options, service }) => {
    if (service !== b) return null;
    if (closed) return new Promise(() => {});
    if (options.method === 'PATCH') await addSong(a, 'a');
    if (url.includes('/revisions?')) { closed = true; return new Promise(() => {}); }
    return null;
  };
  addSong(b, 'b');
  await settledDrive();
  drive.fail = () => null;
}

test('a device that had read the list before all that, and only writes now, puts the change back as well', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive({ ...emptyFolder, 'sisic-songs.json': { songs: [{ songKey: 'old' }] } }), c = drive.device();
  const list = await c.readJsonIndex('folder', 'sisic-songs.json');
  await closedAfterWritingOver(drive);
  assert.deepEqual(songKeys(drive), ['b', 'old']);
  await c.writeJsonIndex('folder', 'sisic-songs.json', { ...list, songs: [...list.songs, { songKey: 'c' }] }, list);
  assert.deepEqual(songKeys(drive), ['a', 'b', 'c', 'old']);
});

test('while Drive does not list the newest write yet nothing counts as checked, and the next look finds the change', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const drive = fakeDrive(emptyFolder);
  await closedAfterWritingOver(drive);
  const c = drive.device(), real = c.authorizedFetch;
  let late = true;
  c.authorizedFetch = async (url, options) => {
    const answer = await real(url, options);
    return late && url.includes('/revisions?') ? Response.json({ revisions: (await answer.json()).revisions.slice(0, -1) }) : answer;
  };
  const shown = async () => (await c.readJsonIndex('folder', 'sisic-songs.json')).songs.map(song => song.songKey).sort();
  assert.deepEqual(await shown(), ['b']);
  late = false;
  assert.deepEqual([await shown(), songKeys(drive)], [['a', 'b'], ['a', 'b']]);
});

test('the tab that wrote over another\'s change finds it itself when it is opened again', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const kept = new Map(), cache = { put: async (url, response) => { kept.set(url, response); }, match: async url => kept.get(url)?.clone() };
  const before = globalThis.caches;
  globalThis.caches = { open: async () => cache, delete: async () => true };
  try {
    const drive = fakeDrive(emptyFolder), a = drive.device(), b = drive.device();
    let closed = false;
    drive.fail = async ({ url, options, service }) => {
      if (service !== b) return null;
      if (options.method === 'PATCH') await addSong(a, 'a');
      if (url.includes('/revisions?')) closed = true;
      return closed ? new Promise(() => {}) : null;
    };
    addSong(b, 'b');
    await settledDrive();
    await pause(100); // a copy kept too early would be packed by now
    drive.fail = () => null;
    assert.deepEqual((await drive.device().readSongIndex('folder')).songs.map(song => song.songKey).sort(), ['a', 'b']);
  } finally { globalThis.caches = before; }
});

const queueOf = (jobs, more = {}) => ({ ...emptyFolder, 'sisic-queue.json': { storageMode: 'canonical', jobs, ...more } });
/** The Mac worker writes the whole list back with this job changed. */
const macWrites = (drive, jobId, change) => {
  const file = drive.files.get('sisic-queue.json'), body = drive.body('sisic-queue.json');
  file.version += 1;
  file.revisions.push({ id: `mac-${file.revisions.length}`, text: JSON.stringify({ storageMode: body.storageMode, revision: (body.revision || 0) + 1, updatedBy: 'mac-worker', jobs: body.jobs.map(job => (job.jobId === jobId ? { ...job, ...change } : job)) }) });
};

test('a card that still says queued does not stop or restart a download the Mac has taken up', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const other = { id: 'bbbbbbbbbbb', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' };
  const actions = {
    cancel: (device, card) => device.trashDownloadRequest('folder', card),
    'another source': (device, card) => device.selectDownloadCandidate('folder', card, other),
    'search again': (device, card) => device.retryDownloadSearch('folder', card),
  };
  for (const [name, act] of Object.entries(actions)) {
    for (const [taken, when] of [['downloading', 'before'], ['done', 'before'], ['downloading', 'while it is written'], ['done', 'while it is written']]) {
      const job = { jobId: 'job', ...song, status: name === 'cancel' ? 'queued' : 'needs-review', updatedAt: '2026-01-01T00:00:00Z' };
      const drive = fakeDrive({ ...queueOf([job]), 'sisic-source-feedback.json': { decisions: [] } }), device = drive.device();
      const claim = () => macWrites(drive, 'job', { status: taken, ...(taken === 'done' ? { uploadedFileId: 'audio' } : {}), updatedAt: '2026-01-02T00:00:00Z' });
      let done = false;
      if (when === 'before') claim();
      else drive.fail = ({ options, name: file }) => { if (options.method === 'PATCH' && file === 'sisic-queue.json' && !done) { done = true; claim(); } return null; };
      await assert.rejects(act(device, { ...song, downloadJob: job }), /already (working on|downloaded)/, `${name}, ${taken} ${when}`);
      const [row] = drive.body('sisic-queue.json').jobs;
      assert.deepEqual([row.status, row.sourceUrl || ''], [taken, ''], `${name}, ${taken} ${when}`);
      assert.deepEqual(drive.body('sisic-source-feedback.json').decisions, []);
    }
  }
  // What has not begun can still be stopped.
  const drive = fakeDrive(queueOf([{ jobId: 'job', ...song, status: 'queued', updatedAt: '2026-01-01T00:00:00Z' }]));
  assert.equal((await drive.device().trashDownloadRequest('folder', { ...song, downloadJob: { jobId: 'job', status: 'queued' } })).trashed, true);
  assert.equal(drive.body('sisic-queue.json').jobs[0].status, 'cancelled');
});

test('an import that was slow to upload takes the job the same file has by then, also when it is done', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track', fileIdentity: 'd'.repeat(64) }, file = { name: 'song.mp3', size: 9 };
  const jobId = `import-${song.fileIdentity}`;
  for (const start of [[], [{ jobId, ...song, status: 'failed', uploadedFileId: '', sourceFileId: 'older', updatedAt: '2026-01-01T00:00:00Z' }]]) {
    for (const [status, when] of [['done', 'before the write'], ['downloading', 'before the write'], ['queued', 'before the write'], ['done', 'during the write']]) {
      const drive = fakeDrive(queueOf(start)), a = drive.device(), b = drive.device();
      a.uploadImportSource = async () => ({ id: 'source-a' });
      const byA = async () => {
        await a.createImportedAudioJob(song, file, 'folder');
        if (status !== 'queued') macWrites(drive, jobId, { status, uploadedFileId: status === 'done' ? 'audio' : '', updatedAt: '2026-01-02T00:00:00Z' });
      };
      b.uploadImportSource = async () => { if (when.startsWith('before')) await byA(); return { id: 'source-b' }; };
      let begun = false;
      if (when.startsWith('during')) drive.fail = async ({ service, options, name }) => { if (service === b && options.method === 'PATCH' && name === 'sisic-queue.json' && !begun) { begun = true; await byA(); } return null; };
      const got = await b.createImportedAudioJob(song, file, 'folder');
      const { jobs } = drive.body('sisic-queue.json');
      assert.deepEqual(jobs.map(job => [job.status, job.sourceFileId, job.uploadedFileId]), [[status, 'source-a', status === 'done' ? 'audio' : '']], `${status} ${when}`);
      assert.deepEqual([got.status, got.sourceFileId], [status, 'source-a']);
    }
  }
});

test('a folder with one file per request gets the one list first, so two devices make one job and cancelling it stops it', async t => {
  t.mock.method(globalThis, 'setTimeout', run => { queueMicrotask(run); });
  const song = { artist: 'Artist', track: 'Track', songKey: 'artist::track' };
  const waiting = { jobId: 'waits', songKey: 'x::x', artist: 'x', track: 'x', status: 'queued', updatedAt: '2026-01-01T00:00:00Z' };
  const stopped = { ...waiting, jobId: 'stopped', songKey: 'y::y' };
  const drive = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { jobs: [{ ...stopped, status: 'cancelled', updatedAt: '2026-01-02T00:00:00Z' }] }, 'sisic-job-waits.json': waiting, 'sisic-job-stopped.json': stopped });
  const device = () => {
    const service = drive.device(), list = service.driveList;
    return Object.assign(service, {
      driveList: async query => (query.includes("name contains 'sisic-job-'") ? [...drive.files.values()].filter(file => file.name.startsWith('sisic-job-') && (!query.includes('sisicSongKey') || query.includes(JSON.parse(file.revisions[0].text).songKey))) : list(query)),
      driveGet: async url => service.authorizedFetch(url),
    });
  };
  drive.together(2);
  const [one, two] = await Promise.all([device(), device()].map(service => service.requestSongDownload(song, 'folder')));
  assert.deepEqual([one.job.jobId, one.job.jobFileId], [two.job.jobId, two.job.jobFileId]);
  const jobs = () => Object.fromEntries(drive.body('sisic-queue.json').jobs.map(job => [job.jobId, job.status]));
  assert.equal(drive.body('sisic-queue.json').storageMode, 'canonical');
  assert.deepEqual(jobs(), { waits: 'queued', stopped: 'cancelled', [one.job.jobId]: 'queued' });
  assert.equal([...drive.files.values()].filter(file => file.name.startsWith('sisic-job-')).length, 2, 'no second file, and the old ones are left');
  await device().trashDownloadRequest('folder', { ...song, downloadJob: one.job });
  assert.deepEqual(jobs(), { waits: 'queued', stopped: 'cancelled', [one.job.jobId]: 'cancelled' });

  // A request file that cannot be read now must not be left behind for good.
  const broken = fakeDrive({ ...emptyFolder, 'sisic-queue.json': { jobs: [] }, 'sisic-job-waits.json': waiting }), service = broken.device(), list = service.driveList;
  service.driveList = async query => (query.includes("name contains 'sisic-job-'") && !query.includes('sisicSongKey') ? [broken.files.get('sisic-job-waits.json')] : list(query));
  service.driveGet = async () => { throw new Error('Drive API 500'); };
  await assert.rejects(service.requestSongDownload(song, 'folder'), /500/);
  assert.deepEqual(broken.body('sisic-queue.json'), { jobs: [] });
});
