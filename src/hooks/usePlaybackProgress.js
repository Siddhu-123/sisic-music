import { useSyncExternalStore } from 'react';

export function usePlaybackProgress(player) {
  const store = player.progressStore;
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
