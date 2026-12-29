import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDriveIndexes, sameIndex } from './driveIndexMerge.js';

test('concurrent additions are preserved', () => {
  assert.deepEqual(mergeDriveIndexes({ songs: [{ songKey: 'a' }] }, { songs: [{ songKey: 'b' }] }).songs,
    [{ songKey: 'a' }, { songKey: 'b' }]);
});

test('newer deletion wins over an older edit', () => {
  const edit = { id: 'a', updatedAt: '2026-01-01' };
  const tombstone = { id: 'a', deleted: true, updatedAt: '2026-01-02' };
  assert.deepEqual(mergeDriveIndexes({ songs: [tombstone] }, { songs: [edit] }).songs, [tombstone]);
});

test('newest entry wins', () => {
  const older = { id: 'a', updatedAt: '2026-01-01', title: 'old' };
  const newer = { id: 'a', updatedAt: '2026-01-02', title: 'new' };
  assert.deepEqual(mergeDriveIndexes({ songs: [older] }, { songs: [newer] }).songs, [newer]);
});

test('events are deduplicated by id', () => {
  assert.deepEqual(mergeDriveIndexes({ events: [{ id: 'e' }] }, { events: [{ id: 'e' }, { id: 'f' }] }).events,
    [{ id: 'e' }, { id: 'f' }]);
});

test('intentional removal retains unrelated concurrent additions', () => {
  const base = { songs: [{ songKey: 'a' }] };
  assert.deepEqual(mergeDriveIndexes({ songs: [{ songKey: 'a' }, { songKey: 'b' }] }, { songs: [] }, base).songs,
    [{ songKey: 'b' }]);
});

test('each list tells its entries apart by what they are', () => {
  const decision = (candidateId, decisionValue) => ({ songKey: 's', candidateId, decision: decisionValue });
  assert.equal(mergeDriveIndexes({ decisions: [decision('one', 'rejected')] }, { decisions: [decision('two', 'accepted')] }).decisions.length, 2);
  const list = playlistKey => ({ playlistKey, songKeys: [] });
  assert.deepEqual(mergeDriveIndexes({ playlists: [list('a'), list('b')] }, { playlists: [] }, { playlists: [list('a')] }).playlists, [list('b')]);
  assert.deepEqual(mergeDriveIndexes({ playlists: [list('a')] }, { playlists: [list('a'), list('c')] }).playlists.map(item => item.playlistKey), ['a', 'c']);
  assert.equal(mergeDriveIndexes({ imports: [{ entityKey: 'a' }] }, { imports: [{ entityKey: 'b' }] }).imports.length, 2);
});

test('a rename and new lyrics of one song both stay; of one field the newer value does', () => {
  const base = { songKey: 'a', track: 'Old', lyrics: '', updatedAt: '2026-01-01' };
  const renamed = { ...base, track: 'New', updatedAt: '2026-01-02' }, written = { ...base, lyrics: 'La', updatedAt: '2026-01-03' };
  for (const [one, other] of [[renamed, written], [written, renamed]]) {
    const [song] = mergeDriveIndexes({ songs: [one] }, { songs: [other] }, { songs: [base] }).songs;
    assert.deepEqual([song.track, song.lyrics, song.updatedAt], ['New', 'La', '2026-01-03']);
  }
  assert.equal(mergeDriveIndexes({ songs: [renamed] }, { songs: [{ ...base, track: 'Newest', updatedAt: '2026-01-04' }] }, { songs: [base] }).songs[0].track, 'Newest');
});

test('a queue row edited by two people, or edited while the worker moves it on, keeps all of it', () => {
  const base = { jobId: 'j', songKey: 'a', artist: 'Old', track: 'Song', lyrics: '', status: 'queued', progress: 0, expectedFilename: 'Old - Song.mp3', updatedAt: '2026-01-01' };
  const at = (day, change) => ({ ...base, ...change, updatedAt: `2026-01-0${day}` });
  const both = (one, other) => [[one, other], [other, one]].map(([remote, local]) => mergeDriveIndexes({ jobs: [remote] }, { jobs: [local] }, { jobs: [base] }).jobs[0]);
  const artist = { artist: 'New', expectedFilename: 'New - Song.mp3' }, track = { track: 'Tune', expectedFilename: 'Old - Tune.mp3' };
  for (const job of both(at(2, artist), at(3, track))) assert.deepEqual(job, at(3, { artist: 'New', track: 'Tune', expectedFilename: 'New - Tune.mp3' }));
  const finished = { status: 'done', progress: 100, uploadedFileId: 'file' };
  for (const [edited, moved] of [[2, 3], [3, 2]]) {
    for (const job of both(at(edited, { ...artist, lyrics: 'La' }), at(moved, finished))) assert.deepEqual(job, at(3, { ...finished, ...artist, lyrics: 'La' }));
  }
  // How far it is comes from one side only: a failed job does not carry the other one's progress.
  for (const job of both(at(3, { status: 'failed' }), at(2, finished))) assert.deepEqual(job, at(3, { status: 'failed' }));
});

test('what the Mac has begun or finished is not undone by a list from before that, also where nobody knows what the lists were made from', () => {
  const base = { jobId: 'j', songKey: 'a', artist: 'A', track: 'T', status: 'queued', updatedAt: '2026-01-01' };
  const status = (jobs, from) => [[0, 1], [1, 0]].map(([a, b]) => mergeDriveIndexes({ jobs: [jobs[a]] }, { jobs: [jobs[b]] }, { jobs: from }).jobs[0].status);
  for (const mac of ['downloading', 'done']) {
    for (const here of ['queued', 'cancelled']) {
      const jobs = [{ ...base, status: here, attempts: 0, updatedAt: '2026-01-03' }, { ...base, status: mac, updatedAt: '2026-01-02' }];
      for (const from of [[base], [], [{ ...base, status: 'needs-review' }]]) assert.deepEqual(status(jobs, from), [mac, mac], `${mac}, ${here}`);
      // Asked for again after it was done, while something else about the finished one changed.
      if (mac === 'done') assert.deepEqual(status([jobs[0], { ...jobs[1], checked: true }], [{ ...jobs[1], updatedAt: '2026-01-01' }]), [here, here]);
    }
  }
  const lists = [{ storageMode: 'canonical', jobs: [] }, { jobs: [] }];
  assert.deepEqual([mergeDriveIndexes(...lists).storageMode, mergeDriveIndexes(lists[1], lists[0]).storageMode], ['canonical', 'canonical']);
});

test('plays counted per day by two devices are all kept, and none twice', () => {
  const count = (...ids) => ({ starts: ids.length, represented: ids.map(id => ({ id, kind: 'start', createdAt: '2026-01-01T10:00:00Z' })) });
  const base = { dailySummaries: { '2026-01-01': { song: count('1') } } };
  const here = { dailySummaries: { '2026-01-01': { song: count('1', '2', '3') }, '2026-01-02': { song: count('x') } } };
  const there = { dailySummaries: { '2026-01-01': { song: count('1', '3', '4') }, '2026-01-03': { song: count('y') } } };
  const { dailySummaries } = mergeDriveIndexes(there, here, base);
  assert.deepEqual(Object.keys(dailySummaries).sort(), ['2026-01-01', '2026-01-02', '2026-01-03']);
  assert.equal(dailySummaries['2026-01-01'].song.starts, 4);
  assert.deepEqual(dailySummaries['2026-01-01'].song.represented.map(item => item.id).sort(), ['1', '2', '3', '4']);
});

test('the order fields were set in is no difference, the order of a list in an entry is', () => {
  const one = { songs: [{ songKey: 'a', at: { x: 1, y: 2 }, tags: ['p', 'q'] }, { songKey: 'b' }], madeFrom: { id: '1' } };
  assert.ok(sameIndex(one, { madeFrom: { id: '2' }, songs: [{ songKey: 'b' }, { tags: ['p', 'q'], at: { y: 2, x: 1 }, songKey: 'a' }] }));
  assert.ok(!sameIndex(one, { songs: [{ songKey: 'a', at: { x: 1, y: 2 }, tags: ['q', 'p'] }, { songKey: 'b' }] }));
});
