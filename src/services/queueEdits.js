import { countOf, quotedSong } from '../utils/format.js';

/** Taking songs out of the queue, each with a way back. */
export function queueEdits({ queue, getQueueSnapshot, restoreQueueSnapshot, removeFromQueue, clearQueue, clearUpcoming }, addToast) {
  const offerUndo = (message, snapshot) => {
    if (snapshot) addToast?.(message, { duration: 6500, actionLabel: 'Undo', onAction: () => restoreQueueSnapshot?.(snapshot) });
  };
  return {
    /** `song`: the one that was seen at `index`. The queue may have moved since. */
    remove(index, song) {
      const snapshot = getQueueSnapshot?.();
      if (removeFromQueue(index, song)) offerUndo(`Removed ${quotedSong(song)} from the queue`, snapshot);
    },
    clear() {
      if (!queue.length) return;
      const snapshot = getQueueSnapshot?.();
      clearQueue();
      offerUndo(`Queue cleared, ${countOf(queue.length, 'song')}`, snapshot);
    },
    clearNext() {
      const snapshot = getQueueSnapshot?.();
      if (clearUpcoming()) offerUndo('Up next cleared', snapshot);
    },
  };
}
