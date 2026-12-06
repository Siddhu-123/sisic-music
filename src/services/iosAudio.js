// iPhone/iPad audio policy helpers. iOS suspends Web Audio graphs on the lock screen and pauses
// home-screen apps it does not see as playback apps, so the player keeps a native media path there.

export function isIOSDevice(nav = globalThis.navigator) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  return /iPhone|iPad|iPod/.test(ua) || (nav.platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1);
}

export function isStandaloneApp(win = globalThis.window) {
  if (!win) return false;
  return Boolean(win.navigator?.standalone) || Boolean(win.matchMedia?.('(display-mode: standalone)')?.matches);
}

// Declares the page a music player (WebKit's Audio Session API), so iOS keeps playing when locked.
export function declarePlaybackAudioSession(nav = globalThis.navigator) {
  const session = nav?.audioSession;
  if (!session) return false;
  try {
    if (session.type !== 'playback') session.type = 'playback';
    return session.type === 'playback';
  } catch {
    return false;
  }
}
