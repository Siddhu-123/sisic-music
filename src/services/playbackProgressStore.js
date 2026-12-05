const EMPTY_PROGRESS = Object.freeze({ progress: 0, duration: 0, buffered: 0 });

export function createPlaybackProgressStore(initial = EMPTY_PROGRESS) {
  let snapshot = { ...EMPTY_PROGRESS, ...initial };
  const listeners = new Set();
  return {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    update(patch) {
      const next = { ...snapshot, ...patch };
      if (Object.keys(EMPTY_PROGRESS).every(key => Object.is(snapshot[key], next[key]))) return;
      snapshot = next;
      listeners.forEach(listener => listener());
    },
  };
}
