// Plain-language file and sound facts for the Song info panel.
const FORMATS = { 'audio/mpeg': 'MP3', 'audio/mp3': 'MP3', 'audio/mp4': 'AAC (M4A)', 'audio/x-m4a': 'AAC (M4A)', 'audio/aac': 'AAC', 'audio/flac': 'FLAC', 'audio/ogg': 'Ogg', 'audio/opus': 'Opus', 'audio/webm': 'WebM' };

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function songFileFacts(song = {}) {
  const facts = [];
  const format = FORMATS[String(song.mimeType || '').toLowerCase()] || '';
  const size = formatBytes(song.size);
  if (format || size) facts.push(['File', [format, size].filter(Boolean).join(' · ')]);
  const seconds = Number(song.sourceDuration);
  const bytes = Number(song.size);
  if (Number.isFinite(seconds) && seconds > 0 && Number.isFinite(bytes) && bytes > 0) {
    facts.push(['Bitrate', `about ${Math.round((bytes * 8) / seconds / 1000)} kbps`]);
  }
  if (Number.isFinite(song.bpm) && song.bpm > 0) facts.push(['Tempo', `${Math.round(song.bpm)} BPM`]);
  if (song.musicalKey) facts.push(['Key', song.musicalKey]);
  if (Number.isFinite(song.loudnessLufs)) facts.push(['Loudness', `${song.loudnessLufs.toFixed(1)} LUFS`]);
  return facts;
}
