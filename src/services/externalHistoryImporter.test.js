import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import test from 'node:test';
import { importExternalListeningFile } from './externalHistoryImporter.js';

/** A ZIP as a File. Each entry is `[name, text, method]`; method 8 with text that was never packed is a damaged file. */
function zip(entries) {
  const parts = [], directory = [];
  let offset = 0;
  for (const [name, text, method = 0] of entries) {
    const data = Buffer.from(text), title = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(title.length, 26);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(title.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, title, data);
    directory.push(central, title);
    offset += 30 + title.length + data.length;
  }
  const end = Buffer.alloc(22), listing = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return new File([Buffer.concat([...parts, listing, end])], 'my_spotify_data.zip');
}

const library = [{ songKey: 'artist::song', artist: 'Artist', track: 'Song', durationSeconds: 180 }];
const stream = at => ({ ts: new Date(Date.UTC(2020, 0, 1) + at * 240000).toISOString(), ms_played: 180000, reason_end: 'trackdone', master_metadata_track_name: 'Song', master_metadata_album_artist_name: 'Artist' });
const history = (at, text, method) => [`Spotify Extended Streaming History/Streaming_History_Audio_${at}.json`, text, method];

test('a Spotify file with very many plays comes in whole', async () => {
  const many = JSON.stringify([...Array.from({ length: 200000 }, () => ({ ms_played: 0 })), stream(0), stream(1)]);
  const { summary, unreadable } = await importExternalListeningFile(zip([history(0, many), history(1, JSON.stringify([stream(2), null, 'x', stream(3)]))]), library);
  assert.deepEqual([summary.totalRecords, summary.matchedStreams, unreadable], [200006, 4, undefined]);
});

test('a damaged file in the archive is named, and the others come in; with nothing to read it is an error', async () => {
  const damaged = [history(1, '[{"ts": "20'), history(2, 'not packed', 8), history(3, '{"error":true}')];
  const { summary, unreadable } = await importExternalListeningFile(zip([history(0, JSON.stringify([stream(0)])), ...damaged, history(4, JSON.stringify([stream(1)]))]), library);
  assert.deepEqual([summary.matchedStreams, unreadable], [2, [1, 2, 3].map(at => `Streaming_History_Audio_${at}.json`)]);
  await assert.rejects(importExternalListeningFile(zip(damaged), library), /None of the Spotify history files/);
});
