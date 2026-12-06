import { cleanTrackTitle } from '../services/titleClean.js';
import { useState } from 'react';
import { UploadCloud, Laptop } from 'lucide-react';
import { downloadStatusText } from './componentUtils.jsx';

// Missing counts (still loading) show an em dash rather than a real-looking 0.
const formatCount = value => (Number.isFinite(value) ? value.toLocaleString() : '—');

export function DownloadStatusPanel({
  readyCount = null,
  playableSongs = [],
  onOpenReadySong,
  queuedSongs = [],
  manualSongs = [],
  notQueuedSongs = [],
  isImporting = false,
  onRetry,
  onQueue,
  onImport,
}) {
  const [tab, setTab] = useState('queued');
  const tabs = [
    { id: 'queued', label: 'Queued for preparation', songs: queuedSongs },
    { id: 'manual', label: 'Manual source needed', songs: manualSongs },
    { id: 'notQueued', label: 'Not queued', songs: notQueuedSongs },
  ];
  const activeTab = tabs.find(item => item.id === tab) || tabs[0];

  return (
    <section className="download-status-panel" aria-label="Mac worker preparation status">
      <div className="download-status-panel__header">
        <div>
          <Laptop size={20} />
          <div>
            <h2>Library availability</h2>
            <p>The Mac worker prepares Drive audio with yt-dlp. Failed or blocked songs need your own source file.</p>
          </div>
        </div>
        <button type="button" className="btn-primary download-status-panel__import" onClick={onImport} disabled={isImporting}>
          <UploadCloud size={16} /> {isImporting ? 'Importing…' : 'Import source file'}
        </button>
      </div>

      <div className="download-status-metrics">
        <div><span>Ready</span><strong>{formatCount(readyCount)}</strong></div>
        <div><span>Queued or active</span><strong>{formatCount(queuedSongs.length)}</strong></div>
        <div><span>Manual source</span><strong>{formatCount(manualSongs.length)}</strong></div>
        <div><span>Not queued</span><strong>{formatCount(notQueuedSongs.length)}</strong></div>
      </div>

      <div className="download-status-tabs" role="tablist" aria-label="Mac worker task groups">
        {tabs.map(item => (
          <button
            key={item.id}
            className={`download-status-tab ${tab === item.id ? 'download-status-tab--active' : ''}`}
            onClick={() => setTab(item.id)}
            role="tab"
            aria-selected={tab === item.id}
            id={`download-tab-${item.id}`}
            aria-controls="download-tabpanel"
            tabIndex={tab === item.id ? 0 : -1}
            title={`${item.songs.length.toLocaleString()} ${item.songs.length === 1 ? 'song' : 'songs'} in ${item.label.toLowerCase()}`}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
              event.preventDefault();
              const direction = event.key === 'ArrowRight' ? 1 : -1;
              const index = tabs.findIndex(candidate => candidate.id === item.id);
              const nextId = tabs[(index + direction + tabs.length) % tabs.length].id;
              setTab(nextId);
              window.requestAnimationFrame(() => document.getElementById(`download-tab-${nextId}`)?.focus());
            }}
          >
            {item.label} <span>{item.songs.length.toLocaleString()}<span className="navigation-sr-only"> {item.songs.length === 1 ? 'song' : 'songs'}</span></span>
          </button>
        ))}
      </div>

      <div
        id="download-tabpanel"
        className="download-status-list"
        role="tabpanel"
        aria-labelledby={`download-tab-${activeTab.id}`}
        tabIndex={0}
      >
        <div className="download-status-list__heading">
          <strong>{activeTab.label}</strong>
          <span>{activeTab.id === 'manual' ? 'Import an audio file when the worker cannot complete it.' : activeTab.id === 'notQueued' ? 'Queue these when you want the Mac worker to try them.' : 'The Mac worker can attempt these automatically.'}</span>
        </div>
        {activeTab.songs.length === 0 ? (
          <div className="download-status-empty">No songs in this group.</div>
        ) : (
          activeTab.songs.map(song => {
            const readySong = playableSongs.find(item => item.songKey === song.songKey) || (song.driveFileId ? song : null);
            return (
            <div className="download-status-row" key={song.songKey}>
              <div className="download-status-row__copy">
                <strong>{cleanTrackTitle(song.track)}</strong>
                <span>{song.artist}</span>
                <small>{downloadStatusText(song)}</small>
              </div>
              {readySong && <a className="download-status-row__action" href={`#/ready?panel=info&info-songKey=${encodeURIComponent(readySong.songKey)}`} onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onOpenReadySong?.(readySong); } }}>Open in Ready</a>}
              {activeTab.id === 'manual' && onRetry && (
                <button className="download-status-row__action" onClick={() => onRetry(song)}>Retry Mac</button>
              )}
              {activeTab.id === 'notQueued' && onQueue && (
                <button className="download-status-row__action" onClick={() => onQueue(song)}>Queue</button>
              )}
            </div>
          ); })
        )}
      </div>
    </section>
  );
}
