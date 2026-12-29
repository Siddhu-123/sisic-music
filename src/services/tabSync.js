import { forAccount } from './accountStore.js';

const CHANNEL_NAME = 'sisic:tab-sync';

function createTabId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const TAB_INSTANCE_ID = createTabId();

let sharedChannel = null;

function getChannel() {
  if (sharedChannel) return sharedChannel;
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    sharedChannel = new BroadcastChannel(forAccount(CHANNEL_NAME));
    // Node (tests, SSR) keeps the process alive while a channel is open; browsers have no unref.
    sharedChannel.unref?.();
    return sharedChannel;
  } catch {
    return null;
  }
}

export function broadcastTabMessage(type, payload = null, { channel = getChannel(), senderId = TAB_INSTANCE_ID } = {}) {
  if (!type || !channel || typeof channel.postMessage !== 'function') return false;
  try {
    channel.postMessage({ type, payload, senderId, sentAt: Date.now() });
    return true;
  } catch {
    return false;
  }
}

export function subscribeTabMessages(handler, { channel = getChannel(), senderId = TAB_INSTANCE_ID } = {}) {
  if (typeof handler !== 'function' || !channel || typeof channel.addEventListener !== 'function') {
    return () => {};
  }
  const onMessage = event => {
    const data = event?.data;
    if (!data || typeof data.type !== 'string' || data.senderId === senderId) return;
    handler(data);
  };
  channel.addEventListener('message', onMessage);
  return () => {
    channel.removeEventListener('message', onMessage);
  };
}

export function subscribeStorageKey(key, handler, targetWindow = typeof window !== 'undefined' ? window : null) {
  if (!key || typeof handler !== 'function' || !targetWindow || typeof targetWindow.addEventListener !== 'function') {
    return () => {};
  }
  const onStorage = event => {
    if (event?.key !== key) return;
    handler(event.newValue, event);
  };
  targetWindow.addEventListener('storage', onStorage);
  return () => {
    targetWindow.removeEventListener('storage', onStorage);
  };
}
