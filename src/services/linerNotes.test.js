import test from 'node:test';
import assert from 'node:assert/strict';
import { linerNotes } from './linerNotes.js';

const album = (at, length = 20) => ({ title: 'The Album', tracks: Array.from({ length }, (_, index) => ({ title: `Song ${index + 1}`, seconds: 200, current: index === at })) });
const all = groups => groups.flatMap(group => group.notes);

test('a song with nothing but its file still has a back', () => {
  const groups = linerNotes({ song: { track: 'Tape', artist: 'Someone', genre: 'Folk', extension: 'mp3', size: 3_000_000 } });
  assert.ok(all(groups).some(note => note.label === 'Genre' && note.text === 'Folk'));
  assert.ok(groups.every(group => group.notes.length > 0));
  assert.ok(all(groups).every(note => note.rank > 0 && typeof note.text === 'string'));
  assert.deepEqual(linerNotes({}).filter(group => !Array.isArray(group.notes)), []);
});

test('the song playing is among the last to go', () => {
  for (const at of [0, 9, 19]) {
    const tracks = linerNotes({ song: { track: `Song ${at + 1}` }, album: album(at) }).find(group => group.title === 'The Album').notes.filter(note => note.number);
    assert.equal(tracks.length, 20);
    const current = tracks.find(note => note.current);
    assert.equal(current.number, at + 1);
    assert.equal(current.rank, 1);
    assert.equal(tracks.filter(note => note.rank === 1).length, at === 9 ? 15 : 8);
  }
});

test('nothing is printed twice', () => {
  const notes = all(linerNotes({ song: { track: 'Song 1', artist: 'Someone', releaseDate: '2020-01-01' }, album: { ...album(0), artist: 'Someone', released: '2020-01-01' }, track: { artists: ['Someone'], released: '2020-01-01' }, credits: [['Composer', ['A', 'B']], ['Composer', ['A', 'B']]] }));
  const labelled = notes.filter(note => note.label).map(note => `${note.label}|${note.text}`);
  assert.equal(new Set(labelled).size, labelled.length);
  assert.equal(notes.filter(note => note.label === 'Composer').length, 1);
});

test('a story is taken apart into whole sentences', () => {
  const [{ notes }] = linerNotes({ song: { track: 'Tum Hi Ho' }, story: { song: { intro: '"Tum Hi Ho" (transl. You are the one) is a song. It was sung by A. R. Rahman in 2013. Dr. Smith (/smɪθ/; born 1950) wrote it.' } } });
  assert.deepEqual(notes.filter(note => !note.label).map(note => note.text), ['"Tum Hi Ho" (transl. You are the one) is a song.', 'It was sung by A. R. Rahman in 2013.', 'Dr. Smith (born 1950) wrote it.']);
  assert.ok(!all(linerNotes({ story: { others: [{ name: '', description: '' }] } })).some(note => !note.text));
});

test('an award names who won it, not the song it was won for', () => {
  const award = { award: 'Filmfare Awards', category: 'Best Lyricist', year: '2020', who: 'Mithoon ("Tujhe Kitna")', won: true, own: true };
  const { notes } = linerNotes({ song: { track: 'Tujhe Kitna (From "Kabir Singh")' }, story: { awards: [award] } }).find(group => group.title === 'Awards');
  assert.equal(notes[0].label, 'Won');
  assert.match(notes[0].text, /^Best Lyricist, Filmfare Awards, 2020, Mithoon$/);
});

test('of a long list of awards none is lost', () => {
  const awards = [
    ...Array.from({ length: 5 }, (_, index) => ({ award: `${index + 5}th Mirchi Music Awards`, category: `Prize ${index}`, won: true, own: true })),
    { award: 'Filmfare Award for Best Lyricist', year: '2014', won: true }, { award: 'Filmfare Awards 2014', category: 'Best Music', won: true },
    { award: 'Zee Cine Awards', category: 'Best Song' },
  ];
  const { notes } = linerNotes({ song: { track: 'Tum Hi Ho' }, story: { awards } }).find(group => group.title === 'Awards');
  assert.equal(notes.length, 6);
  assert.deepEqual(notes.slice(4).map(note => `${note.label} ${note.text}`), ['Also won Mirchi Music Award, Filmfare Award ×2', 'Also nominated for Zee Cine Award']);
  const artist = linerNotes({ story: { artist: { title: 'Ed Sheeran' }, artistAwards: [{ award: 'Grammy Award for Best Solo', year: '2018' }, { award: 'Grammy Award for Song of the Year', year: '2016' }, { award: 'Time 100', year: '' }] } }).find(group => group.title === 'Ed Sheeran');
  assert.equal(artist.notes[0].text, 'Grammy Award (2016, 2018), Time 100');
});
