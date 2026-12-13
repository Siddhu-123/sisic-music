import { ExternalLink } from 'lucide-react';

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
      <div className="login-glow" />
      <div className="login-card">
        <div className="login-logo">
          <span className="login-logo__icon">♪</span>
        </div>
        <h1 className="login-title">Sisic Music</h1>
        <p className="login-sub">Your music. Everywhere. Streamed when you need it.</p>
        <button className="btn-primary login-btn" onClick={onLogin} disabled={busy}>
          {busy ? 'Connecting…' : 'Sign in with Google'}
        </button>
        {error && <p className="login-error" role="alert">{error}</p>}
        {missing.length > 0 && (
          <div className={`setup-card ${missing.length ? 'setup-card--needs-config' : 'setup-card--ready'}`}>
            <div className="setup-card__heading">
              <div>
                <span className="setup-card__eyebrow">First-time setup</span>
                <h2>{missing.length ? 'Connect your own Drive library' : 'Your site is configured'}</h2>
              </div>
              <span className="setup-card__status">
                {missing.length ? 'Needs setup' : 'Ready'}
              </span>
            </div>
            <p className="setup-card__copy">
              {setupStatus.hasOptionHAuth
                ? 'This Cloudflare Pages app keeps your Google Drive credentials sealed server-side in a D1 AEAD vault behind an HttpOnly cookie. Your music stays private in your Drive.'
                : 'GitHub Pages hosts the interface only. Your music stays private in your Google Drive and is accessed after you authorize this site.'}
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
            <p className="setup-card__permissions"><strong>Session mode:</strong> {setupStatus.hasOptionHAuth ? 'Same-origin D1 Encrypted Session Vault + HttpOnly cookie active — stays signed in across reloads, PWAs, and multi-day wakes.' : setupStatus.hasAuthWorker ? 'Cloudflare Auth Relay active — background token refresh keeps you logged in across refreshes.' : 'Client-only session — tokens expire after 1 hour.'}</p>
            <p className="setup-card__automation"><strong>Automated:</strong> Google sign-in, Drive authorization, library sync, and Mac-worker source preparation. <strong>One-time manual step:</strong> Google Cloud OAuth and build variables.</p>
            {missing.length > 0 && <p className="setup-card__missing">Missing from this build: {missing.join(', ')}</p>}
          </div>
        )}
        <p className="login-hint">Connect to your Google Drive music library</p>
      </div>
    </div>
  );
}
