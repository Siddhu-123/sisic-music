import { displayTrackTitle } from '../services/titleClean.js';

// How the app writes counts, sizes, times and names, so the same thing reads the same on every screen.

/** "1 song", "1,204 songs". */
export const countOf = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

/** The button under a list that is not shown in full. */
export const showMore = left => `Show more (${left.toLocaleString()} left)`;

export const quoted = text => `“${text}”`;
/** A song's name inside a sentence. */
export const quotedSong = song => {
  const title = displayTrackTitle(song?.track || song?.title || '');
  return title ? quoted(title) : 'this song';
};

/** "8.4 MB"; "—" when the size is not known. */
export function formatBytes(bytes) {
  const num = bytes == null ? NaN : Number(bytes);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = num;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

/** "4:51", "1:02:05"; empty when there is no length. */
export function formatLength(seconds) {
  const whole = Math.floor(Number(seconds));
  if (!(whole > 0) || !Number.isFinite(whole)) return '';
  const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), String(whole % 60).padStart(2, '0')];
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** A place in a song, where the start is a place too. */
export const formatTime = seconds => formatLength(seconds) || '0:00';
