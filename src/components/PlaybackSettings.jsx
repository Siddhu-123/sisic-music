import { useEffect, useId, useRef } from 'react';
import { Settings, Timer } from 'lucide-react';
import { REVERB_PRESETS } from '../services/reverbMath.js';

export function PlaybackSettings({ player }) {
  const timer = player.sleepTimer;
  const sleepLabel = timer?.mode === 'track' ? 'End of track' : timer ? `${Math.ceil(player.sleepRemaining / 60)} min left` : 'Off';
  // The bar and the open player each show these settings, so ids must not repeat.
  const id = useId();
  const ref = useRef(null);
  useEffect(() => {
    const close = event => { if (ref.current?.open && !ref.current.contains(event.target)) ref.current.open = false; };
    const leave = () => { if (ref.current?.open) ref.current.open = false; };
    document.addEventListener('pointerdown', close);
    window.addEventListener('hashchange', leave);
    return () => { document.removeEventListener('pointerdown', close); window.removeEventListener('hashchange', leave); };
  }, []);
  return <details ref={ref} className="playback-settings" onKeyDown={event => {
    if (event.key !== 'Escape' || !ref.current?.open) return;
    event.stopPropagation();
    ref.current.open = false;
    ref.current.querySelector('summary')?.focus();
  }}>
    <summary className={`icon-btn ${timer ? 'icon-btn--active' : ''}`} aria-label="Playback settings" title="Playback settings">
      {timer ? <Timer size={17} /> : <Settings size={18} />}
    </summary>
    <div className="playback-settings__panel">
      <h3>Playback</h3>
      <label htmlFor={`${id}-crossfade`}>Crossfade <span>{player.crossfadeSeconds ? `${player.crossfadeSeconds}s` : 'Off'}</span></label>
      <input id={`${id}-crossfade`} aria-label="Crossfade seconds" type="range" min="0" max="12" step="1"
        value={player.crossfadeSeconds} onChange={e => player.setCrossfade(Number(e.target.value))} />
      <p>Blends the end of a song into the next one.</p>
      <label className="playback-settings__toggle" htmlFor={`${id}-loudness-levelling`}>
        <span><strong>Even loudness</strong><small>Plays every song at about the same volume.</small></span>
        <input id={`${id}-loudness-levelling`} aria-label="Even loudness" type="checkbox" checked={player.loudnessLevelling !== false} onChange={event => player.setLoudnessLevelling(event.target.checked)} />
      </label>
      <label className="playback-settings__toggle" htmlFor={`${id}-dj-mode`}>
        <span><strong>Adaptive DJ</strong><small>Picks the next song to fit this one and your skips.</small></span>
        <input id={`${id}-dj-mode`} aria-label="Adaptive DJ mode" type="checkbox" checked={player.djModeEnabled} onChange={event => player.setDjModeEnabled(event.target.checked)} />
      </label>
      {player.djModeEnabled && <p>{player.djPlan
        ? `Up next: ${player.djPlan.candidateTitle || 'DJ recommendation'}${player.djPlan.fallback ? '' : ' (smooth match)'}`
        : player.djPrediction?.samples >= 4 ? 'Listening for the right moment.' : 'Learning from your listening history.'}</p>}
      <label className="playback-settings__toggle" htmlFor={`${id}-dj-voice`}>
        <span><strong>DJ voice</strong><small>Speaks between songs.</small></span>
        <input id={`${id}-dj-voice`} aria-label="DJ voice" type="checkbox" checked={player.djVoiceEnabled} onChange={event => player.setDjVoiceEnabled(event.target.checked)} />
      </label>
      <label htmlFor={`${id}-reverb-preset`}>Reverb <span>{REVERB_PRESETS[player.reverbPreset]?.label || 'Off'}</span></label>
      <select id={`${id}-reverb-preset`} aria-label="Reverb" value={player.reverbPreset || 'off'} onChange={e => player.setReverbPreset(e.target.value)}>
        {Object.entries(REVERB_PRESETS).map(([key, preset]) => <option key={key} value={key}>{preset.label}</option>)}
      </select>
      <label htmlFor={`${id}-sleep-timer`}>Sleep timer <span>{sleepLabel}</span></label>
      <select id={`${id}-sleep-timer`} aria-label="Sleep timer" value={timer?.mode === 'track' ? 'track' : timer ? 'active' : 'off'} onChange={e => player.setSleepTimer(e.target.value)}>
        <option value="off">Off</option>
        {timer?.mode === 'time' && <option value="active">{sleepLabel}</option>}
        <option value="track">At end of this track</option>
        {[5, 15, 30, 45, 60, 90].map(minutes => <option key={minutes} value={minutes}>{minutes} minutes</option>)}
      </select>
      <small className="playback-settings__keys">Keys: space to play or pause, ← → to seek, M to mute</small>
    </div>
  </details>;
}
