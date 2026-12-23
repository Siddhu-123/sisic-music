// Turns one chat message into one action the app can carry out. The app picks the songs itself,
// so the model never sees the library and can't invent a song.
export const CHAT_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const EMBED_MODEL = '@cf/google/embeddinggemma-2';
export const EMBED_DIMENSIONS = 256; // the library's vectors keep the first 256 numbers

export const ACTIONS = ['play', 'queue', 'create_playlist', 'add_to_playlist', 'control', 'none'];
const SOURCES = ['search', 'similar', 'current'];
const CONTROLS = ['pause', 'resume', 'next', 'previous'];

const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const texts = (value, count, max) => (Array.isArray(value) ? value.map(item => text(item, max)).filter(Boolean).slice(0, count) : []);

export function readRequest(body = {}) {
  const messages = (Array.isArray(body?.messages) ? body.messages : [])
    .filter(item => item?.role === 'user' || item?.role === 'assistant')
    .map(item => ({ role: item.role, content: text(item.content, 400) }))
    .filter(item => item.content)
    .slice(-6);
  if (messages.at(-1)?.role !== 'user') return null;
  return {
    messages,
    nowPlaying: text(body.nowPlaying, 200),
    playlists: texts(body.playlists, 60, 80),
    artists: texts(body.artists, 40, 60),
  };
}

export function buildPrompt({ messages, nowPlaying, playlists, artists }) {
  const system = `You control a personal music player. Read the last message and answer with one JSON object only.
Keys:
"action": "play" (start music now), "queue" (add to the queue), "create_playlist", "add_to_playlist", "control" (pause, resume, skip) or "none" (just talking).
"source": "search" (find songs with the keys below), "similar" (songs like the one playing) or "current" (the song playing now).
"artist", "title": names only if the person said them, spelled correctly.
"decade": like "1990s", only if asked.
"sound": when they describe a mood, activity, genre or style, describe that music in one short English sentence: genre, tempo, instruments, feeling. Otherwise "".
"language": the sung language if asked, like "Tamil", otherwise "".
"count": how many songs they asked for, 0 if they did not say.
"playlist": the playlist name. For add_to_playlist use one from the list when it matches. For create_playlist make a short plain name if they gave none.
"control": "pause", "resume", "next", "previous" or "".
"reply": only for "none": one or two plain sentences. You cannot see the song list, so never claim a song is in it.
Playing now: ${nowPlaying || 'nothing'}
Playlists: ${playlists.join('; ') || 'none'}
Artists they play most: ${artists.join('; ') || 'unknown'}`;
  return [{ role: 'system', content: system }, ...messages];
}

export function readReply(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { data = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || !ACTIONS.includes(data.action)) return null;
  return {
    action: data.action,
    source: SOURCES.includes(data.source) ? data.source : 'search',
    artist: text(data.artist, 120),
    title: text(data.title, 160),
    decade: /^(19|20)\d0s$/.test(data.decade) ? data.decade : '',
    sound: text(data.sound, 240),
    language: text(data.language, 40),
    count: Math.min(200, Math.max(0, Math.floor(Number(data.count)) || 0)),
    playlist: text(data.playlist, 120),
    control: CONTROLS.includes(data.control) ? data.control : '',
    reply: text(data.reply, 500),
  };
}

const outputText = result => result?.choices?.[0]?.message?.content ?? result?.response ?? '';

export async function understand(ai, request) {
  const result = await ai.run(CHAT_MODEL, {
    messages: buildPrompt(request),
    max_completion_tokens: 400,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    chat_template_kwargs: { enable_thinking: false },
  });
  return readReply(outputText(result));
}

export async function embedText(ai, value) {
  const result = await ai.run(EMBED_MODEL, { input: [value] });
  const vector = result?.data?.[0]?.embedding || result?.data?.[0];
  if (!Array.isArray(vector) || vector.length < EMBED_DIMENSIONS) return null;
  const head = vector.slice(0, EMBED_DIMENSIONS).map(Number);
  const length = Math.hypot(...head);
  return length > 0 ? head.map(item => Number((item / length).toFixed(5))) : null;
}
