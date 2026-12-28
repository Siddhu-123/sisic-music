import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleDriveService } from './GoogleDriveService.js';
import {
  awaitsLongDownloadConfirmation,
  canActOnJob,
  filterWorkerTasks,
  jobNeedsRequesterDecision,
} from './jobOwnership.js';

const requester = { permissionId: 'person-1', displayName: 'First Person' };
const song = { songKey: 'artist::track', artist: 'Artist', track: 'Track' };

function makeService({ aboutFails = false, jobs = [] } = {}) {
  const service = new GoogleDriveService();
  service._persistToken('test-token', Date.now() + 3600000);
  let queue = { storageMode: 'canonical', jobs };
  let aboutCalls = 0;
  let writes = 0;
  service.driveGet = async url => {
    assert.equal(url, 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,displayName)');
    aboutCalls++;
    if (aboutFails) throw new Error('About unavailable');
    return { json: async () => ({ user: { ...requester, extraField: 'discard this' } }) };
  };
  service.readQueueIndex = async () => queue;
  service.writeJsonIndex = async (_folder, _filename, body) => { queue = body; writes++; };
  service.readDeletedIndex = async () => ({ deleted: [] });
  service.findDownloadJob = async () => queue.jobs[0] || null;
  service.uploadImportSource = async () => ({ id: 'imported-audio' });
  return { service, queue: () => queue, aboutCalls: () => aboutCalls, writes: () => writes };
}

test('only the requester can act; null and missing requesters remain shared', () => {
  const job = { requester };
  assert.equal(canActOnJob(job, 'person-1'), true);
  assert.equal(canActOnJob(job, 'person-2'), false);
  assert.equal(canActOnJob(job, null), false);
  assert.equal(canActOnJob({ requester: { displayName: requester.displayName } }, 'person-1'), false);
  assert.equal(canActOnJob({ requester: { ...requester, displayName: 'Renamed' } }, 'person-1'), true);
  for (const legacy of [{}, { requester: null }]) {
    assert.equal(canActOnJob(legacy, 'person-2'), true);
    assert.equal(canActOnJob(legacy, null), true);
  }
});

test('review and unapproved long downloads need a requester decision', () => {
  assert.equal(jobNeedsRequesterDecision({ status: 'needs-review' }), true);
  assert.equal(awaitsLongDownloadConfirmation({ status: 'blocked', durationLimitExceeded: true }), true);
  assert.equal(awaitsLongDownloadConfirmation({ status: 'failed', durationSeconds: 481 }), true);
  assert.equal(awaitsLongDownloadConfirmation({ status: 'queued', sourceDuration: '9:12' }), true);
  assert.equal(awaitsLongDownloadConfirmation({ status: 'queued', durationSeconds: 480 }), false);
  assert.equal(awaitsLongDownloadConfirmation({ status: 'queued', durationSeconds: 481, allowLongDownload: true }), false);
  for (const status of ['done', 'downloading', 'cancelled']) {
    assert.equal(awaitsLongDownloadConfirmation({ status, durationLimitExceeded: true }), false);
  }
});

test('Mine defaults to own and legacy jobs; Everyone includes every requester', () => {
  const tasks = [
    { workerJob: { jobId: 'own', requester } },
    { workerJob: { jobId: 'other', requester: { permissionId: 'person-2', displayName: 'Second' } } },
    { workerJob: { jobId: 'legacy' } },
    { workerJob: { jobId: 'null', requester: null } },
  ];
  assert.deepEqual(filterWorkerTasks(tasks, 'person-1'), [tasks[0], tasks[2], tasks[3]]);
  assert.deepEqual(filterWorkerTasks(tasks, 'person-2', 'mine'), [tasks[1], tasks[2], tasks[3]]);
  assert.deepEqual(filterWorkerTasks(tasks, null), [tasks[2], tasks[3]]);
  assert.deepEqual(filterWorkerTasks(tasks, null, 'everyone'), tasks);
  assert.deepEqual(filterWorkerTasks([], 'person-1'), []);
  assert.equal(tasks.length, 4);
});

for (const aboutFails of [false, true]) {
  for (const source of ['browser', 'playlist-readiness', 'browser-import']) {
    test(`${source} jobs record ${aboutFails ? 'null on about failure' : 'only permissionId and displayName'}`, async () => {
      const harness = makeService({ aboutFails });
      const { service } = harness;
      const created = source === 'browser-import'
        ? await service.createImportedAudioJob(song, { name: 'song.mp3' }, 'folder')
        : (await service.requestSongDownload(song, 'folder', '', { auto: source === 'playlist-readiness' })).job;
      assert.deepEqual(created.requester, aboutFails ? null : requester);
      assert.equal(created.requestedBy, source);
      assert.deepEqual(harness.queue().jobs[0].requester, created.requester);
      assert.equal(harness.aboutCalls(), 1);
    });
  }
}

test('looked-up details fill only what the song does not say itself', async () => {
  const { service } = makeService();
  const facts = Promise.resolve({ album: 'Found', genre: 'Pop', releaseDate: '2020-01-01', coverArtUrl: 'https://img/1.jpg', durationSeconds: 200 });
  const { job } = await service.requestSongDownload({ ...song, album: 'Own', coverArtUrl: 'data:image/svg+xml;utf8,drawn' }, 'folder', '', { facts });
  assert.deepEqual([job.album, job.genre, job.releaseDate, job.coverArtUrl, job.durationSeconds], ['Own', 'Pop', '2020-01-01', 'https://img/1.jpg', 200]);
});

test('file-based job creation also stores the requester in its uploaded JSON', async () => {
  const { service } = makeService();
  service.readQueueIndex = async () => ({ jobs: [] });
  let uploaded;
  service.authorizedFetch = async (_url, options) => {
    uploaded = JSON.parse(await options.body.get('file').text());
    return { ok: true, json: async () => ({ id: 'job-file' }) };
  };
  const created = await service.createJobFile({ ...song, jobId: 'file-job', requestedBy: 'browser' }, 'folder');
  assert.deepEqual(uploaded.requester, requester);
  assert.deepEqual(created.requester, requester);
  assert.equal(created.jobFileId, 'job-file');
});

test('about lookup is shared by concurrent callers and cached until the token changes', async () => {
  const harness = makeService();
  const { service } = harness;
  assert.deepEqual(await Promise.all([service.getCurrentDriveUser(), service.getCurrentDriveUser()]), [requester, requester]);
  await service.getCurrentDriveUser();
  assert.equal(harness.aboutCalls(), 1);
  let notifications = 0;
  const unsubscribe = service.subscribeDriveUser(() => notifications++);
  service._persistToken('another-test-token', Date.now() + 3600000);
  assert.equal(service.driveUserState.user, null);
  assert.deepEqual(await service.getCurrentDriveUser(), requester);
  assert.equal(harness.aboutCalls(), 2);
  assert.equal(notifications, 2);
  unsubscribe();
  service.requireAuthentication(new Error('Signed out'));
  assert.equal(service.driveUserState.user, null);
  assert.equal(await service.getCurrentDriveUser(), null);
  assert.equal(harness.aboutCalls(), 2);
});

test('a failed about lookup is asked again the next time, and after a token change', async () => {
  const harness = makeService({ aboutFails: true });
  assert.deepEqual(await Promise.all([harness.service.getCurrentDriveUser(), harness.service.getCurrentDriveUser()]), [null, null]);
  assert.equal(harness.aboutCalls(), 1);
  assert.equal(await harness.service.getCurrentDriveUser(), null);
  assert.equal(harness.aboutCalls(), 2);
  harness.service._persistToken('new-test-token', Date.now() + 3600000);
  await harness.service.getCurrentDriveUser();
  assert.equal(harness.aboutCalls(), 3);
});

test('sign-out during an about lookup discards the former user', async () => {
  const { service } = makeService();
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  service.driveGet = async () => response;
  const lookup = service.getCurrentDriveUser();
  await Promise.resolve();
  service.requireAuthentication(new Error('Signed out'));
  finish({ json: async () => ({ user: requester }) });
  assert.equal(await lookup, null);
  assert.equal(service.driveUserState.user, null);
});

test('an incomplete about response produces a null requester', async () => {
  const { service } = makeService();
  service.driveGet = async () => ({ json: async () => ({ user: { displayName: 'No ID' } }) });
  const created = await service.createJobFile({ ...song, jobId: 'missing-id' }, 'folder');
  assert.equal(created.requester, null);
});

for (const decisionJob of [
  { status: 'needs-review' },
  { status: 'blocked', durationLimitExceeded: true, durationSeconds: 600 },
]) {
  for (const action of ['select', 'confirm', 'cancel', 'new-request', 'reject']) {
    test(`${decisionJob.status}: ${action} denies other users using the stored requester`, async () => {
      const job = { ...song, jobId: 'owned-job', requester: { permissionId: 'person-2', displayName: 'Second' }, ...decisionJob };
      const harness = makeService({ jobs: [job] });
      const { service } = harness;
      // A stale UI snapshot without requester metadata must not bypass the check.
      const input = { ...song, downloadJob: { jobId: job.jobId, status: job.status } };
      const candidate = { videoId: 'candidate', url: 'https://youtu.be/candidate' };
      service.recordSourceFeedback = action === 'reject' ? service.recordSourceFeedback : async () => {};
      service.mutateJsonIndex = async () => { throw new Error('Unexpected feedback write'); };
      const run = {
        select: () => service.selectDownloadCandidate('folder', input, candidate),
        confirm: () => service.retryDownloadSearch('folder', input, { allowLongDownload: true }),
        cancel: () => service.trashDownloadRequest('folder', input),
        'new-request': () => service.requestSongDownload(input, 'folder', '', { allowLongDownload: true }),
        reject: () => service.recordSourceFeedback('folder', input, candidate, 'rejected'),
      }[action];
      await assert.rejects(run(), /Only the requester/);
      assert.equal(harness.writes(), 0);
      assert.deepEqual(harness.queue().jobs, [job]);
    });
  }
}

test('identity lookup failure cannot grant access to an owned job', async () => {
  const job = { ...song, jobId: 'owned-job', status: 'needs-review', requester };
  const { service, writes } = makeService({ aboutFails: true, jobs: [job] });
  await assert.rejects(service.updateQueueIndexJob('folder', job, { status: 'cancelled' }), /Only the requester/);
  assert.equal(writes(), 0);
});

for (const owner of [requester, null, undefined]) {
  test(`requester ${owner === requester ? 'matches' : String(owner)} permits review, confirmation and cancellation`, async () => {
    for (const action of ['select', 'confirm', 'cancel']) {
      const job = { ...song, jobId: 'review-job', status: 'needs-review', requester: owner, durationLimitExceeded: true };
      const { service, queue } = makeService({ jobs: [job] });
      service.recordSourceFeedback = async () => {};
      const input = { ...song, downloadJob: job };
      if (action === 'select') await service.selectDownloadCandidate('folder', input, { videoId: 'candidate' });
      if (action === 'confirm') await service.retryDownloadSearch('folder', input, { allowLongDownload: true });
      if (action === 'cancel') await service.trashDownloadRequest('folder', input);
      assert.equal(queue().jobs[0].status, action === 'cancel' ? 'cancelled' : 'queued');
      assert.deepEqual(queue().jobs[0].requester, owner);
      if (action === 'confirm') assert.equal(queue().jobs[0].allowLongDownload, true);
    }
  });
}
