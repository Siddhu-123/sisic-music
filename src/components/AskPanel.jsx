import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ListPlus, Play, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { useSongMenu } from '../hooks/useSongMenu.js';
import { displayTrackTitle } from '../services/titleClean.js';

const SHOWN = 4;

function Reply({ message, onPlay, onQueue, onOpenPlaylist, onUndo }) {
  const [all, setAll] = useState(false);
  const songMenu = useSongMenu();
  const songs = message.songs || [];
  return (
    <div className="ask-reply">
      <p>{message.content}</p>
      {songs.length > 1 && (
        <ul className="ask-songs">
          {(all ? songs : songs.slice(0, SHOWN)).map(song => (
            <li key={song.songKey}>
              <button type="button" className="queue-item" {...songMenu.hold(song, () => onPlay(song, songs))} onClick={() => onPlay(song, songs)}>
                <AsyncArtworkImage song={song} size={96} sizes="44px" alt="" className="queue-item__art" />
                <span className="queue-item__info">
                  <span className="queue-item__title">{displayTrackTitle(song.track)}</span>
                  <span className="queue-item__artist">{song.artist}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(songs.length > 1 || message.undo) && (
        <div className="ask-actions">
          {songs.length > SHOWN && !all && <button type="button" className="text-btn" onClick={() => setAll(true)}>Show all {songs.length}</button>}
          {message.action !== 'play' && songs.length > 1 && <button type="button" className="explore-chip" onClick={() => onPlay(songs[0], songs)}><Play size={16} /> Play</button>}
          {message.action === 'play' && songs.length > 1 && <button type="button" className="explore-chip" onClick={() => onQueue(songs)}><ListPlus size={16} /> Add to queue</button>}
          {message.playlistKey && <button type="button" className="explore-chip" onClick={() => onOpenPlaylist(message.playlistKey)}>Open playlist</button>}
          {message.undo && <button type="button" className="explore-chip" onClick={() => onUndo(message)}>Undo</button>}
        </div>
      )}
    </div>
  );
}

export function AskPanel({ messages, busy, suggestions, onSend, onPlay, onQueue, onOpenPlaylist, onUndo, onClose }) {
  const panelRef = useDialogFocus(true, onClose);
  const endRef = useRef(null);
  const [draft, setDraft] = useState('');
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'nearest' }); }, [messages, busy]);
  const send = text => {
    if (!text.trim() || busy) return;
    setDraft('');
    onSend(text.trim());
  };
  return (
    <aside ref={panelRef} className="queue-panel ask-panel" role="dialog" aria-modal="true" aria-labelledby="ask-panel-title" tabIndex={-1}>
      <div className="queue-panel__header">
        <h2 id="ask-panel-title">Ask</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={20} /></button>
      </div>
      <div className="ask-log" role="log" aria-live="polite">
        {messages.length === 0 && (
          <div className="ask-start">
            <p>Say what you want to hear, or have a playlist made from your own songs.</p>
            {suggestions.map(text => <button key={text} type="button" className="ask-suggestion" onClick={() => send(text)}>{text}</button>)}
          </div>
        )}
        {messages.map(message => (message.role === 'user'
          ? <p key={message.id} className="ask-said">{message.content}</p>
          : <Reply key={message.id} message={message} onPlay={onPlay} onQueue={onQueue} onOpenPlaylist={onOpenPlaylist} onUndo={onUndo} />))}
        {busy && <p className="ask-busy">Finding songs…</p>}
        <span ref={endRef} />
      </div>
      <form className="ask-form" onSubmit={event => { event.preventDefault(); send(draft); }}>
        <input data-dialog-autofocus type="text" value={draft} onChange={event => setDraft(event.target.value)} maxLength={400} placeholder="Play something calm" aria-label="What do you want to hear?" enterKeyHint="send" autoComplete="off" />
        <button type="submit" className="ask-form__send" disabled={!draft.trim() || busy} aria-label="Send"><ArrowUp size={20} /></button>
      </form>
    </aside>
  );
}
