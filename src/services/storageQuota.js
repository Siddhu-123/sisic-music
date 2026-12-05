export const QUOTA_EXCEEDED_MESSAGE = 'Browser storage is full. Free up device space or clear cached data, then try again.';
export const STORAGE_QUOTA_EVENT = 'sisic:storage-quota-exceeded';

export function isQuotaExceededError(error) {
  let current = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const name = String(current.name || '');
    const code = Number(current.code);
    const message = String(current.message || '');
    if (
      name === 'QuotaExceededError'
      || name === 'NS_ERROR_DOM_QUOTA_REACHED'
      || code === 22
      || code === 1014
      || /quota\s*exceeded|exceeded\s+the\s+quota|storage\s*(is\s*)?full/i.test(message)
    ) {
      return true;
    }
    current = current.inner || current.cause || null;
  }
  return false;
}

export function formatStorageError(error, fallback = 'Unknown browser storage error.') {
  if (isQuotaExceededError(error)) {
    return QUOTA_EXCEEDED_MESSAGE;
  }
  return error instanceof Error ? error.message : String(error || fallback);
}

export function notifyStorageQuotaExceeded(error) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(STORAGE_QUOTA_EVENT, {
      detail: { message: QUOTA_EXCEEDED_MESSAGE, error },
    }));
  } catch {
    // Ignore environments without CustomEvent support.
  }
}

export async function runWithQuotaGuard(operation) {
  try {
    return await operation();
  } catch (error) {
    if (isQuotaExceededError(error)) {
      notifyStorageQuotaExceeded(error);
      throw Object.assign(new Error(QUOTA_EXCEEDED_MESSAGE), {
        name: 'QuotaExceededError',
        isQuotaExceeded: true,
        cause: error,
      });
    }
    throw error;
  }
}
