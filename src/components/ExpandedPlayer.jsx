import { displayTrackTitle } from '../services/titleClean.js';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { songLinkProps } from './songActions.js';
import { ProgressSlider } from './ProgressSlider.jsx';
import { LyricsPanel } from './LyricsPanel.jsx';
import { DeckPanel } from './DeckDisplay.jsx';
import { SleeveBack } from './SleeveBack.jsx';
import { useSongLyrics } from '../services/syncedLyrics.js';
import { useBestPartStart } from '../services/bestPart.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Flame, Search, Sliders, Sparkles } from 'lucide-react';
import { Turntable } from './Turntable.jsx';
import { formatTime } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useSwipeDown } from '../hooks/useSwipeDown.js';
import { useCoverColour } from '../hooks/useCoverColour.js';
import { useCompactLayout } from '../hooks/useCompactLayout.js';
import { useHashRoute } from '../hooks/useHashRoute.js';
import { NextRecords, RecordDrawer } from './RecordDrawer.jsx';
import { RecordSleeve, SleeveTools } from './RecordSleeve.jsx';
import { PlaybackSettings } from './PlaybackSettings.jsx';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';

// Bare background only. The gaps between controls are left out: a near miss must not close the page.
const EMPTY = '.expanded-player, .expanded-player__header, .expanded-player__body, .expanded-player__cover, .expanded-player__deck, .expanded-player__info, .expanded-player__song, .expanded-player__words, .expanded-lyrics-box';

/** Something that opens inside the player: in the address, so the phone's Back shuts it before the player. */
function useLayer(name, { route, openPanel, closePanel }) {
  const shown = route.panels.includes(name);
  const [closing, setClosing] = useState(false); // the address follows a moment later
  if (closing && !shown) setClosing(false);
  const setOpen = useCallback(open => {
    if (open) { openPanel(name); return; }
    setClosing(true);
    closePanel(name);
  }, [closePanel, name, openPanel]);
  return [shown && !closing, setOpen];
}

export function ExpandedPlayer({
  player,
  onGoToArtist,
  onGoToAlbum,
  onClose,
  onToggleLike,
  isLiked = false,
  onAddToPlaylist,
  onFileInPlaylist,
  playlists,
  playlistPreviews,
  onDelete,
  onReview,
  onPrepare,
  onOpenEqualizer,
  onMoreLikeThis,
  onSearchLibrary,
  details,
  queueTools,
}) {
  const { currentSong, queue, queueIndex, playQueueItem } = player;
  const [libraryQuery, setLibraryQuery] = useState('');
  const routing = useHashRoute({ inner: true });
  const [lyricsOpen, setLyricsOpen] = useLayer('lyrics', routing);
  const [drawerOpen, setDrawerOpen] = useLayer('drawer', routing);
  const [sleeveOpen, setSleeveOpen] = useLayer('sleeve', routing);
  const [shelf, setShelf] = useState(null); // where the sleeve can go: null | dragging | open
  const [turnedSong, setTurnedSong] = useState(null); // the song whose sleeve shows its back, also when the next one starts
  const turned = sleeveOpen ? turnedSong || currentSong : null;
  const sleeveRef = useRef(null);
  const swappedRef = useRef(false); // a hand has just put this record on
  const stacked = useCompactLayout('(max-width: 960px)');
  const lyrics = useSongLyrics(currentSong);
  const room = useCoverColour(currentSong);
  const isOpen = Boolean(currentSong);
  useEffect(() => {
    if (!isOpen) return undefined;
    // The player is portalled so sibling dialogs can open above it. Only the
    // background surfaces become inert; the app's dialog layers stay usable.
    const surfaces = [...document.querySelectorAll('.sidebar, .main-view, .player-bar, .mobile-nav')];
    const previous = surfaces.map(element => element.inert);
    surfaces.forEach(element => { element.inert = true; });
    return () => surfaces.forEach((element, index) => { element.inert = previous[index]; });
  }, [isOpen]);
  const dialogRef = useDialogFocus(isOpen, onClose);
  useSwipeDown(dialogRef, isOpen, onClose);

  // The next record leaves its sleeve and lands on the platter.
  const songId = currentSong?.songKey || currentSong?.id || '';
  const lastSongRef = useRef(songId);
  useEffect(() => {
    const page = dialogRef.current, changed = lastSongRef.current && songId && lastSongRef.current !== songId && !swappedRef.current;
    swappedRef.current = false;
    lastSongRef.current = songId;
    if (!page || !changed || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const disc = page.querySelector('.sleeve__disc'), sleeve = page.querySelector('.sleeve__cover'), platter = page.querySelector('.turntable__vinyl-surface');
    const from = disc?.getBoundingClientRect(), to = platter?.getBoundingClientRect();
    if (!from?.width || !to) return undefined; // the sleeve is put away while the lyrics are open
    const moves = [sleeve.animate([{ translate: '0 -8%', opacity: 0 }, {}], { duration: 240, easing: 'ease-out' })];
    if (stacked) moves.push(platter.animate([{ translate: '0 -46%', scale: 1.1, opacity: 0 }, { opacity: 1, offset: 0.4 }, {}], { duration: 460, easing: 'cubic-bezier(.3,.7,.3,1)' }));
    else {
      const across = to.left + (to.width / 2) - from.left - (from.width / 2), down = to.top + (to.height / 2) - from.top - (from.height / 2);
      moves.push(disc.animate([{ visibility: 'visible' }, { visibility: 'visible', translate: `${across}px ${down}px`, scale: to.width / from.width }], { duration: 560, delay: 120, easing: 'cubic-bezier(.45,0,.2,1)', fill: 'backwards' }));
      moves.push(platter.animate([{ opacity: 0 }, { opacity: 0, offset: 0.97 }, { opacity: 1 }], 680));
    }
    return () => moves.forEach(move => move.cancel());
  }, [dialogRef, songId, stacked]);

  // Tapping empty space closes the player. The press has to start and end on the same bare spot, so dragging
  // the record, selecting text or shutting the settings menu never counts.
  const pressRef = useRef(null);
  const startPress = event => { pressRef.current = event.currentTarget.querySelector('.playback-settings[open]') ? null : event.target; };
  const closeFromEmpty = event => { if (event.target === pressRef.current && event.target.matches(EMPTY)) onClose(); };

  if (!currentSong) return null;

  const upNext = selectUpcomingQueueItems({ queue, queueIndex, currentSong });
  // A lifted record makes room for songs that can be played, as the Next and Previous keys do.
  const before = queue[player.previousIndex()], after = upNext.find(item => item.song.driveFileId);
  const closeSleeve = () => setSleeveOpen(false);
  const openLyrics = () => setLyricsOpen(!lyricsOpen);
  // On a phone these stand in the deck's own display, on a wide screen under the sleeve and the deck.
  const about = (
    <div className="expanded-player__song">
      <div className="expanded-player__info">
        <h2 id="expanded-player-title" className="expanded-player__title">{displayTrackTitle(currentSong.track)}</h2>
        <p className="expanded-player__artist"><a {...songLinkProps('artist', currentSong, onGoToArtist)}>{currentSong.artist}</a></p>
        {(currentSong.album || currentSong.year) && <p className="expanded-player__subtitle">{currentSong.album && <a {...songLinkProps('album', currentSong, onGoToAlbum)}>{currentSong.album}</a>}{currentSong.album && currentSong.year ? ' · ' : ''}{currentSong.year}</p>}
      </div>
      <SleeveTools song={currentSong} isLiked={isLiked} onLike={onToggleLike} shelf={shelf} onShelf={setShelf} />
    </div>
  );
  const time = <PlayerProgress player={player} />;

  return createPortal(
    <div
      ref={dialogRef}
      className="expanded-player"
      style={{ '--room': room }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="expanded-player-title"
      tabIndex={-1}
      onPointerDownCapture={startPress}
      onClick={closeFromEmpty}
    >
      <header className="expanded-player__header">
        <button type="button" data-dialog-autofocus className="icon-btn icon-btn--close" onClick={onClose} aria-label="Minimize player" title="Minimize player">
          <ChevronDown size={24} />
        </button>
        {onSearchLibrary && (
          <form className="expanded-player__search search-box" role="search" onSubmit={event => {
            event.preventDefault();
            onSearchLibrary(libraryQuery.trim());
            onClose();
          }}>
            <Search size={16} className="search-box__icon" />
            <input
              type="search"
              placeholder="Search your library"
              aria-label="Search library by song or artist"
              value={libraryQuery}
              onChange={event => setLibraryQuery(event.target.value)}
            />
          </form>
        )}
        <div className="expanded-player__tools">
          {onOpenEqualizer && (
            <button type="button" className="icon-btn" onClick={onOpenEqualizer} aria-label="Equalizer" title="Equalizer">
              <Sliders size={20} />
            </button>
          )}
          <PlaybackSettings player={player} />
          {onMoreLikeThis && (
            <button type="button" className="icon-btn" onClick={() => onMoreLikeThis(currentSong)} aria-label="Similar songs" title="Similar songs">
              <Sparkles size={20} />
            </button>
          )}
        </div>
      </header>

      <RecordDrawer pageRef={dialogRef} upNext={upNext} open={drawerOpen} onOpenChange={setDrawerOpen} onPlayItem={playQueueItem} player={player} tools={queueTools} />

      <div className={`expanded-player__body${lyricsOpen && !stacked ? ' is-reading' : ''}`} inert={drawerOpen}>
        <div className="expanded-player__cover">
          <RecordSleeve
            key={songId}
            coverRef={sleeveRef}
            isAway={Boolean(turned) && (turned.songKey || turned.id || '') === songId}
            song={currentSong}
            isLiked={isLiked}
            playlists={playlists}
            previews={playlistPreviews}
            shelf={shelf}
            onShelf={setShelf}
            onInfo={() => { setTurnedSong(currentSong); setSleeveOpen(true); }}
            onLike={onToggleLike}
            onFile={onFileInPlaylist}
            onNewPlaylist={onAddToPlaylist}
            onMarket={currentSong.driveFileId ? onReview : onPrepare}
            onBin={onDelete}
          />
          {!stacked && !lyricsOpen && about}
        </div>

        <div className="expanded-player__deck">
          <Turntable
            player={player}
            song={currentSong}
            artwork={<AsyncArtworkImage song={currentSong} alt="" className="turntable__art" size={500} priority />}
            lyrics={lyrics}
            lyricsOpen={lyricsOpen}
            onToggleLyrics={openLyrics}
            before={before && { song: before }}
            after={after}
            swappedRef={swappedRef}
            display={stacked ? state => <DeckPanel {...state} player={player} song={currentSong} lyrics={lyrics} open={lyricsOpen} onToggle={openLyrics} title={about} time={time} /> : null}
          />
          {!stacked && time}
        </div>

        {!stacked && lyricsOpen && <div className="expanded-player__words">{about}<div className="expanded-player__lyrics"><LyricsPanel player={player} song={currentSong} /></div></div>}
        <NextRecords upNext={upNext} onOpen={() => setDrawerOpen(true)} />
      </div>
      {turned && <SleeveBack song={turned} sleeveRef={sleeveRef} onClose={closeSleeve} {...details} />}
    </div>,
    document.body,
  );
}

function PlayerProgress({ player }) {
  const { progress, duration } = usePlaybackProgress(player);
  const bestPartAt = useBestPartStart(player.currentSong, duration);
  return (
    <div className="expanded-progress">
      <ProgressSlider key={player.currentSongKey} player={player} progress={progress} />
      <div className="expanded-progress__times">
        <span className="time-label">{formatTime((progress / 100) * duration)}</span>
        {bestPartAt != null && duration > 0 && (
          <button type="button" className="best-part-btn" onClick={() => player.seek((bestPartAt / duration) * 100)} title="Jump to the most replayed part">
            <Flame size={15} /> Best part at {formatTime(bestPartAt)}
          </button>
        )}
        <span className="time-label">{formatTime(duration)}</span>
      </div>
    </div>
  );
}
