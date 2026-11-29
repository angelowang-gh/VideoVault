import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Component tests live next to the components as *.test.tsx; the node:test
// suites (*.test.mjs / *.test.cjs) stay untouched.
//
// Coverage measures every component, not just the tested ones: an honest floor
// over the whole src/**/*.tsx tree is the only version of this gate that can
// catch a regression. The numbers below sit under the measured baseline (99.54% statements/lines,
// 91.49% branches, 95.71% functions after the depth rounds added shots-modal,
// face-merge-review, the player's ratio/speed/quality/chapter/subtitle/audio
// menus, the batch action bar, the card's tag dialog + duplicate and folder
// shortcuts, the household profile switcher, the people trio, the two page
// shells, the filename-recognition dialog, the app shell's tab strip + sidebar,
// and the state layer: the people panels went 6%→100% per file at the trio
// level and the page itself 42.69→98.85, the player page's own wiring (deep
// links, progress, the decode ladder, context chains) went 50.1→91.86,
// meta-suggest-dialog 7.31→100, main-tabs 66.1→100, sidebar 57.14→100,
// App.tsx 60.29→75, src/lib/store/index.tsx — paging, query mode, the version
// poll, the delta merge and every mutation entry point — 53.78→99.46 / 85.03
// branches, batch-bar 57.32→100 / 88.51 (tags, collections and move dialogs
// driven end to end), and the settings panels access 68.67→98.89 / 94.73 and
// faces 73.9→100 / 83.6, the folder picker 68.53→100 / 96.66 (its 12.5%
// functions were the real gap), the collections page's rename / reorder /
// remove / Play all actions 43.33→87.3 branches, and the player overlays —
// the recommendation scoring arms plus the finished screen — 70.23→100 /
// 89.58, the scan-path section 68.67→99.4 / 47.22→85.7 functions (the remap
// dialog's polling, rollback and unmatched list included), and the cache
// section 73.9→99.8 / 72.97→91.9 functions across every backup, drill,
// encryption and restore flow, the duplicate bar 78.35→100 / 7.27→95.3
// branches (the lowest arm in the tree), and the app shell 75→94.85 /
// 36.36→90.9 functions — the settings round-trip, the duplicates/cleanup
// cross-link, the trash page, the three filter jumps and the player route,
// and the video card 77.52→99.23 / 78.45→88.16 / 70→89.23 across the
// thumbnail scheduler (slot queue, exactly-one generation retry), the hover
// shot preview loop and the legacy-codec conversion badge, plus the grid
// 80.61→99.23 / 78.75→85.11 / 70→93.33 for its scroll memory, range selection,
// fill-to-edge paging and first-run scan card, the DLNA section 85.84→100 /
// 87.5→97.29 branches (profile switching plus the LAN client's read-only
// state) and the confirm dialog 92.59→100 / 60→80 functions (its Escape and
// backdrop cancel paths), the player's meta editor 95.36→100 / 78.84→88.4 /
// 55.55→100 functions (the five classification popovers, cast add/remove,
// synopsis save and the tag removal guards) and the share dialog 97.36→100 /
// 77.35→90 / 75→93.75 functions (download switch, password, clipboard and
// revoke failures), and the player page itself 91.86→100 / 80.92→84.27 /
// 75→82.14 (the software-encoder arms, the offline blob flip, the cast payload,
// the remux progress feed, the thumbnail tap, the contain letterbox and the
// throttled five-second save) plus the trash page 94.79→100 / 76.74→88 /
// 84.61→100 (open-folder, discard, purge-with-preview and the bulk restore
// rejection), the rename-merge dialog 79.46→100 / 74.07→97.5 / 71.42→100 (the
// duplicate-name hand-off, the radio target list, the rename-only and merge
// arms plus both close paths), the face engine panel 90.47→100 / 75.67→97.32 /
// 61.9→100 (night window, model download and re-analysis failures, the thread
// cap, every clustering bar and the last-error cell) and the top bar
// 95.61→100 / 76.92→95.12 / 83.33→100 (the ? shortcut, the drawer and reopen
// controls, refresh spin, selection toggle, shuffle scope and view switch),
// the player toolbars 99.72→100 / 88.97→96.22 / 65.21→97.82 (every menu's
// Escape and backdrop dismissal, source/auto picks, the online language
// select, the downloading spinner, the subtitle offset/size/background and
// upload corners) and the sidebar 100 / 83.74→87.66 / 60.86→95.65 (scene,
// person, star and portrait filters, the tag match switch, a chip per filter
// key with its own removal, the drawer close button and the breakpoint flip),
// and then the shots modal 95.76→99.57 / 68.14→83.92 / 67.85→96.42 (every
// failure arm of re-analysis, move, new-person, delete and set-cover, the
// polling loop driven through to completion, both preview pages with the
// cover save/delete in-flight labels, and the delete-vs-regenerate mutual
// exclusion) and the face cluster manager 93.15→100 / 83.13→90 / 68.18→100
// (merge-in / merge-into / exclude across success, refusal and reviewed-decline,
// the false-positive partial-failure aggregation, select-all and clear, the
// split-into-a-new-person arm, the unnamed-group ordering and the cancel
// and backdrop guards while a batch is in flight), then the settings shell
// 97.16→100 / 71.42→90.9 / 66.66→100 (the IntersectionObserver entries that
// drive the rail, the skipped id with no element, the jump to an unmounted
// section and the teardown) and the online metadata dialog 96.83→100 /
// 77.27→98.38 / 75→100 (re-checking a row, the declined confirmation, the
// apply poll with its progress line, the failure list cap with the id fallback,
// the skipped-count toast, three proposal shapes and the cancel/backdrop
// guards plus a response that lands after unmount), then the merge review
// 98.36→100 / 78.78→87.5 / 84.61→100 (a second request while one is open,
// unmount during the load and during the write, Escape, the backdrop, the
// locked controls while applying and the downgrade to a name-only apply) and
// the history page 99.66→100 / 77.31→87.6 / 80→100 (a failed stats request,
// the loaded-window fallback ordered newest first, non-error rejections from
// both clear paths, a row with no known duration, an empty day series, the
// cache progress label and every-seventh-bar labelling), then the transcoding
// section 100 / 74.07→100 / 62.5→100 (on-demand re-probing with both controls
// locked, the libx264 save wording, every quality band, a server response with
// no tier budget and the remote client's missing Re-probe button) and the toast
// container 100 / 62.5→100 / 75→100 (a toast before mount, the three live-region
// types, the 3.5s expiry, single-row dismissal and the detach on unmount), then
// the player's metadata fields 97.18→100 / 79.35→90.38 / 83.78→89.18 (the empty
// category list with Escape and the backdrop, the manual person name winning
// over the detected cluster, known names typed straight in, the empty roster,
// the suggestion dialog, Escape and an unchanged draft in the synopsis, plus
// the cast field's cancel and empty-name paths) and the offline section
// 97.92→100 / 80.77→100 / 100 (a list that cannot be read, a cancelled bulk
// removal, both non-error rejections, the kilobyte/gigabyte formatting and a
// missing storage estimate), then the tag suggestions dialog 99.24→100 /
// 79.59→96.49 / 87.5→100 (re-checking a row, Escape, the backdrop, Cancel, both
// non-error rejections, the singular and plural copies and a preview that settles
// after unmount) and the collection dropdown 100 / 80.65→88.23 / 87.5→100
// (downward and flipped placement, a scroll inside the panel versus a resize,
// a create with no videos picked, the in-flight row spinner and the footer close),
// then the backup section 100 / 83.33→100 / 80→100 (the import button opening the
// hidden picker, both controls locked during an export, an import that left no
// backup copy, the dropped-rows ordering with the worst section first and the
// sample line omitted, and the warning toast on both the partial and the clean
// arm) and the security banner 100 / 83.33→95.83 / 83.33→100 (a preference that
// cannot be read and a browser that refuses to store the dismissal, the
// security-changed announcement, the locked trust button — the double-click
// guard behind a disabled button is unreachable and stays uncovered — and the
// loopback-pinned trust that saves the decision but keeps the banner up with an
// error toast instead of claiming a LAN it never opened), then the offline save
// button 100 / 90.62→97.29 / 57.14→100 (the progress strip and its bar width, the
// transcode fallback notice before the success line, its own wording for a
// non-error rejection, the caveat carried into the saved tooltip, the registry
// poll that picks up a save made in another view, and the bulk helper's
// non-error and empty arms — the guard behind a hidden button stays unreachable)
// and the shortcuts dialog 100 / 86.67→93.75 / 75→100 (Escape cancelling the
// native dialog in favour of the prop, the backdrop versus a click inside the
// panel, focus handed back to the opener and an opener that already left),
// then the batch bar 100 / 88.57→96.22 / 72.92→100 (all three dialogs closed
// through Cancel, Escape and the backdrop, the target-name fallback in both the
// confirm and the success toast, a move that fails as a whole with the first
// two reasons, progress without a current file, scene and person picks, the
// auto-detect callback, a typed collection name replacing a picked one, the tag
// mode flip back to add, a dropped tag named by its id, an untick that removes
// a tag again, and the 0 queued form) and the orphan section 98.39→100 /
// 85.19→98.48 / 83.33→100 (clean-all over the whole list, a declined impact
// confirmation, every unreachable folder with singular and plural subfolder
// wording, and a record with no size) — the guards behind hidden buttons,
// matching values and a select whose placeholder cannot fire remain uncovered
// — and the player page's own wiring 100 / 84.24→85.36 / 82.14→100 (the Back
// button on the fetch-failure page, a position written when the tab goes hidden,
// the play and seeking events that clear a pending auto-advance, the subtitle
// offset reset and background flip, both cast-button arms, revealing the folder
// from the failure panel, opening a video from the narrow strip and a subtitle
// file the browser cannot read), then its overlay and guard branches
// 100 / 85.36→89.13 / 100 (the tier-and-speed forms of the live-transcode line,
// the pinned tier in the quality menu against auto and against the source, the
// cast badge stacked under a running transcode and back at the top once it
// finishes, the landscape lock granted, refused and throwing, a fetch with no
// route id, one fetch per record across store refreshes, the non-error fetch
// copy, a remote client that cannot reveal a folder, and the two-finger,
// never-started and unknown-duration swipes that must not seek), and the subtitle
// memory chain 100 / 89.13→92.16 / 100 (a storage that refuses the subtitle
// read, a browser that refuses the write yet still lets a pick and a speed
// change land — the failed write is exactly why a session ref now keeps a
// manual pick from being overridden by the auto-pick chain on the next render
// — the three non-error copies of upload, search and download, an offline copy
// that resolves to nothing, the real frame size once metadata arrives, a stale
// key that cannot be removed, a two-second position not worth resuming and an
// element that refuses the seek back) and the people page 98.85→100 /
// 90.05→91.92 / 88.15→96.05 (folding the identified list back up, re-scanning
// the orphan report on demand, the four cleanup failure toasts that must name
// what failed without swallowing the report, the poll that keeps running while
// the server still compares, the header re-run, a suggestion page that fails
// to load, Escape and the backdrop on the duplicate-name hand-off, an
// unchanged name leaving edit mode without a write, and the rename hand-off
// carrying into the merge preview after the server's counts), and the state
// layer's own internals 99.46 / 85.07→94.16 branches (one shared in-flight
// page instead of a second request, the URL-seeded view mode on the first
// frame, the selected-path and face-cluster re-validation, the empty list
// fallbacks for a delete and a clean move, a failed move that never said why,
// single-row rewrites across tags, collections, classes, covers and name
// confirmations, a delta naming a row this window does not hold, the ring-reset
// full refresh, the whole-library series census and the query total while
// another page streams in, plus the convergence refetch that survives a
// hiccup and stops once the loaded window is covered), then the video card
// 99.23→99.8 / 88.16→91.2 / 89.23→100 (Escape, the backdrop and a keystroke
// swallowed by the tag dialog, a draft tag recoloured in place and dropped with
// Cancel edit, the shots strip opened and closed from both the tile and the
// row, a cached thumbnail that skips the load queue, the host-only generation
// retry that appends its cache-buster to the existing query and gives up after
// one try, a shots lookup that fails or comes back empty and is cached as such,
// a hover loop that survives an image which only ever errors, and the
// duplicate-visibility observer registering once while on screen and
// unregistering on exit or unmount) and the grid 99.23→99.8 / 85.11→86.93 /
// 93.33→100 (closing the folder picker without choosing, the ascending
// direction mark, month grouping switched off from the bar, and the vertical
// arrow keys that scroll the window when no mounted card is left), all of which
// are meant to ratchet upwards as the component
// suite grows — they are deliberately not a target.
// The zero-coverage file count is now 0 (25 → 14 → 7 → 0): every component is
// mounted by at least one suite, and no file is left mounted-but-barely-driven.
// What to watch next is depth, not breadth — the remaining branch arms sit in
// single-condition guards (a disabled button's handler, a null-status card) and
// in the settings sections with the largest option matrices.



export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.tsx'],
      exclude: ['src/**/*.test.tsx', 'src/test/**'],
      // A small margin below the measured baseline keeps the gate meaningful
      // without failing on OS-specific code paths (media queries, storage
      // shims) that only one CI platform exercises.
      thresholds: { statements: 96, branches: 88, functions: 92, lines: 96 },
    },
  },
})


