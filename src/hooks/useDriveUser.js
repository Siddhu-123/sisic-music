import { useEffect, useSyncExternalStore } from 'react';
import { driveService } from '../services/GoogleDriveService.js';

const subscribe = listener => driveService.subscribeDriveUser(listener);
const getSnapshot = () => driveService.driveUserState;

export function useDriveUser() {
  const { user, tokenVersion } = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (tokenVersion) void driveService.getCurrentDriveUser();
  }, [tokenVersion]);
  return user;
}
