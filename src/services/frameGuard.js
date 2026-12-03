/**
 * GitHub Pages cannot send X-Frame-Options or CSP frame-ancestors, so the app refuses to run
 * when another page has framed it (clickjacking: invisible Sisic controls under a decoy page).
 * Comparing window.top with window.self is allowed even across origins.
 */
export function isFramed(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false;
  try {
    return win.top !== win.self;
  } catch {
    // Some browsers throw on cross-origin window.top access: treat that as framed.
    return true;
  }
}
