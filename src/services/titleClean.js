// Remove common filename and download-site decoration without changing metadata.
const SITE = /(?:\b(?:https?:\/\/|www\.)|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|info|in|co|io|tv|me)\b|\bnaa\s*songs\b)/i;
const DOMAIN = /\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|info|in|co|io|tv|me)\b(?:\/[^\s]*)?/gi;

function clean(value) {
  return String(value ?? '')
    .replace(/_/g, ' ')
    .replace(/\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\}/g, (whole, square, round, curly) => SITE.test(square ?? round ?? curly) ? ' ' : whole)
    .replace(DOMAIN, ' ')
    .replace(/\s*[([{]\s*(?:\d{2,4}\s*k\s*bps|hq|mp3)\s*[\])}]/gi, ' ')
    .replace(/(?:\s*[-–—|]\s*|\s+)(?:\d{2,4}\s*k\s*bps|hq|mp3)\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[-–—|]\s*$/, '')
    .trim();
}

export function cleanTrackTitle(title) {
  return clean(clean(title).replace(/^(?:(?:\d{1,3}\s*[-–—.]\s*)|(?:0\d{1,2}\s+))(?=\S)/, ''));
}

export function cleanArtist(artist) {
  return clean(artist);
}
