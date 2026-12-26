import { StrictMode } from 'react';
import { Component } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { getDriveAppBaseUrl, getDriveStreamWorkerUrl } from './services/driveStream.js';
import { isFramed } from './services/frameGuard.js';

(() => {
  try {
    const saved = localStorage.getItem('sisic_theme');
    const theme = saved === 'light' || saved === 'dark' ? saved : 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0e1713' : '#e9efe6');
  } catch (e) {
    console.warn('Initial theme application failed:', e);
  }
})();

// What changed while nobody was looking (a new song, its cover and colours) is simply there on return. A hidden page
// draws nothing, so without this every fade would start only once the app is opened again.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  for (const move of document.getAnimations()) if (move.effect.getComputedTiming().endTime < Infinity) move.finish();
});

if ('serviceWorker' in navigator) {
  const appBase = getDriveAppBaseUrl(import.meta.env.BASE_URL || './', window.location.href);
  const workerUrl = getDriveStreamWorkerUrl(import.meta.env.BASE_URL || './', window.location.href);
  navigator.serviceWorker.register(workerUrl, { scope: appBase.pathname })
    .then(registration => registration.update())
    .catch(error => console.warn('Drive stream worker registration failed:', error));

  // A home-screen app is usually resumed rather than reopened, so look for a new deploy on
  // return and reload into it unless music is playing (the queue is saved on pagehide).
  let checkingDeploy = false;
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || checkingDeploy) return;
    if (navigator.mediaSession?.playbackState === 'playing') return;
    const running = document.querySelector('script[type="module"][src]')?.getAttribute('src');
    if (!running) return;
    checkingDeploy = true;
    try {
      const response = await fetch(new URL('./index.html', appBase), { cache: 'no-store' });
      if (response.ok && !(await response.text()).includes(running)) window.location.reload();
    } catch { /* offline: keep the running copy */ } finally {
      checkingDeploy = false;
    }
  });
}

class RootErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('App crashed:', error, info);
  }

  render() {
    if (this.state.error) {
      const rawMessage = String(this.state.error?.message || '');
      const isChunkError = /Failed to fetch dynamically imported module|ChunkLoadError|Importing a module script failed/i.test(rawMessage);
      return (
        <main className="root-error" role="alert">
          <h1>Sisic Music could not start</h1>
          <p>
            {isChunkError
              ? 'A newer version of Sisic Music was deployed or your connection dropped while loading this view. Reload to continue.'
              : (rawMessage || 'A browser error stopped the app from loading.')}
          </p>
          <button type="button" className="root-error__reload" onClick={() => window.location.reload()}>
            Reload Sisic Music
          </button>
        </main>
      );
    }

    return this.props.children;
  }
}

const framedInProduction = !import.meta.env.DEV && isFramed();

createRoot(document.getElementById('root')).render(
  framedInProduction ? (
    <main className="root-error" role="alert">
      <h1>Sisic Music can't run inside another page</h1>
      <p>For your account's safety, open it in its own tab.</p>
      <a className="root-error__reload" href={window.location.href} target="_blank" rel="noopener noreferrer">
        Open Sisic Music
      </a>
    </main>
  ) : (
    <StrictMode>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </StrictMode>
  ),
);
