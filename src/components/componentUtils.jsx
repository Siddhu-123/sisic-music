import {
  AlertTriangle,
  Cloud,
  Clock3,
  Download,
  Trash2,
} from 'lucide-react';
import { awaitsLongDownloadConfirmation } from '../services/jobOwnership.js';

export function formatTime(seconds) {
  if (!seconds || Number.isNaN(seconds)) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${minutes}:${secs}`;
}

/** Marks a dragged YouTube song, so the page does not take it for a music file to import. */
export const YOUTUBE_SONG = 'application/x-sisic-youtube-song';

export function statusDetails(song) {
  const status = song.status || song.downloadJob?.status;
  if (status === 'needs-review') return { label: 'Choose source', icon: AlertTriangle, className: 'song-status--error' };
  if (song.driveFileId) return { label: 'Ready', icon: Cloud, className: 'song-status--ready' };
  if (status === 'queued') return { label: 'Queued', icon: Clock3, className: 'song-status--queued' };
  if (status === 'downloading') return { label: 'Downloading', icon: Clock3, className: 'song-status--downloading' };
  if (status === 'done') return { label: 'Ready', icon: Cloud, className: 'song-status--ready' };
  if (status === 'blocked' || status === 'deleted') return { label: 'Deleted', icon: Trash2, className: 'song-status--error' };
  if (status === 'cancelled') return { label: 'Cancelled', icon: Trash2, className: 'song-status--error' };
  if (status === 'error' || status === 'failed') return { label: 'Failed', icon: AlertTriangle, className: 'song-status--error' };
  if (song.videoUrl) return { label: 'YouTube', icon: Download, className: 'song-status--missing' };
  return { label: 'Request', icon: Download, className: 'song-status--missing' };
}

export const friendlyJobError = message => String(message).replace(/^yt-dlp\b/i, 'The downloader');

export function downloadStatusText(song) {
  const job = song.downloadJob;
  if (job?.status === 'queued') return 'Waiting for your Mac';
  if (job?.status === 'downloading') return 'Your Mac is downloading it';
  if (job?.status === 'needs-review') return 'Choose which source to use';
  if (job?.status === 'blocked') return 'Could not be downloaded. Import a file instead.';
  if (job?.status === 'cancelled') return 'Request cancelled';
  if (job?.status === 'failed' || job?.status === 'error') return job.lastError ? friendlyJobError(job.lastError) : 'Download failed';
  return 'Not requested';
}

export function workerTaskStatus(job = {}) {
  if (awaitsLongDownloadConfirmation(job)) return { label: 'Check length', tone: 'attention' };
  if (job.status === 'queued') return { label: 'Queued', tone: 'queued' };
  if (job.status === 'downloading') return { label: 'Downloading', tone: 'active' };
  if (job.status === 'needs-review') return { label: 'Needs a source', tone: 'attention' };
  if (job.status === 'blocked') return { label: 'Blocked', tone: 'attention' };
  if (job.status === 'failed') return { label: 'Failed', tone: 'attention' };
  if (job.status === 'error') return { label: 'Failed', tone: 'attention' };
  if (job.status === 'done' && !job.uploadedFileId) return { label: 'Upload incomplete', tone: 'attention' };
  return { label: job.status || 'Pending', tone: 'queued' };
}
