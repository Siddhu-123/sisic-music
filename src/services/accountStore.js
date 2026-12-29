// Which Google account the data kept in this browser belongs to. Every account has its own database, caches and keys,
// so one person's playlists, plays and unsent changes are never shown to, or sent as, the next person who signs in.
// The first account keeps the names used before accounts were told apart; the others get their account behind the name.
const ACCOUNT_KEY = 'sisic_account';         // whose data is open now
const FIRST_KEY = 'sisic_first_account';     // whose data has the plain names; '?' = nobody known
const SIGNED_OUT_KEY = 'sisic_signed_out';   // signed out on purpose: the library stays shut until someone signs in
const SESSION_KEY = 'sisic_session';         // one name for all tabs, new at every sign-out and change of account
const NO_ACCOUNT = 'none';                   // a session that cannot say whose it is

const get = key => { try { return globalThis.localStorage?.getItem(key) || ''; } catch { return ''; } };
const set = (key, value) => {
  try { if (value) globalThis.localStorage?.setItem(key, value); else globalThis.localStorage?.removeItem(key); } catch { /* storage is off: nothing is kept either */ }
};

// Read once: the open database and caches do not change under a running page. A page that has to change accounts reloads.
let account, ownSuffix, signedInBefore, ownSession = '';
/** Reads the stores as a newly opened page does. */
export function openAccountStore() {
  account = get(ACCOUNT_KEY);
  ownSuffix = account && account !== get(FIRST_KEY) ? account : '';
  signedInBefore = get('sisic_drive_authorized') === 'true';
}
openAccountStore();

export const currentAccount = () => account;

/** Which signing-in a token belongs to, so one asked for before a sign-out is told from one asked for after it. */
export function sessionName() {
  const kept = get(SESSION_KEY) || ownSession;
  if (kept) return kept;
  startSession();
  return ownSession;
}
function startSession() {
  ownSession = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  set(SESSION_KEY, ownSession);
}
/** The name of a database, cache or storage key that belongs to one person. */
export const forAccount = name => (ownSuffix ? `${name}:${ownSuffix}` : name);

/** Local storage with every name kept apart by account. Null where the browser has none. */
export function accountStorage() {
  try {
    const storage = globalThis.localStorage;
    return storage ? {
      getItem: key => storage.getItem(forAccount(key)),
      setItem: (key, value) => storage.setItem(forAccount(key), value),
      removeItem: key => storage.removeItem(forAccount(key)),
    } : null;
  } catch { return null; }
}

/**
 * The database keeps the name of its own owner, because two tabs can ask at one moment whether it is still nobody's.
 * `decide(owner, isEmpty)` gives the owner from now on; reading, deciding and writing it is one step there.
 */
let settleOwner = async decide => decide('', false);
export const setOwnerStore = settle => { settleOwner = settle; };

/**
 * Called with the account each answer from the sign-in server names. True: this page already shows that account's data.
 * False: it does not, and is being opened again with the right data; nothing more may be shown, saved or sent.
 */
export async function enterAccount(named, { reload = () => globalThis.location?.reload() } = {}) {
  if (named === undefined) return true; // a server from before accounts were told apart
  const next = named || (account ? NO_ACCOUNT : '');
  if (next === account) return true;
  let first = get(FIRST_KEY);
  if (!account && (!first || first === '?' || first === next)) {
    // Data from before accounts were told apart is this person's only if they never left; otherwise it stays shut away.
    const neverLeft = !first && signedInBefore;
    const owner = await settleOwner((known, isEmpty) => {
      if (known && known !== '?') return known;
      return first === next || isEmpty || (neverLeft && !known) ? next : '?';
    }).catch(() => '?');
    if (owner === next) {
      account = next;
      set(FIRST_KEY, next);
      set(ACCOUNT_KEY, next);
      return true;
    }
    first = get(FIRST_KEY); // another tab may have written it meanwhile
    if (owner !== '?') { first = owner; set(FIRST_KEY, owner); }
  }
  if (!first) set(FIRST_KEY, '?');
  if (get(ACCOUNT_KEY) !== next) startSession(); // unless another tab has changed over already
  set(ACCOUNT_KEY, next);
  if (get(ACCOUNT_KEY) === next) reload(); // otherwise the new page would be no wiser, and open itself for ever
  return false;
}

export const isSignedOut = () => get(SIGNED_OUT_KEY) === '1';
export function rememberSignedOut(on) {
  if (on) startSession();
  set(SIGNED_OUT_KEY, on ? '1' : '');
}

/**
 * After a sign-out, and before Google asks who is signing in: it may be someone else from here on. Only a session that
 * goes on unbroken shows whose the data from before accounts were told apart is.
 */
export function noteAnyoneMayComeNext() {
  signedInBefore = false;
  if (!account && !get(FIRST_KEY)) set(FIRST_KEY, '?');
}

/** Tells this tab what another one did: 'signed-out', 'signed-in', or 'account' (changed). */
export function onAccountChange(listener) {
  const heard = event => {
    if (event.key === SIGNED_OUT_KEY) listener(event.newValue === '1' ? 'signed-out' : 'signed-in');
    else if (event.key === ACCOUNT_KEY && (event.newValue || '') !== account) listener('account');
  };
  globalThis.addEventListener?.('storage', heard);
  return () => globalThis.removeEventListener?.('storage', heard);
}
