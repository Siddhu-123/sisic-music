import { ArrowDownToLine, CloudDownload, Copy, Disc3, Heart, Info, ListEnd, ListMinus, ListPlus, ListStart, Pencil, Play, SearchCheck, Sparkles, Trash2, Undo2, UserRound, X } from 'lucide-react';

/** One picture for each thing that can be done with a song, by the slot names of `allSongActions`. */
export const SONG_ICONS = {
  play: Play, next: ListStart, queue: ListEnd, playlist: ListPlus, 'playlist-remove': ListMinus, like: Heart, similar: Sparkles, info: Info, artist: UserRound, album: Disc3,
  download: CloudDownload, offline: ArrowDownToLine, duplicate: Copy, restore: Undo2, review: SearchCheck, delete: Trash2,
  edit: Pencil, 'offline-cancel': X,
};
