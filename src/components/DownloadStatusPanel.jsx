import { displayTrackTitle } from '../services/titleClean.js';
import { useState } from 'react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { downloadStatusText } from './componentUtils.jsx';

const PAGE_SIZE = 40;

export function DownloadStatusPanel({
  playableSongs = [],
  onOpenReadySong,
  queuedSongs = [],
  manualSongs = [],
  notQueuedSongs = [],
  onRetry,
  onQueue,
}) {
  const [tab, setTab] = useState('queued');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const tabs = [
    { id: 'queued', label: 'On the way', songs: queuedSongs },
    { id: 'manual', label: 'Needs your file', songs: manualSongs },
    { id: 'notQueued', label: 'Not requested', songs: notQueuedSongs },
  ];
  const activeTab = tabs.find(item => item.id === tab) || tabs[0];

  return (
    <section className="block" aria-label="Songs not in Drive yet">
      <header className="block__head"><h2>Not in Drive yet</h2></header>
      <div className="tabs" role="tablist" aria-label="Songs not in Drive yet">
        {tabs.map(item => (
          <button
            key={item.id}
            type="button"
            className={`tabs__tab${tab === item.id ? ' is-active' : ''}`}
            onClick={() => { setTab(item.id); setLimit(PAGE_SIZE); }}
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
              setLimit(PAGE_SIZE);
              window.requestAnimationFrame(() => document.getElementById(`download-tab-${nextId}`)?.focus());
            }}
          >
            {item.label}<small>{item.songs.length.toLocaleString()}<span className="navigation-sr-only"> {item.songs.length === 1 ? 'song' : 'songs'}</span></small>
          </button>
        ))}
      </div>

      <div
        id="download-tabpanel"
        className="task-list"
        role="tabpanel"
        aria-labelledby={`download-tab-${activeTab.id}`}
        tabIndex={0}
      >
        <p className="block__note">{activeTab.id === 'manual' ? 'Your Mac could not find these. Import an audio file, or let it try again.' : activeTab.id === 'notQueued' ? 'Request a song and your Mac will try to find it.' : 'Your Mac is working through these.'}</p>
        {activeTab.songs.length === 0 ? (
          <div className="block__empty">Nothing here.</div>
        ) : (
          activeTab.songs.slice(0, limit).map(song => {
            const readySong = playableSongs.find(item => item.songKey === song.songKey) || (song.driveFileId ? song : null);
            return (
            <article className="task-row" key={song.songKey}>
              <AsyncArtworkImage song={song} size={96} alt="" className="task-row__art" />
              <div className="task-row__copy">
                <strong>{displayTrackTitle(song.track)}</strong>
                <span>{song.artist}</span>
                {activeTab.id === 'manual' && <small className="task-row__error">{downloadStatusText(song)}</small>}
              </div>
              <div className="task-row__actions">
              {readySong && <a className="panel-action-btn" href={`#/ready?panel=info&info-songKey=${encodeURIComponent(readySong.songKey)}`} onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onOpenReadySong?.(readySong); } }}>Open song</a>}
              {activeTab.id === 'manual' && onRetry && (
                <button type="button" className="panel-action-btn" onClick={() => onRetry(song)}>Try again</button>
              )}
              {activeTab.id === 'notQueued' && onQueue && (
                <button type="button" className="panel-action-btn" onClick={() => onQueue(song)}>Request</button>
              )}
              </div>
            </article>
          ); })
        )}
        {activeTab.songs.length > limit && (
          <button type="button" className="load-more-btn" onClick={() => setLimit(value => value + PAGE_SIZE)}>Show more ({(activeTab.songs.length - limit).toLocaleString()} left)</button>
        )}
      </div>
    </section>
  );
}
