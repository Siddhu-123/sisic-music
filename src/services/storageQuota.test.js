import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUOTA_EXCEEDED_MESSAGE,
  formatStorageError,
  isQuotaExceededError,
  runWithQuotaGuard,
} from './storageQuota.js';

test('isQuotaExceededError detects DOMException, Dexie inner errors, and legacy codes', () => {
  assert.equal(isQuotaExceededError(Object.assign(new Error('disk full'), { name: 'QuotaExceededError' })), true);
  assert.equal(isQuotaExceededError({ name: 'DatabaseClosedError', inner: { name: 'QuotaExceededError' } }), true);
  assert.equal(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }), true);
  assert.equal(isQuotaExceededError({ code: 22 }), true);
  assert.equal(isQuotaExceededError(new Error('Transaction failed: exceeded the quota')), true);
  assert.equal(isQuotaExceededError(new Error('Network timeout')), false);
});

test('formatStorageError returns friendly message for quota errors and preserves other errors', () => {
  assert.equal(
    formatStorageError(Object.assign(new Error('raw quota'), { name: 'QuotaExceededError' })),
    QUOTA_EXCEEDED_MESSAGE,
  );
  assert.equal(formatStorageError(new Error('Drive API 503')), 'Drive API 503');
  assert.equal(formatStorageError('', 'Fallback error'), 'Fallback error');
});

test('runWithQuotaGuard normalizes QuotaExceededError and rethrows other errors unchanged', async () => {
  await assert.rejects(
    () => runWithQuotaGuard(async () => {
      throw Object.assign(new Error('raw'), { name: 'QuotaExceededError' });
    }),
    err => err.name === 'QuotaExceededError' && err.isQuotaExceeded === true && err.message === QUOTA_EXCEEDED_MESSAGE,
  );

  const original = new Error('permission denied');
  await assert.rejects(
    () => runWithQuotaGuard(async () => { throw original; }),
    err => err === original,
  );
});
