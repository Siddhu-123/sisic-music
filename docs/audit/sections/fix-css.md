# CSS Consistency Pass — Fix Report

Preserved the owner's Obsidian Fusion aesthetic (`fusion-base`, commit `6adb4dd`) across dark and light themes while consolidating duplicate CSS blocks, replacing hardcoded colors/radii/fonts/shadows with tokens, unifying shared component primitives, and resolving the CSS consistency items deferred by `docs/audit/sections/`.

## Modified Files
- `src/obsidian-studio.css`
- `src/App.css`
- `src/responsive-ui.css`
- `src/player-reference.css`
- `src/song-tiles.css`
- `src/navigation.css`
- `src/memory-ui.css`
- `src/components/DeletePlaylistModal.jsx`
- `src/components/ConfirmDialog.jsx`
- `src/components/TasteDeckHud.jsx`
- `FIX-REPORT-css.md`

---

## 1. Tokenization (`src/*.css` & `TasteDeckHud.jsx`)
- Expanded `:root[data-theme="dark"]` and `:root[data-theme="light"]` in `src/obsidian-studio.css` (and base fallbacks in `src/App.css :root`) with shared tokens:
  - Typography: `--font-sans`, `--font-mono`
  - Radii: `--radius-xs`, `--radius-sm`, `--radius-md`, `--radius`, `--radius-lg`, `--radius-xl`, `--radius-pill`
  - Accent & cluster palette: `--accent-cyan`, `--accent-amber`, `--accent-purple`, `--accent-emerald`, `--accent-cyan-tint`, `--accent-cyan-tint-strong`, `--accent-amber-tint`, `--accent-amber-border`, `--accent-purple-tint`, `--accent-purple-border`
  - Status & danger primitives: `--status-success*`, `--status-warn*`, `--status-error*`, `--status-info*`, `--danger-bg`, `--danger-bg-hover`, `--danger-fg`, `--danger-shadow`
  - Surfaces & CTAs: `--backdrop-bg`, `--btn-primary-bg`, `--btn-primary-bg-hover`, `--btn-primary-fg`, `--btn-primary-border`, `--btn-primary-shadow`, `--btn-primary-shadow-hover`, `--focus-ring`
- `src/components/TasteDeckHud.jsx`: removed inline hex fallback strings in `CLUSTER_PALETTE` and SVG sparkline strokes so clusters reference `var(--obsidian-cyan)`, `var(--obsidian-amber)`, `var(--accent-purple)`, and `var(--accent-emerald)` directly.
- `src/player-reference.css`: mapped `--player-*` surface/ink/accent/border variables, `.expanded-now-playing-badge`, `.expanded-player__search-bar`, `.icon-btn`, `.play-btn--large`, `.panel-action-btn`, `.panel-action-btn--danger`, `.expanded-player__text-panel`, `.expanded-card-link`, `.crate-view-all-btn`, `.crate-title-icon`, `.crate-card__*`, `:focus-visible`, and light-mode rules to shared Obsidian Fusion tokens while preserving the vinyl turntable hardware styling.
- `src/song-tiles.css`, `src/navigation.css`, `src/memory-ui.css`: replaced hardcoded font stacks, radii (`999px`, `14px`, `11px`, `3px`), and focus outlines with tokens.
- `src/App.css` & `src/responsive-ui.css`: tokenized root errors, sync banners, setup/drive cards, song info & review panels, equalizer switch/curve/presets, Galaxy HUD/chips/tooltips/popovers, Taste Profile cards/bars/avatars/export CTA, song action sheets, and playlist delete controls.

---

## 2. Deduplicated Selectors & Structural Ownership
- Merged repeated rule blocks in `src/App.css` into single canonical definitions:
  - `.sync-banner`, `.sync-banner__copy`, `.sync-banner--setup`, `.sync-refresh-btn`
  - `.drive-summary`, `.drive-summary > div`, `.drive-summary__button`, `.drive-summary__label`, `.drive-summary__warn`
  - `.home-section` / `.home-section__title`
  - `.playlist-picker` and `.playlist-picker__*`
  - `.toast-container`, `.toast`, `.toast--success`, `.toast--error`
  - `.queue-panel`, `.queue-item__*`, `.queue-pill--*`, `.setup-card*`
  - `.songs-grid` and artwork-first `.song-card` blocks (preserving `.song-card__status-stack`, `.song-status`, `.song-card__dl-btn`, `.song-card__menu-btn`, and `.song-card__playing-bars` from the merged blocks)
  - `.modal-overlay` / `.modal-content` / `.modal-header` / `.modal-footer` / `.neumorphic-button*`
- Consolidated `.song-prototype-stage { height: 416px; }` in `src/song-tiles.css` and removed duplicate `.mobile-nav__more-menu` height rule in `src/navigation.css` and duplicate delete modal mobile button rules in `src/responsive-ui.css`.
- Removed dead `.studio-telemetry-pill` and `.taste-deck-card` rules from `src/obsidian-studio.css`.

---

## 3. Unified UI Primitives & Modal/Button Alignment
- **Buttons**: standardized primary (`.btn-primary`, `.taste-export-btn`, `.neumorphic-button--primary`), secondary (`.panel-action-btn`, `.neumorphic-button`), and danger (`.btn-danger`, `.panel-action-btn--danger`, `.delete-playlist-confirm-btn`) styles on shared CSS variables across `src/obsidian-studio.css`, `src/App.css`, and `src/player-reference.css`.
- **Modals (`DeletePlaylistModal`, `ConfirmDialog`, playlist picker)**:
  - `src/components/DeletePlaylistModal.jsx`: switched `.modal-overlay` -> `.modal-backdrop` and `.btn-primary.delete-playlist-confirm-btn` -> `.btn-danger.delete-playlist-confirm-btn`.
  - `src/components/ConfirmDialog.jsx`: switched to shared `.modal-backdrop`, `.modal-content`, `.modal-header`, `.modal-title`, `.navigation-confirm__message`, `.modal-footer`, `.panel-action-btn`, and `.btn-primary` with `type="button"`.
  - `src/obsidian-studio.css` & `src/responsive-ui.css`: grouped `.storage-panel`, `.playlist-picker`, `.equalizer-modal`, `.recommendations-modal`, `.taste-profile-modal`, `.delete-playlist-modal`, and `.navigation-confirm__dialog` under unified modal shell sizing, backdrop, hairline borders, radii, and shadows.
- **Empty states, loading states, status & badges**: aligned `.empty-state`, added `.empty-subtext`, aligned `.view-loading` / `.queue-loading`, unified `.song-status--*`, `.download-status-tab*`, `.mac-worker-task__status` / `__error`, and status badges using `--status-success*`, `--status-warn*`, `--status-error*`, and `--status-info*`.

---

## 4. Audit & Fix Report Follow-ups Addressed
- `.similarity-badge` (`src/App.css`): switched from green `rgba(46, 204, 113, 0.12)` to cyan Obsidian tokens (`--obsidian-cyan`, `--accent-cyan-tint`, `--obsidian-hairline-cyan`).
- **Explore view** (`src/App.css` & `src/obsidian-studio.css`): switched `.explore-filters`, `.explore-chip`, `.explore-mix-card`, and `.explore-clear` from inset/soft neumorphic shadows to flat hairline Obsidian surfaces (`--bg-raised`, `--obsidian-hairline`, `--radius`, `--accent-cyan-tint`).
- **Taste Profile modal** (`src/App.css` & `src/obsidian-studio.css`): removed the dark radial gradient override on `.taste-profile-modal` so it matches `.modal-content`, removed hardcoded slate/sky light-mode overrides, added missing `.empty-subtext`, `.artist-chips-container`, `.artist-affinity-chip`, `.chip-name`, `.taste-vector-chart-card`, and `.taste-vector-insights-card` styling, and kept bipolar taste vector bars aligned cleanly in both dark and light themes.
- **Galaxy HUD & hover bug** (`src/App.css` & `src/responsive-ui.css`): tokenized `.constellation-tooltip`, `.constellation-now-playing`, `.constellation-track-hud`, `.constellation-cluster-focus-bar`, and `.recommendation-card` (`--obsidian-panel` / `--text`) for light/dark readability; scoped `.sidebar__playlist-delete-btn` visibility rule in `src/responsive-ui.css` to `@media (max-width: 768px), (hover: none), (pointer: coarse)` so desktop hover-reveal works at `769px–900px`.
- **Song Info / Review / Storage / Worker parity** (`src/obsidian-studio.css` & `src/App.css`): styled `.song-info-panel__edit-form`, `.song-review-panel__link-row`, `.mac-worker-tasks__metrics > div`, and `.download-status-metrics > div` with shared tokens.

---

## Visual Verification (`fusion-base` @ `127.0.0.1:5192` vs `fx-css` @ `127.0.0.1:5193`)
Captured 24 pairs (`home`, `explore`, `ready`, `duplicates`, `galaxy`, `taste-profile`, `storage`, `modal-eq`, `modal-picker`, `modal-delete`, `expanded-player` in dark & light, plus `mobile-home` at `375x812` in dark & light) in `<scratchpad>/css/*-before.png` and `*-after.png`.

Visible differences (all intentional unifications):
1. **Delete Playlist modal (`modal-delete-dark` / `modal-delete-light`)**: switched from `.modal-overlay` + `.btn-primary.delete-playlist-confirm-btn` to `.modal-backdrop` + `.modal-content` + `.btn-danger`. In AFTER screenshots, the modal stacks cleanly above the sidebar drawer with centered blurred backdrop masking and uses a token-backed red destructive button instead of half-rendering behind the drawer.
2. **Explore view (`explore-dark` / `explore-light`)**: `.explore-filters` and `.explore-mix-card` switched from inset/soft neumorphic shadows to flat 1px `--obsidian-hairline` borders on `--bg-raised`, matching the rest of the Obsidian Fusion cards.
3. **Personal Taste Profile modal (`taste-profile-dark` / `taste-profile-light`)**: removed the bespoke saturated dark-blue gradient override on `.taste-profile-modal` so the modal backdrop/card surface matches all other `.modal-content` dialogs (`--obsidian-panel`), while `.artist-rank-badge` and icons use `--btn-primary-bg` / `--obsidian-cyan`.
4. **Expanded Player & Home/Ready/Duplicates/Storage/Mobile**: layout, turntable hardware, queue rail, dock, and dark/light palettes remain consistent with `fusion-base`. Note: dynamic state differences in screenshots (`home`/`taste-profile`/`galaxy` live listener/seed counts between separate dev-cache runs) reflect mock/dev-session track fixtures rather than CSS rules.

---

## Acceptance Check
Command run after final code edit:
```sh
node --test src/services/*.test.js src/*.test.js tests/*.test.js src/hooks/*.test.js && npx eslint src
```
Result:
- `tests 583`, `suites 15`, `pass 582`, `fail 0`, `skipped 1` (pre-existing Python `fastapi`/`httpx`/`numpy` skip in `embedding-service` check)
- `npx eslint src`: exited `0` with zero errors/warnings
