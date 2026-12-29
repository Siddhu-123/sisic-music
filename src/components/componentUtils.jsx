import { awaitsLongDownloadConfirmation } from '../services/jobOwnership.js';

/** Marks a dragged YouTube song, so the page does not take it for a music file to import. */
export const YOUTUBE_SONG = 'application/x-sisic-youtube-song';

export const SHUFFLE_LABELS = { off: 'Shuffle off', shuffle: 'Shuffle on', smart: 'Smart shuffle' };
export const REPEAT_LABELS = { off: 'Repeat off', one: 'Repeat one', all: 'Repeat all' };

const JOB_WORDS = {
  queued: 'Queued', downloading: 'Downloading', 'needs-review': 'Choose a source', done: 'Ready', cancelled: 'Cancelled', failed: 'Failed', error: 'Failed', blocked: 'Failed', deleted: 'Deleted',
};
/** A request's status in one word. Asking for a song you deleted gives a job that only says so. */
const jobWord = (job, status = job?.status) => (String(job?.jobId || '').startsWith('deleted-') ? 'Deleted' : JOB_WORDS[status] || '');

/** Where a song stands, in the words every screen uses. */
export function songStatus(song) {
  const status = song.status || song.downloadJob?.status;
  if (status === 'needs-review' || status === 'deleted') return JOB_WORDS[status];
  if (song.driveFileId) return 'Ready';
  return jobWord(song.downloadJob, status) || (song.videoUrl ? 'YouTube' : 'Not in Drive');
}

export const friendlyJobError = message => String(message).replace(/^yt-dlp\b/i, 'The downloader');

export function downloadStatusText(song) {
  const job = song.downloadJob;
  if (job?.status === 'queued') return 'Queued. Your Mac fetches it next.';
  if (job?.status === 'downloading') return 'Downloading on your Mac';
  if (job?.status === 'needs-review') return 'Choose a source';
  if (job?.status === 'blocked') return 'Could not be downloaded. Import a file instead.';
  if (job?.status === 'cancelled') return 'Request cancelled';
  if (job?.status === 'failed' || job?.status === 'error') return job.lastError ? friendlyJobError(job.lastError) : 'Download failed';
  return 'Not requested';
}

export function workerTaskStatus(job = {}) {
  if (awaitsLongDownloadConfirmation(job)) return { label: 'Check length', tone: 'attention' };
  if (job.status === 'done' && !job.uploadedFileId) return { label: 'Upload incomplete', tone: 'attention' };
  return { label: jobWord(job) || 'Queued', tone: { queued: 'queued', downloading: 'active' }[job.status] || 'attention' };
}
