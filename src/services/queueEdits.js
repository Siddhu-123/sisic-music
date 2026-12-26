import { displayTrackTitle } from './titleClean.js';

/** Taking songs out of the queue, each with a way back. */
export function queueEdits({ queue, getQueueSnapshot, restoreQueueSnapshot, removeFromQueue, clearQueue, clearUpcoming }, addToast) {
  const offerUndo = (message, snapshot) => {
    if (snapshot) addToast?.(message, { duration: 6500, actionLabel: 'Undo', onAction: () => restoreQueueSnapshot?.(snapshot) });
  };
  return {
    remove(index) {
      const snapshot = getQueueSnapshot?.(), title = displayTrackTitle(queue[index]?.track) || 'track';
      if (removeFromQueue(index)) offerUndo(`Removed "${title}" from queue`, snapshot);
    },
    clear() {
      if (!queue.length) return;
      const snapshot = getQueueSnapshot?.();
      clearQueue();
      offerUndo(`Queue cleared, ${queue.length.toLocaleString()} ${queue.length === 1 ? 'song' : 'songs'}`, snapshot);
    },
    clearNext() {
      const snapshot = getQueueSnapshot?.();
      if (clearUpcoming()) offerUndo('Up next cleared', snapshot);
    },
  };
}
