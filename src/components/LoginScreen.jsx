import { ExternalLink } from 'lucide-react';
import { SisicMark } from './SisicMark.jsx';

const CONFIG_LABELS = {
  VITE_GOOGLE_CLIENT_ID: 'client ID',
  VITE_DRIVE_FOLDER_ID: 'Drive folder ID',
  VITE_SPOTIFY_JSON_FILE_ID: 'library JSON file ID',
};

export function LoginScreen({ onLogin, error, busy = false, setupStatus = {} }) {
  const missing = setupStatus.missing || [];
  const missingLabels = missing.map(key => CONFIG_LABELS[key] || key);
  const buildStepCopy = missingLabels.length > 0
    ? `Build the site with the missing configuration: ${missingLabels.join(', ')}.`
    : 'All required build variables (client ID, Drive folder ID, and library JSON file ID) are configured.';
  return (
    <div className="login-screen">
      <div className="login-record" aria-hidden="true">
        <svg viewBox="0 0 600 600">
          <circle cx="300" cy="300" r="300" fill="#0b120f" />
          {[284, 268, 252, 236, 220, 204, 188, 172, 156, 140].map(r => <circle key={r} cx="300" cy="300" r={r} fill="none" stroke="#1d2a24" strokeWidth="2" />)}
          <circle cx="300" cy="300" r="112" fill="#f5b52e" />
          <path d="M338 270A38 27 0 0 0 300 245a27 27 0 0 0 0 54a27 27 0 0 1 0 54a38 27 0 0 1-38-24" fill="none" stroke="#12201a" strokeWidth="20" strokeLinecap="round" />
          <circle cx="300" cy="300" r="7" fill="#e9efe6" />
        </svg>
      </div>
      <main className="login-card">
        <SisicMark size={44} />
        <h1>Your music, on every device you own.</h1>
        <p className="login-sub">Sisic plays the library in your Google Drive. Nothing is stored anywhere else.</p>
        <button type="button" className="btn-primary login-btn" onClick={onLogin} disabled={busy}>
          {busy ? 'Connecting…' : 'Sign in with Google'}
        </button>
        {error && <p className="login-error" role="alert">{error}</p>}
        {missing.length > 0 && (
          <details className="setup-card" open>
            <summary>First-time setup</summary>
            <p>
              {setupStatus.hasOptionHAuth
                ? 'Your Google sign-in is kept encrypted on this site’s own server. Your music stays private in your Drive.'
                : 'This site hosts the interface only. Your music stays private in your Google Drive.'}
            </p>
            <ol className="setup-card__steps">
              <li>Create a Google Cloud OAuth web client and enable the Google Drive API.</li>
              <li>{setupStatus.hasOptionHAuth
                ? 'Add this site’s /api/auth/callback URL as an authorized OAuth redirect URI and set CLIENT_ID, CLIENT_SECRET, and AUTH_ENC_KEY secrets in Cloudflare Pages.'
                : 'Add this GitHub Pages address as an authorized JavaScript origin.'}</li>
              <li>{buildStepCopy}</li>
            </ol>
            <div className="setup-card__links">
              <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer">
                Google Cloud credentials <ExternalLink size={13} />
              </a>
              <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noreferrer">
                Enable Drive API <ExternalLink size={13} />
              </a>
            </div>
            <p className="setup-card__missing">Missing from this build: {missing.join(', ')}</p>
          </details>
        )}
      </main>
    </div>
  );
}
