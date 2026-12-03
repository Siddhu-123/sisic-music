

export function SyncBanner({ isSyncing, syncStatus, error, onSync, actionLabel, onAction, actionDisabled = false }) {
  if (!syncStatus && !isSyncing) return null;
  return (
    <div
      className={`sync-banner ${isSyncing ? 'sync-banner--loading' : ''} ${error ? 'sync-banner--error' : ''}`}
    >
      {isSyncing && <div className="spinner" />}
      <span role={error ? 'alert' : 'status'}>{syncStatus}</span>
      {!isSyncing && actionLabel && onAction && (
        <button type="button" className="sync-refresh-btn" onClick={onAction} disabled={actionDisabled}>{actionDisabled ? 'Connecting…' : actionLabel}</button>
      )}
      {!isSyncing && !error && !actionLabel && (
        <button type="button" className="sync-refresh-btn" onClick={onSync}>Sync again</button>
      )}
    </div>
  );
}
