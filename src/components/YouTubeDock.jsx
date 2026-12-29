import { useEffect, useRef, useState } from 'react';
import { CloudDownload, LoaderCircle, Play, SkipForward, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { downloadStatusText } from './componentUtils.jsx';
import { displayTrackTitle } from '../services/titleClean.js';
import { shouldIgnoreGlobalPlaybackShortcut } from '../services/playbackShortcuts.js';

const YOUTUBE = 'https://www.youtube-nocookie.com';
const PLAYING = 1;
const ENDED = 0;

/**
 * Plays a song that is not in Drive yet, in YouTube's own player. It speaks the player's message
 * protocol directly, so no YouTube script runs in this app. One frame stays for every song: an
 * iPhone lets the next song start by itself only in a frame that was tapped once.
 */
export function YouTubeDock({ song, videoId, job, ready, saving, muted, volume, hasNext, onNext, onSave, onPlayReady, onClose }) {
  const frameRef = useRef(null);
  const saveRef = useRef(null);
  const [firstVideo] = useState(videoId);
  const [firstMuted] = useState(muted);
  const loadedRef = useRef(videoId);
  const stateRef = useRef(null);
  const [trouble, setTrouble] = useState(null); // { videoId, kind }: about that video only
  const problem = trouble?.videoId === videoId ? trouble.kind : '';
  const [drag, setDrag] = useState(null);
  const send = (func, ...args) => frameRef.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), YOUTUBE);

  const nextRef = useRef(null);
  useEffect(() => { nextRef.current = hasNext ? onNext : null; });
  useEffect(() => {
    const listen = event => {
      if (event.origin !== YOUTUBE || event.source !== frameRef.current?.contentWindow) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.event === 'onError') { setTrouble({ videoId: loadedRef.current, kind: 'blocked' }); return; }
      const state = message.event === 'onStateChange' ? message.info : message.info?.playerState;
      if (!Number.isInteger(state) || state === stateRef.current) return;
      stateRef.current = state;
      if (state === PLAYING) setTrouble(null);
      if (state === ENDED) nextRef.current?.();
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  useEffect(() => {
    if (loadedRef.current !== videoId) { loadedRef.current = videoId; send('loadVideoById', videoId); }
    stateRef.current = null;
    // Phones may refuse to start sound without a tap on the video itself.
    const timer = window.setTimeout(() => { if (stateRef.current !== PLAYING) setTrouble(current => (current?.videoId === videoId ? current : { videoId, kind: 'tap' })); }, 5000);
    return () => window.clearTimeout(timer);
  }, [videoId]);
  useEffect(() => { send(muted ? 'mute' : 'unMute'); send('setVolume', Math.round(volume * 100)); }, [muted, volume]);

  // Space pauses what is playing: this video, not the library song behind it.
  useEffect(() => {
    const press = event => {
      if (event.key !== ' ' || shouldIgnoreGlobalPlaybackShortcut(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      send(stateRef.current === PLAYING ? 'pauseVideo' : 'playVideo');
    };
    window.addEventListener('keydown', press, true);
    return () => window.removeEventListener('keydown', press, true);
  }, []);

  const connect = () => {
    frameRef.current.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'sisic', channel: 'widget' }), YOUTUBE);
    send('addEventListener', 'onError');
    send('addEventListener', 'onStateChange');
    send('setVolume', Math.round(volume * 100));
  };
  const overSave = event => {
    const box = saveRef.current?.getBoundingClientRect();
    return Boolean(box) && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
  };
  const canSave = !ready && !saving && (!job || ['failed', 'error', 'cancelled', 'blocked', 'deleted'].includes(job.status));
  const endDrag = event => {
    if (!drag) return;
    setDrag(null);
    if (event.type === 'pointerup' && overSave(event)) onSave();
  };
  const title = displayTrackTitle(song.track);

  return (
    <section className="youtube-dock" aria-label={`Playing from YouTube: ${title}`}>
      <iframe
        ref={frameRef}
        className="youtube-dock__video"
        src={`${YOUTUBE}/embed/${firstVideo}?${new URLSearchParams({ autoplay: 1, playsinline: 1, rel: 0, enablejsapi: 1, origin: window.location.origin, ...(firstMuted ? { mute: 1 } : {}) })}`}
        title={`${title} on YouTube`}
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
        referrerPolicy="strict-origin-when-cross-origin"
        onLoad={connect}
      />
      <div className="youtube-dock__song">
        <span
          className={`youtube-dock__cover${canSave ? ' can-drag' : ''}${drag ? ' is-dragged' : ''}`}
          style={drag ? { transform: `translate(${drag.x}px, ${drag.y}px)` } : undefined}
          onPointerDown={event => { if (!canSave || event.button) return; event.currentTarget.setPointerCapture(event.pointerId); setDrag({ fromX: event.clientX, fromY: event.clientY, x: 0, y: 0, over: false }); }}
          onPointerMove={event => { if (drag) setDrag({ ...drag, x: event.clientX - drag.fromX, y: event.clientY - drag.fromY, over: overSave(event) }); }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <AsyncArtworkImage song={song} size={96} sizes="48px" alt="" draggable={false} />
        </span>
        <span className="youtube-dock__meta"><strong title={title}>{title}</strong><small title={song.artist}>{song.artist}</small></span>
        {hasNext && <button type="button" className="icon-btn" onClick={onNext} aria-label="Next YouTube song" title="Next"><SkipForward size={20} fill="currentColor" /></button>}
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Stop and close the YouTube player" title="Close"><X size={20} /></button>
      </div>
      {problem && (
        <p className="youtube-dock__note" role="status">
          {problem === 'tap' ? 'Tap the video to start it.' : <>YouTube only plays this one on its own site. Save it to Drive to hear it here, or <a href={`https://www.youtube.com/watch?v=${videoId}`} target="_blank" rel="noreferrer">open YouTube</a>.</>}
        </p>
      )}
      {ready ? (
        <button type="button" className="btn-primary youtube-dock__save" onClick={onPlayReady}><Play size={16} fill="currentColor" /> In your Drive. Play it from there</button>
      ) : canSave ? (
        <button ref={saveRef} type="button" className={`btn-primary youtube-dock__save${drag ? ' is-target' : ''}${drag?.over ? ' is-over' : ''}`} onClick={onSave}><CloudDownload size={16} /> {drag ? 'Drop here to save' : job ? 'Try again' : 'Save to Drive'}</button>
      ) : (
        <p className="youtube-dock__status" role="status"><LoaderCircle className="is-spinning" size={16} /> {job ? downloadStatusText({ downloadJob: job }) : 'Asking your Mac…'}</p>
      )}
    </section>
  );
}
