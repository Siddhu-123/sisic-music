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

/**
 * The title as shown on screen. YouTube-style names pack film, singers and label behind pipes
 * ("：  Kabhi Kabhi ｜ Jaane Tu ｜ A.R. Rahman"): keep the first part and drop stray leading marks.
 * Display only: song identity uses cleanTrackTitle, so this must not feed keys.
 */
export function displayTrackTitle(title) {
  const cleaned = cleanTrackTitle(title);
  const first = cleaned.split(/\s*[|｜│]\s*/).map(part => part.replace(/^[\s:：;,•·~*_–—-]+|[\s:：;]+$/g, '').trim()).find(part => /[\p{L}\p{N}]/u.test(part));
  return (first || cleaned)
    .replace(/\s*[([](?:official\s+)?(?:music\s+|lyrical?\s+|full\s+)?(?:video|audio|lyrics?)(?:\s+song)?[)\]]/gi, '')
    .replace(/["＂“”]\s*([^"＂“”]*?)\s*["＂“”]/g, '"$1"')
    .replace(/\s+/g, ' ').trim() || cleaned;
}

export function cleanArtist(artist) {
  return clean(artist);
}
