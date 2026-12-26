import { useEffect, useState } from 'react';
import { getOfflineState, getOfflineStorageSummary, isOffline, offlineStateAfterError, offlineStatusDetails, sameOfflineState, subscribeOffline, toggleOfflineAction } from '../services/offlineService.js';

/** Whether a song is kept on this device, and the way to change that. */
export function useOfflineSong(song) {
  const [state, setState] = useState(() => getOfflineState(song));
  const [summary, setSummary] = useState(null);
  useEffect(() => {
    let active = true;
    const apply = () => {
      const next = getOfflineState(song);
      if (active) setState(prev => (sameOfflineState(prev, next) ? prev : next));
      return next;
    };
    const refreshSummary = () => {
      if (!song?.driveFileId || song?.isDeleted) return;
      getOfflineStorageSummary().then(found => {
        if (active) setSummary(found);
      }).catch(() => {});
    };
    const refresh = (changedFileId = '', revalidateSaved = false) => {
      if (!changedFileId || changedFileId === song?.driveFileId) {
        const next = apply();
        if ((next.status === 'idle' || (revalidateSaved && next.status === 'saved')) && song?.driveFileId) {
          isOffline(song).then(() => { if (active) apply(); }).catch(() => {});
        }
        if (next.status !== 'saving') refreshSummary();
      } else {
        refreshSummary();
      }
    };
    refresh('', true);
    const unsubscribe = subscribeOffline(changedFileId => refresh(changedFileId, true));
    return () => { active = false; unsubscribe(); };
  }, [song]);
  const toggle = async () => {
    try {
      await toggleOfflineAction(song, state.status);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const next = offlineStateAfterError(song, error);
      setState(prev => (sameOfflineState(prev, next) ? prev : next));
    }
  };
  return { state, summary, toggle, ui: offlineStatusDetails(state) };
}
