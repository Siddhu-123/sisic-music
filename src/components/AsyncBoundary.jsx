import { Component, Fragment } from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { DialogHeader } from './Dialog.jsx';
import { closeOutside, useDialogFocus } from '../hooks/useDialogFocus.js';
import { forgetFailedLoads, isChunkLoadError } from '../utils/lazyWithRetry.js';

function RecoveryCard({ label, variant, title, description, onDismiss, onReload, onRetry }) {
  const dialogRef = useDialogFocus(variant === 'modal', onDismiss, { canClose: Boolean(onDismiss) });
  return (
    <section
      ref={dialogRef}
      tabIndex={-1}
      className={`async-boundary${variant === 'modal' ? ' modal-content' : ''}`}
      role={variant === 'modal' ? 'dialog' : 'alert'}
      aria-modal={variant === 'modal' ? 'true' : undefined}
      aria-label={title}
    >
      <DialogHeader title={title} onClose={onDismiss} closes={label} />
      <p className="async-boundary__message">{description}</p>
      <div className="modal-footer">
        <button type="button" className="panel-action-btn" onClick={onRetry} data-dialog-autofocus><RotateCcw size={16} /> Try again</button>
        <button type="button" className="btn-primary" onClick={onReload}><RefreshCw size={16} /> Reload app</button>
      </div>
    </section>
  );
}

/**
 * Scoped error boundary for lazily-loaded views and modals so stale deployment
 * chunks or localized render failures recover cleanly without crashing the open app.
 */
export class AsyncBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, retryKey: 0 };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(`AsyncBoundary (${this.props.label || 'view'}) caught error:`, error, info);
  }

  handleRetry = () => {
    forgetFailedLoads();
    this.setState(prev => ({ error: null, retryKey: prev.retryKey + 1 }));
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    const { error, retryKey } = this.state;
    const { label = 'this view', variant = 'inline', onDismiss, children } = this.props;

    if (!error) {
      return <Fragment key={retryKey}>{children}</Fragment>;
    }

    const chunkUpdate = isChunkLoadError(error);
    const title = chunkUpdate ? 'Update available' : `Could not open ${label}`;
    const description = chunkUpdate
      ? `Sisic Music was updated while this tab stayed open, so ${label} needs a quick reload.`
      : (error?.message || `Something went wrong while loading ${label}.`);

    const card = <RecoveryCard label={label} variant={variant} title={title} description={description} onDismiss={onDismiss} onReload={this.handleReload} onRetry={this.handleRetry} />;

    if (variant === 'modal') {
      return (
        <div className="modal-backdrop" onMouseDown={closeOutside(onDismiss)}>
          {card}
        </div>
      );
    }

    return card;
  }
}
