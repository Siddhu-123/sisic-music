import { displayTrackTitle } from './titleClean.js';
import { formatLength, formatTime } from '../utils/format.js';
import { albumFacts, artistFacts, fileFacts, filmFacts, recordingFacts, songStoryFacts, soundFacts } from './songFacts.js';

const SENTENCE = /(?<!\b(?:transl|Dr|Mr|Mrs|Ms|St|Jr|Sr|feat|ft|vs|No|Vol)\.)(?<=[a-z\d)”"][.!?])\s+(?=[\p{Lu}"“])/u;
const ON_THE_RECORD = new Set(['Length', 'Feel', 'Tempo', 'Key']); // these also stand around the label of the record
const A_DATE = /^\d{1,2} \p{L}+ \d{4}$/u;
const plain = text => String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const nameOf = title => String(title || '').replace(/\s*\(.*$/, '');

/** Whole sentences, the later ones less needed: one long one takes the room of five facts. */
const prose = (text, rank) => String(text || '').replace(/\(\/[^/)]+\/[^;)]*;\s*/g, '(').split(SENTENCE).filter(Boolean).map((sentence, index) => ({ text: sentence, rank: rank + (index * 3) }));
const facts = (rows, rank) => rows.map(([label, text]) => ({ label, text: String(text), rank }));

// Who it went to, unless that is the song itself.
const about = (who, song) => { const name = String(who || '').replace(/\s*\(\s*["“]?([^)"”]+)["”]?\s*\)/, (all, inside) => (plain(inside) === song ? '' : all)).trim(); return plain(name) === song ? '' : name; };
const award = (item, song, rank) => ({
  text: [item.category || item.award, item.category && !A_DATE.test(item.award) && item.award, item.year && !String(item.award).includes(item.year) && item.year, about(item.who, song)].filter(Boolean).join(', '),
  label: item.won ? 'Won' : 'Nominated', rank,
});

// "6th Mirchi Music Awards 2014" and "Mirchi Music Award for Song of The Year" are given by the same people.
const giver = name => String(name || '').replace(/\s+(?:for|–|-)\s.*$/i, '').replace(/^(?:the\s+)?\d+(?:st|nd|rd|th)\s+(?:annual\s+)?|\b(?:19|20)\d\d\b/gi, '').replace(/\bAwards\b/g, 'Award').replace(/\s+/g, ' ').trim();
/** Many awards as one line: who gave them, each name once, with what `each` says about its awards. */
const gathered = (label, awards, each, rank) => {
  const from = new Map();
  for (const item of awards) { const name = giver(A_DATE.test(item.award) ? item.category : item.award); if (name) from.set(name, [...(from.get(name) || []), item]); }
  return from.size ? [{ label, text: [...from].map(([name, items]) => `${name}${each(items)}`).join(', '), rank }] : [];
};
const times = items => (items.length > 1 ? ` ×${items.length}` : '');
const years = items => { const when = [...new Set(items.map(item => item.year).filter(Boolean))].sort().join(', '); return when && ` (${when})`; };

/** The song's awards: the first few in full, of a long list the rest by who gave them. */
function honours(awards, song) {
  const full = awards.length > 6 ? 4 : 6, rest = awards.slice(full);
  return [
    ...awards.slice(0, full).map(item => award(item, song, item.own ? 2 : 4)),
    ...gathered('Also won', rest.filter(item => item.won), times, 3),
    ...gathered('Also nominated for', rest.filter(item => !item.won), times, 4),
  ];
}

/**
 * Everything known about a song, as the small print of its sleeve: [{ title, notes }], where a note is a fact with a `label`,
 * a plain sentence, or a song of the album (`number`). The lower its `rank`, the longer a note stays when space runs out.
 */
export function linerNotes({ song = {}, track = null, album = null, credits = [], works = [], story = {}, bestPart = null }) {
  const said = new Set();
  // The same thing under the same name is printed once, whoever said it.
  const once = notes => notes.filter(note => {
    if (!note.text) return false;
    if (!note.label) return true;
    const key = `${note.label}|${plain(note.text)}`;
    return !said.has(key) && said.add(key);
  });
  const named = new Set();
  const firstOf = notes => notes.filter(note => !named.has(note.label) && named.add(note.label));
  const tracks = album?.tracks?.length > 1 ? album.tracks : [];
  const at = Math.max(0, tracks.findIndex(item => item.current));
  const lone = tracks.length === 0;
  const single = lone || plain(album.title) === plain(displayTrackTitle(song.track));
  const release = albumFacts(album).filter(([label, text]) => !['Barcode (UPC)', 'Copyright', 'Explicit', 'Released', 'Label'].includes(label)
    && !(lone && label === 'Tracks') && !(/artist/.test(label) && [song.artist, track?.artists?.join(', ')].some(names => names && plain(names).includes(plain(text)))));
  const sound = soundFacts(song, track).filter(([label]) => label !== 'Language');
  const groups = [
    ['', [
      ...prose(story.song?.intro, 1),
      ...prose(song.description, 3),
      ...firstOf([
        ...facts(songStoryFacts(song, story, track, album), 1),
        ...facts([['Genre', (song.styles?.length ? song.styles : [song.genre].filter(Boolean)).join(', ')]], 1),
        ...credits.map(([role, names]) => ({ label: role, text: names.join(', '), rank: names.length > 5 ? 6 : 3 })), // an orchestra is named last
        ...facts(works.length ? [['Composition', works.join(', ')]] : [], 5),
      ]),
    ]],
    [single ? 'The release' : album.title, tracks.map((item, index) => ({ number: index + 1, text: displayTrackTitle(item.title), time: formatLength(item.seconds), current: Boolean(item.current), rank: Math.abs(index - at) < 8 ? 1 : 3 }))],
    [tracks.length ? '' : 'The release', [
      ...prose(story.album?.intro, 5),
      ...facts(release, 3),
    ]],
    ['Awards', honours(story.awards || [], plain(nameOf(displayTrackTitle(song.track))))],
    [nameOf(story.film?.title), [...prose(story.film?.intro, 5), ...facts(filmFacts(story.film).filter(([label]) => label !== 'Music'), 4)]],
    [nameOf(story.artist?.title), [
      ...prose(story.artist?.intro, 3),
      ...facts(artistFacts(story.artist).filter(([label]) => label !== 'Known as'), 4),
      ...gathered('Awards', story.artistAwards || [], years, 4),
    ]],
    ['Also on this song', (story.others || []).map(person => ({ label: nameOf(person.name), text: person.description || '', rank: 4 }))],
    ['The sound', [
      ...sound.map(([label, text]) => ({ label, text: String(text), rank: ON_THE_RECORD.has(label) ? 6 : 2 })),
      ...facts(bestPart == null ? [] : [['Most replayed', `from ${formatTime(bestPart)}`]], 2),
      ...recordingFacts(song, track).filter(([label, text]) => !['ISRC', 'Released'].includes(label) && !(label === 'Explicit' && text === 'No') && !(lone && label === 'Track number')).map(([label, text]) => ({ label, text: String(text), rank: ON_THE_RECORD.has(label) ? 6 : 3 })),
    ]],
    ['This copy', fileFacts(song).filter(([label]) => label !== 'Added' && !(label === 'Name in Drive' && song.sourceTitle)).map(([label, text]) => ({ label, text: String(text).replace(/^[\s:：|｜]+/, ''), rank: /File|Bitrate/.test(label) ? 2 : 4 }))],
  ];
  return groups.map(([title, notes]) => ({ title, notes: once(notes) })).filter(group => group.notes.length);
}
