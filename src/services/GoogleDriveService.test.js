import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeDriveQuery, GoogleDriveService, isAudioFileMetadata, normalizeStorageQuota, uniqueSongsByKey, SCOPES, SOURCE_FEEDBACK_FILENAME } from './GoogleDriveService.js';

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
      return Response.json({ id: 'index' });
    }
    if (url.includes('alt=media')) {
      const body = remote;
      // Another device (the Mac worker) writes right after our read.
      if (++reads === 1) { version++; remote = { songs: [{ songKey: 'a' }, { songKey: 'remote' }] }; }
      return Response.json(body);
    }
    return Response.json({ id: 'index', version: String(version) });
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
        if (options.method === 'PATCH') { remote = JSON.parse(options.body); version += 1; return Response.json({ id: 'index', version: String(version) }); }
        if (url.includes('alt=media')) { reads += 1; return Response.json(remote); }
        return Response.json({ id: 'index', version: String(version) });
      };
      return service;
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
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
  const picked = await service.requestSongDownload(song, 'folder-id', '', { replaceExisting: true, durationSeconds: 200 });

  assert.equal(official.job.durationSeconds, 288);
  assert.equal(unknown.job.durationSeconds, null);
  assert.equal(picked.job.durationSeconds, 200);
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
    if (options.method === 'PATCH') { remote = JSON.parse(options.body); return Response.json({ id: 'index' }); }
    return Response.json(url.includes('alt=media') ? remote : { id: 'index', version: String(version) });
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
    if (options.method === 'PATCH') { remote = JSON.parse(options.body); version += 1; return Response.json({ id: 'index' }); }
    return Response.json(url.includes('alt=media') ? remote : { id: 'index', version: String(version) });
  };
  service.assertJobRequester = async () => {
    // The Mac finishes job b, and the app's own poll reads that, between our read and our write.
    version += 1; remote = { ...remote, jobs: [remote.jobs[0], job('b', 'done', '2026-01-02')] };
    await service.readQueueIndex('folder');
  };
  await service.updateQueueIndexJob('folder', { jobId: 'a' }, { status: 'cancelled' });
  assert.deepEqual(Object.fromEntries(remote.jobs.map(item => [item.jobId, item.status])), { a: 'cancelled', b: 'done' });
});
