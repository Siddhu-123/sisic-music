import { ConfirmDialog } from './ConfirmDialog.jsx';
import { quoted } from '../utils/format.js';

export function DeletePlaylistModal({ playlist, onClose, onConfirm, isDeleting = false, error = '' }) {
  return (
    <ConfirmDialog
      danger
      title={`Delete ${quoted(playlist.name)}?`}
      message="The playlist goes for good. Its songs stay in your library."
      action={isDeleting ? 'Deleting…' : 'Delete playlist'}
      busy={isDeleting}
      error={error}
      onConfirm={() => onConfirm(playlist)}
      onClose={onClose}
    />
  );
}
