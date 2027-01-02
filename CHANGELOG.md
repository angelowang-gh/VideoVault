# Changelog

## [Unreleased]

## [0.3.4] - 2027-01-02

### Security

- **The post-login redirect can no longer leave the app.** The link that
  leads to the login page carries a `next` target, and the rule for it was
  "starts with `/`, does not start with `//`". A browser reads `\` as `/` in
  an http URL, so `/\evil.example` passed the rule and carried a signed-in
  browser to another host — from the server's redirect for a visitor who is
  already signed in, and from the login page's own script, which reads the
  link directly and is the only check on where a successful sign-in goes.
  Both now parse the value and require the result to stay on this app — the
  path that comes back out of the parser included, because `/..//evil.example`
  parses, on this origin, to the path `//evil.example`. A `next` that is not
  a string (a repeated query parameter arrives as an array) falls back to `/`
  instead of failing the request with a 500; on the login endpoint that 500
  already carried the new session cookie.
- **CI runs on a read-only token.** `ci.yml` declares `permissions:
  contents: read` on every job, so `GITHUB_TOKEN` no longer inherits whatever
  write scopes the repository's default hands out (`c06e1d0`).
- **Playback tokens no longer reach the logs.** HLS and cast links carry their
  playback token in the URL query, and the request log, the audit line and the
  error log printed `req.originalUrl` verbatim — a real token could land in
  stdout, stderr and `data/logs/server.log`. The redaction now runs where
  every log line is built: values of credential-bearing query parameters
  (`token`, `key`, `password`, `passphrase`, `authorization` and friends)
  become `<redacted>` while the rest of the line — method, path, status,
  duration, error cause — stays diagnosable, on all three sinks. The
  diagnostics bundle keeps its own, independent pass, so log files written
  before this change are scrubbed again on export (`07ff2a2`).
- **The face model package is pinned to the official bytes, and a mirror has
  to be HTTPS.** `buffalo_l.zip` decides which ONNX graphs the server loads,
  and nothing checked which package arrived: the entry checks compare each
  file against the zip's own directory record, which any package states about
  itself. A mirror named in `VIDEOVAULT_MODEL_URL` — or a redirect on the way
  to one — could put any graphs in front of the host, and so could an archive
  picked by hand in "Import zip". Every source, and every import, now has to
  hash to the SHA-256 of the official v0.7 asset (`80ffe37d…b0ca2f`,
  288,621,354 bytes). The digest is taken while the download streams and
  compared once the file has proved to be a readable archive, so a zip cut
  short keeps its retry; a source that advertises another size is turned
  away before a byte is stored. `VIDEOVAULT_MODEL_SHA256` names a different
  digest for a package an operator vouches for, and anything but 64 hex
  digits stops the download before a request. `VIDEOVAULT_MODEL_URL` and
  every redirect hop must be `https:`; plain `http:` is admitted only on a
  loopback or private address. The digest was taken from the asset the release
  host serves — the package downloaded whole from its CDN and hashed — and
  matches the digests public copies of the same bytes record.

### Fixed

- **The first built-in download source is now the right release asset.** The
  GitHub API address the download tries first pointed at asset 372348396 —
  `buffalo_m.zip`, a package without the detector — instead of 101975360,
  `buffalo_l.zip`. That source could only ever fail; the size check added
  with the package pin rejects it before a byte is stored, but on a network
  where the API is the only reachable route, the download had no working
  built-in source at all. It now points at the buffalo_l asset, the test
  pins the URL by id, and the size it advertises matches the pinned digest's
  package. The UI's "about 263 MB" is now "about 275 MB" — 263 MB was
  buffalo_m's size.
- **An API failure after the response has started no longer leaves the
  request open.** The JSON envelope for `/api` and `/video-stream` returned
  silently on sent headers, just like the fallback middleware below it did
  before its own fix: a streaming response failing mid-flight had nobody to
  end it, and the connection hung until the client gave up. The envelope
  hands the error on now, and Express's default handler destroys the socket
  — the client sees a cut-off response instead of a hung connection.
- **A face move no longer meets the face list of the video before it.** The
  shots modal's face loader took whatever answer came back: a list requested
  for one video that arrived after the modal had been pointed at another
  video overwrote the newer list. Every refresh now carries a generation, and
  the last request wins. On the people page, opening one group's manager and
  then another group's while it is open remounts the dialog instead of
  re-rendering the old instance with new props — the dialog's local state
  belonged to the previous cluster.
- **A subtitle upload that outlives its video no longer overwrites the next
  video's track list.** Uploading a sidecar for one video and moving on to
  the next left the upload running with no guard for the switch: when it
  finished it fetched the previous video's tracks and put them on the new
  video's list, and the new video's Upload button stayed disabled until it
  did. The upload now carries the generation check the online search already
  had — the toast still reports the file that was saved, because it was; the
  track list and the button belong to the video on screen.
- **Changing the face inference thread cap no longer leaves the old sessions
  mapped to their files.** The setting only dropped the references. The two
  ONNX sessions stayed alive with the model files mapped, and on Windows a
  mapped file cannot be renamed, so a model import or re-download that
  followed failed at the swap, could not be retried, and only a restart
  cleared it. The cap change now goes through the retirement a weight swap
  performs: the pair is released, a pair that a load still under way produces
  is released too instead of resurfacing with the old cap, and a swap that
  starts while that release runs waits for it.
- **A model swap that is interrupted no longer costs the installed weights.**
  Replacing the models parks the installed files as `.previous` and moves the
  new pair in. A process killed in between left them parked, the models were
  reported missing, and the next swap deleted the parked files as leftovers —
  the good pair was gone. At start, and before every swap, the parked files
  go back over what stands in their place; if every new file had already
  moved in, the new pair stays and only the parked files go. The staging area
  of a swap or an extraction that never finished is dropped, a half-written
  entry looking exactly like a whole one. A retried swap that cannot put a
  parked file back refuses to start rather than touch anything, and no swap
  starts from a half pair.
- **Opening a video no longer waits for its screenshots, and one set costs
  one FFmpeg process instead of thirty-six.** The player asks the host for a
  video's 36 preview frames through one request that used to generate them
  inside the request: thirty-six separate ffmpeg launches, with the page
  waiting for all of them — 30 seconds at the median in the request log, 175
  at the worst. Each launch blocks the server for about half a second on
  Windows (the static ffmpeg executable is 83 MB and `CreateProcess` runs on
  the main thread), so while one video's frames were captured every other
  request stuttered — and the request log could not show it, because its
  timer starts only when a handler begins. Hovering a card sent the same
  request, so a video that had never been opened generated its whole set from
  a hover. One process now seeks to every time and writes the set in a
  single pass; the frames are byte-identical to the old per-shot ones, and
  with each input decoded single-threaded the pass measured 7.8–9.7 s within
  284–651 MB on real 720p/1080p files, where the old launches took 28.7–32.1
  s and thirty-six default-threaded decoders peaked at 2.4–5.2 GB. Every
  frame is written under a temporary name and renamed only once its WebP box
  ends where the file does, so a pass killed on its 180-second budget leaves
  no half-written frame under a final name. The request answers `202` at
  once and the pass starts only after that answer is on the wire; the client
  reads the shots route once a second until the set lands (`202` while it
  runs, `200` once it is there), reports a pass that ends without a set — a
  404 after a 202 — as a failed generation rather than a missing cache, and
  gives up after two minutes with a 503. Hovering is read-only: it shows
  what exists, never asks for a pass, and remembers neither a miss nor a
  still-running pass. The player forgets a load that produced nothing, so
  reopening the video asks again, and hands the list it gets to the hover
  preview.
- **A video's screenshots now reach scene chapters on their own, and a video
  is probed for its duration once.** Opening a video writes a fast random set
  and queues it for an upgrade to scene chapters. The background worker looked
  once, three seconds later, and dropped the video for good whenever that set
  was still being captured — which, at 8–10 s a set on a real file, was every
  set; scene chapters therefore only ever came from a manual regenerate. The
  worker now waits the capture out and then keeps its grace period, and its
  own pass is on the job map like every other generation, so an open or a
  regenerate that arrives while it runs joins it or waits for it, and the
  read route says `202` instead of `404`. The duration probe that begins a
  first capture used to be thrown away: every later pass — the upgrade that
  follows each open, each regeneration — spawned a probe of its own, half a
  second of blocked server each time. It is now recorded with the other
  probed facts, so a video is probed once.
- **A cross-drive move that is interrupted no longer leaves a half-written
  video behind, and the next start finishes what can be finished.** Such a
  move copied straight onto the destination and removed the source only after
  a byte-for-byte check. A process that died during the copy left the source
  and a truncated file of the same name side by side; the startup recovery
  looked for "destination present, source gone", found neither shape, and
  cleared the journal — the truncated file stayed in the folder and scanned
  as a video of its own. A copy that failed outright (disk full, read error)
  left the same truncated file with no cleanup at all. The copy is now
  written to a `.part` file beside the destination, checked, flushed and
  then renamed into place in one step, so the destination only ever exists
  whole; whatever goes wrong before that removes the `.part` and leaves the
  source alone. The journal marks each item once its move begins, and the
  recovery reads the disk for what became of it: a leftover `.part` is
  removed (the way back from a failed batch is covered too), a source that
  is still beside its verified copy is removed and the move completed, and a
  file of the same name that the batch had refused to touch is left alone —
  which is what the mark is for, since both look identical on disk. Sizes
  are checked against the journal before anything is removed, and a file
  that will not go keeps the journal for the next start. A file that turns
  up at the destination while the copy runs is no longer overwritten.
- **A model download that brings back the wrong package is no longer repeated
  three times.** Only a transport failure knew how to say "do not retry". When
  the bytes arrived whole but were not the model package — a mirror's error
  page, some other zip, an archive without the two models or with an entry
  that fails its record — the error came from reading the archive, and that
  was retried like any unknown failure: 263 MiB fetched three times over, the
  same bytes each time. Every archive error now carries the verdict. What a
  source serves is fetched once. A zip cut short with no Content-Length
  advertised is the one case still retried: the missing end record is the
  only sign of it, and a second download may complete. The download's
  User-Agent also names the running version; it had said `VideoVault/0.1`
  since the download was written, when that was the package's version
  (`8b90874`).
- **A failure after the response has started no longer leaves the request
  open.** The JSON error middleware at the end of the stack returned silently
  once headers were on the wire, so nothing ended the response and the client
  waited until it gave up on its own. It hands the error to Express's default
  handler instead, which destroys the socket: the client sees a cut-off
  response (`957f83f`).
- **The list view no longer re-renders every visible row on each selection
  change and scroll.** `VideoCard` was memoized; `VideoListItem`, the row the
  list view renders instead, was not, so a parent render that changed nothing
  for a row still ran it. It is memoized the same way (`5452d3b`).
- **A library with tens of thousands of sidecar photos no longer stalls the
  server at startup.** With chokidar 5 the library watcher opened a native
  `fs.watch` for every file it was not told to ignore, and the ignore list
  only knew download temporaries — so the ~25k `.jpg` files of a GoPro or
  phone folder were each given a handle in turn, for minutes, while
  `/api/health` and every page request starved. 0.3.3 ships exactly that code.
  The watcher now ignores every file that is not a video
  (`isIgnoredLibraryWatchPath`): directories always pass, and a path whose type
  is not known yet is never judged by its name. That filter is what stops the
  storm on chokidar 5 and 6 alike; `persistent: true` is back to chokidar's
  default for same-path handle sharing and the error listener (`bb08332`).
  Sidecar subtitles are unaffected — they are read from disk on request.
  `server/core/scan-watch.test.cjs` pins the filter, the options handed to
  chokidar, and a real watcher over 600 photos (`2957ed4`).
- **Orphaned face-frame directories are swept at boot.** `data/face-frames/`
  holds a live working directory per video while faces are extracted; a
  SIGKILL or a power loss skips both removal paths and left the directory
  behind forever. No analysis can be in flight at boot, so any such directory
  is stale: startup now removes the ones shaped like a video id and leaves
  everything else alone (`c050c57`).
- **Switching episodes no longer carries the previous video's online-subtitle
  search along.** The player page is not keyed by video, so one subtitle hook
  keeps running when the viewer moves to the next episode. Its track list was
  reset on the switch, but the online search's results, spinner, error and
  in-flight download were not, and neither the search nor the download asked
  whether its video was still open. The previous episode's candidates stayed
  clickable under the new one, and clicking one sent the new episode's id to
  the download endpoint — writing the previous episode's subtitle into the new
  episode's sidecar file. A late download answer was worse: it replaced the
  new episode's track list and selection with the old episode's. A per-video
  generation counter now drops every state write from a request whose video
  has moved on (the toasts stay: each request names the video it was started
  for, so the file lands in the right place), and a per-search sequence keeps
  a superseded search from overwriting results, switching off a newer
  spinner or surfacing its error. A download only dismisses the results it was
  picked from. Uploads are deliberately unchanged: `uploadSubtitle` has the
  same late-answer gap (`b28e18d`).
- **Switching members no longer lets the previous member's slow answer
  overwrite the current one's statistics and history.** `refreshStats` and
  `refreshHistory` wrote state straight from `.then`, so whichever answer
  landed last won: the previous member's slow response replaced the current
  member's numbers and entries, and its slow failure dropped the current
  member's loaded history back to the loaded-window fallback. Within one
  member the same overlap let a slow first answer bring back a history the
  viewer had just cleared. Each refresh now counts itself in and only the
  latest may write, in both `.then` and `.catch`. The page also drops the
  previous member's statistics and entries the moment the member changes:
  each answer is kept with the member it was asked for, and the loaded window
  stands in until the current member's own answer lands (`d97411f`,
  `b46359a`).
- **Installing the face models stages, verifies and swaps instead of writing
  over the live weights.** The archive's entries used to be extracted straight
  onto the live files and measured only afterwards, with the write's own
  result ignored: a package whose entries were present but too small replaced
  a good detector before being rejected, and on Windows — where
  onnxruntime-node maps the model file natively — overwriting a file a loaded
  session still held failed silently, leaving the old weights under a "ready"
  state. The extraction also ran synchronously with the whole 263 MiB archive
  in memory, and replacing the weights never dropped the sessions built on the
  old files. Now the two entries are streamed through zlib from the archive's
  central directory and must match their directory record in byte count and
  CRC32; they are extracted into `data/models.staging` and checked there; the
  sessions built on the old files are released — after a running detection has
  drained — before the staged pair is moved in, with the live files parked as
  `.previous` and put back if a rename fails half-way. `importModelPackage` is
  async, so the import endpoint waits for it, and both install endpoints answer
  409 while another install is in flight. A download that cannot activate its
  staged pair is not retried (`2f285a2`).
- **Looking up a video id that does not exist no longer rebuilds the whole
  library index.** A miss wiped the index and rebuilt it over every scan
  path's committed cache — library-sized work, repeatable at request rate with
  random ids on a LAN-open install, on a lookup shared by `/video-stream`,
  share links, subtitles and shots. Within one scan-cache generation a miss is
  now authoritative and cached; every committed change bumps the generation
  beside the index reset, so a new file is found after one rebuild (`985bd5b`).

### Changed

- **The release gate now requires both remotes' `master` branches to match
  `HEAD`.** `scripts/check-release.mjs` checked that `origin` and `github`
  named the declared Gitee and GitHub repositories, not whether they actually
  carried the same commit — commits landed on Gitee while the GitHub mirror
  stayed ten commits behind, so CI and tags could drift away from the primary
  branch. Item 9 runs `git ls-remote --heads <remote> master` against both
  remotes when both are configured (30 s timeout, fail-closed if unreachable,
  `--skip-remotes` for offline runs, and a note on single-remote checkouts
  like GitHub Actions runners).
- **The GitHub workflows moved off the Node 20 action runtime.** All 17
  `uses:` steps across `.github/workflows/ci.yml` and
  `.github/workflows/release.yml` pointed at Node 20 action majors
  (`actions/checkout@v4`, `actions/setup-node@v4`,
  `actions/upload-artifact@v4`, `softprops/action-gh-release@v2`, and the
  four `docker/*` actions at `v3`/`v3`/`v5`/`v6`), which trigger GitHub's
  Node 20 deprecation warning. Every step now names the current Node 24
  major (`checkout`/`setup-node`/`upload-artifact@v7`,
  `action-gh-release@v3`, `docker/setup-buildx-action@v4`,
  `docker/login-action@v4`, `docker/metadata-action@v6`,
  `docker/build-push-action@v7`); every major's release notes were checked
  against the workflows' `with:` inputs before bumping, and all four jobs in
  [ci #28](https://github.com/angelowang-gh/VideoVault/actions/runs/53290324695)
  passed on GitHub runners (`1c2ea1c`).
- **The store module keeps its provider and hands the rest to focused files.**
  `src/lib/store/index.tsx` had grown to 1,249 lines carrying everything from
  the URL seeding to the consumer hooks alongside the 1,030-line provider.
  Five move-only extractions split the surroundings out, each with the code
  and its comments unchanged: the URL seed helpers
  (`location-seed.ts`), the cross-tab metadata-merge rules (`meta-echo.ts`),
  the context identities and the actions type (`contexts.ts` — defining a
  context twice would silently split the tree in two, so this module is the
  single source of every identity), the consumer hooks (`subscription.ts`)
  and the domain-atom hook (`use-domain.ts`). The facade's export surface is
  untouched — the same twelve names — and `AppContext` keeps its exact
  object identity for the sandbox fixture that finds the provider tree by
  it. The provider body itself stays one function: its 63 callbacks share
  the domain atoms and revision refs directly, and carving it into hooks
  would be a redesign, not a move. An eslint boundary rule keeps callers
  outside `src/lib/store/` on the facade and `store/types`, pinned by
  `scripts/lint-store-boundary.test.cjs` in both directions (direct imports
  and re-exports). The store sandbox suite (43 cases) and the provider tests
  (84 cases) run against the split unmodified.
- **The gate chain gained a preflight, and lost an orphan script.**
  `release:check` learned `--preflight`: it runs the three items that must
  hold at every commit — the lockfile version, the repository URL pairing and
  the compose image tags — and skips what is red by design between releases
  (the clean tree, the version's CHANGELOG section and its tag, the packaged
  build, the network audit). `npm run test:all` runs the preflight, so the
  full gate finally has a release-consistency step that can actually pass
  while there is work in progress; the release paths keep running the whole
  gate. `typecheck:e2e` is gone: `tsc -b` has built the e2e specs all along
  (a type error under `e2e/` fails `npm run typecheck`), so the standalone
  script only ever repeated part of a gate nobody called; `npx tsc -p
  tsconfig.e2e.json` checks the specs alone.
- **The model archive lives in its own module.** `face-engine.ts` had grown
  to 1,469 lines mixing the download transport, the package archive, the
  swap and the ONNX sessions. The package side — the model file names, the
  staging directory, the pinned digest, the archive reader, the verifier and
  the extraction — moved to `server/core/model-archive.ts` unchanged
  (`face-engine.ts` is now 1,197 lines; the download suite exercises both
  through the same bundle as before).
- **The pinyin dictionary is asked for when the browser is idle, not while
  the first screen is still painting.** The shell imported the loader module
  dynamically at script evaluation, which neither waited for the first render
  nor split anything off — the store imports that module statically, so the
  bundler kept the import in the entry chunk and said so on every build
  (`INEFFECTIVE_DYNAMIC_IMPORT`). The shell now imports the loader directly
  and asks for the ~287 KB chunk after its first render, on idle
  (`requestIdleCallback`, a 500 ms fallback without it). The chunk itself was
  and stays a separate async chunk; the warning is gone.
- **The i18n gate sees dynamic keys, and dead entries fail it.** It counted
  only literal `t('…')` calls, so 23 live keys reached through a template
  (`nav.${tabId}`) or a data-driven `labelKey` looked unused, and the gap
  between used and defined only ever grew. The gate now recognizes the
  template prefix and the literals named in the same file as an expression
  call, refuses any defined entry with no caller of any shape, and excludes
  the dictionary file itself from the scan — its entries are definitions, not
  uses. Three entries nothing referenced (`settings.group.overview/data/
  library`) were removed; the gate reports 109 used, 109 defined.
- **Dependencies moved to their next majors as scoped batches.** The ledger,
  with each breaking point and how it was handled, is
  `docs/dependency-majors.md`.
  - *Build chain* (`d961cb2`): esbuild 0.28, Vite 8.4, @vitejs/plugin-react 6,
    Vitest 4.1 — verified first against the esbuild-inlined CJS VM harness.
    Rolldown replaces `output.manualChunks` with `output.codeSplitting.groups`.
  - *React 19.3* (`4dde702`): three type adaptations; the seven `forwardRef`
    sites stay as they are. `@testing-library/jest-dom` remains on 6.x because
    8.0.0 needs Vitest 5.
  - *Tailwind 4, CSS-first* (`89a6270`): `@import "tailwindcss"`, a `@theme`
    block and `@custom-variant dark` replace `tailwind.config.ts`;
    `tailwindcss-animate` is gone (no `animate-in` utilities were ever used).
    The built stylesheet grew from 47.9 KB to 75.5 KB under the new engine —
    12.9 KB gzipped. Where the growth comes from has not been audited yet.
  - *ESLint 10* (`3529519`): the 17 errors from its new default rules were
    fixed rather than disabled. TypeScript 7 is held back until
    typescript-eslint's peer range admits it.
  - *Express 5.3* (`0bd961e`): a 4-argument JSON error middleware came first —
    28 async handlers had none, so any missed throw would have become
    Express's HTML 500 — and the SPA fallback is now a GET/HEAD-filtered
    `app.use`.
  - *uuid 14, chokidar 6, concurrently 10, lucide-react 1* (`bb08332`): uuid
    is ESM-only, so the server's CJS test bundle inlines it.
  - The monthly in-range bump moved everything else to the newest version its
    range allows (`d1c681f`).
- **Icons carry `aria-hidden="true"`.** lucide-react 1 marks every `<svg>` it
  renders. Custom CSS or userscripts that select on an icon's internal markup
  or attributes no longer match; seven of this repository's own test selectors
  had to change.
- **The import endpoint waits for the install and both install endpoints
  answer 409 while one is in flight.** See the face-model entry under Fixed.
- **`vite.config.ts` locates itself with `import.meta.dirname`.** Vite warned
  on every `npm run dev` and `npm run build` that `__dirname` is unsupported
  under the native config loader it plans to make the default; the engines
  field already requires Node 22, where `import.meta.dirname` exists
  (`1743e8b`).

### Documentation

- **A ledger for major-version migrations** (`docs/dependency-majors.md`),
  preceded by its code-grounded evaluation
  (`docs/dependency-majors-evaluation.md`): the current versions, each batch
  with its breaking points, the process rules, and the CI record of the
  batches that went red before their follow-up (`98a04a9`, `7e6712d`).
- **A registry for relaxed CI test budgets** (`docs/ci-budgets.md`): every
  timeout, retry, skip and widened assertion that exists for slow runners, with
  the commit that introduced it, what it would take to tighten again, and a
  mark separating skips that are by design from the four that hide a
  runner-only failure. `scripts/ci-budgets.test.cjs` fails `npm run test:unit`
  when a suite gains a relaxation the registry does not name.
- **`.env.example` lists every variable the READMEs document.** Nine names were
  missing: the six backup knobs, the model mirror URL, and the two
  Compose-only variables. `scripts/env-example.test.cjs` holds the READMEs and
  the example to each other from now on.
- **The READMEs describe the stack that `package.json` installs, and a test
  keeps them there.** Both READMEs still introduced the app as React 18, Vite
  6, Tailwind 3 and Express 4 — in the architecture diagram, the stack table
  and a closing summary — after the 2026-12-26 migration batches had moved all
  four. They now say 19, 8, 4 and 5. The Node.js floor is attributed to what
  sets it (`better-sqlite3` 13 and the package's `engines`, not React Router's
  lower requirement), the `test:all` line names the `i18n:check` step it has
  always run, the E2E line names WebKit, the test row names Vitest and
  Playwright beside `node --test`, and the Docker note no longer calls Gitee
  the only remote: the tag workflow publishes `ghcr.io/angelowang-gh/videovault`
  from the GitHub mirror. `scripts/readme-stack.test.cjs` holds every
  "React N"-style mention, every Node.js floor and every `npm run …` in the
  READMEs to `package.json`; run against the committed READMEs, it fails on
  React 18.
- **`docs/release-checklist.md` records the CI runs that have actually
  happened.** Its verdict was still "no workflow has ever run", dated
  2026-12-05; by 2027-01-01 the GitHub mirror had run `ci` 27 times and
  `release` 3 times. The checklist now carries a dated table of the runs worth
  knowing — the latest green `ci` (#27, `21cb4f9`), the red-then-green pair of
  2026-12-31, and the three `release` attempts behind v0.3.3 — with job-level
  verdicts and links, the three things to read off it (only commits pushed to
  GitHub have a cloud record; a red `verify` means no package; how to refresh
  the table from the API), and the `alerts` job described as what it now is:
  run on `ubuntu-latest` and green, rather than rehearsed on a developer
  machine. The `test` job's description also names its `i18n:check` step.
  Updated again on 2027-01-02 with [ci #28](https://github.com/angelowang-gh/VideoVault/actions/runs/53290324695)
  (`1c2ea1c`, all four jobs green on the Node 24 action majors) and the
  live Gitee Release status (`v0.3.3` published with five assets).

### Tests

- **The cross-remote master sync check has seven offline cases
  (`scripts/check-release.test.cjs`, 45 → 52).** Both remotes keep real SSH
  URLs on `gitee.com` and `github.com` while `GIT_SSH_COMMAND` routes
  `git ls-remote` through `git upload-pack` against local bare repositories —
  real git protocol, zero network, Windows and Linux alike. Covered: both
  synced, `github/master` lagging, `origin/master` lagging, a remote missing
  `refs/heads/master`, an unreachable remote failing closed, a single-remote
  runner checkout skipping with a note, and `--skip-remotes` / `--preflight`
  bypassing the check. All five mutations (`RS1`–`RS5`) are killed on their
  target assertions.
- **The follow-up round's additions, each killed by its own mutation.** The
  release gate has four preflight cases (`check-release.test.cjs`, 41 → 45):
  between releases the preflight passes where the whole gate is red by
  design, it still refuses a stale lockfile, a foreign repository and a
  stale compose tag, it never consults the audit, and the `test:all` wiring
  is pinned. The i18n gate's fixture suite is new
  (`scripts/check-i18n.test.cjs`, 6 cases): literal calls, template
  prefixes, data-driven labelKeys, the dictionary file excluded from the
  use scan, and dead entries refused. The meta-delta counters gain the
  restore case (`library-version.test.cjs`, 4 → 5): after a database
  restore every counter and the change log reset, so stale baselines are
  told to reload instead of patching against rows that no longer exist. The
  shots modal gains the late-face-list case, the people page the remount
  case for a manager opened over an open one. The CI budgets register
  gains the App shell's 6 s async-util budget (`2494b76`) and a detector
  for that form, per the register's rule 1 in the same change. Ten
  mutations across the five files — the manager key, the face-loader
  guard, the restore reset, the four preflight behaviors, the four i18n
  recognition rules — all red on their target assertion.
- **The model download suite pins the package, the source rule, the recovery
  after an interrupted swap and the thread-change retirement
  (`server/core/face-engine.download.test.cjs`, 24 → 46 cases).** Its fixture
  names each case's own stand-in for the official package, the way an operator
  would pin one. A package with the right entries and the wrong bytes is
  refused once, by digest; a malformed pin stops before a request; a source
  advertising another size is refused before a byte is stored; a zip cut
  short is still retried although its digest fails too. Plain HTTP is refused
  outside the loopback and private ranges and admitted inside them, at every
  redirect hop as well. A restart puts parked files back, keeps a pair that
  had moved in whole and drops a staging area that never finished; a swap
  retried after its rollback failed still has the parked file to restore, and
  refuses to start while the fault blocks that restore. A thread change
  releases the loaded pair, releases the pair a load still under way
  produces, and a swap that starts during that release waits for it. The
  subtitle hook has four cases for an upload that outlives its video
  (`use-player-subtitles.test.tsx`): a late finish, a late failure, a track
  refresh still in flight at the switch, and a stale upload ending while the
  new video's own upload is running. Each guard is killed by its own
  mutation — 21 across the two files.
- **The scene upgrader has its own integration suite
  (`server/integration/scene-upgrade.test.cjs`), with the upgrader on.** A
  capture is held past the worker's turn: no scene pass may run on top of it.
  Once released, the set lands, keeps its three seconds of grace and is then
  upgraded — one detection, one capture and no second probe — while the read
  route reports the pass as pending and a second open adds no process. An
  undecodable source is never upgraded and spawns nothing after its one
  probe. Five mutations, one per change, each red; "ignore the busy job" is a
  race and fails on any of three assertions, one of them the upgrade's
  `rmSync` hitting the files of the process that just exited (EPERM, which
  the worker swallows).
- **Two integration tests pin the screenshot contract.** One holds the
  capture's completion and requires `shots/ensure` to answer `202` while
  FFmpeg is still running, the read route to say `202` meanwhile and a second
  open to add no process; the harness records for every spawn which responses
  had already left the server, so "FFmpeg started after the answer" is an
  observed fact rather than a timing taken on a shared event loop. The other
  requires exactly one capture process per set, with one input and one output
  per frame (plus at most the duration probe of a video nothing has timed
  yet). Every fix above is killed by its own mutation: eleven seeded, eleven
  red on the target assertion. The whole screenshot suite dropped from
  several minutes to about fifty seconds with the spawns gone.
- **`check-release`'s own test removes its template repository on every exit
  path.** It built one per run at module load and never removed it — the
  per-test checkouts were cleaned up, the template they were copied from was
  not — so 25 had piled up under `%TEMP%`. It is now removed on every exit
  path, and a startup sweep clears the ones whose process is gone or which are
  over an hour old.
- **The coverage thresholds were recalibrated once, for a new ruler.** Vitest
  4 with Rolldown and oxc changed the instrumentable statement, branch and
  line denominator, so the same 108 client modules measure differently:
  thresholds moved from 88 / 87 / 78 / 88 to 79 / 73 / 80 / 82 (statements,
  branches, functions, lines — functions ratcheted up). v8 and istanbul agree
  at ~83% lines on the new toolchain. It is a new baseline, not lost coverage,
  and this entry is the record `vitest.config.ts` promises for every change to
  the ratchet (`d961cb2`).
- **CI tolerates slow runners, within recorded limits.** The duplicates
  engine, the HLS and share pages, the convert-cache fixtures and the
  hour-scale scan estimate each got a wider budget, a platform-honest skip, or
  an assertion that no longer reads encode timing; `docs/ci-budgets.md` lists
  them (`954e0e9`, `dacbc6e`, `f9c60f7`, `e6da4c4`, `dd9485f`).
- **New or extended suites for the fixes above**: the library watcher
  (`server/core/scan-watch.test.cjs`), model installation
  (`server/core/face-engine.download.test.cjs`), the JSON error middleware
  (`server/error-middleware.test.cjs`, which also pins the generic JSON 500
  that no test had reached), the player's subtitle hook, the history page and
  the list row.

## [0.3.3] - 2026-12-13

### Security

- **A transient model-download failure actually retries now.** `downloadArchive`
  used to collapse every source's failure into one non-retryable error, so the
  three-attempt loop and each response's `retryable` verdict were dead code:
  a 500 or a truncated archive gave up immediately. The aggregate now carries
  "retryable if any source was", while an all-404 refusal still stops at once.
  Eight tests drive the transport, clock and data directory in a VM: success
  and extraction, three retries with `.part` cleanup, non-retryable stop,
  concurrent join, the force/no-op/409 decision and the route wiring.
- **A wrong PIN says so where it was typed.** The 403 fallback added in
  `b80c27c` reopened an empty PIN prompt for every refusal, so a typo got no
  feedback at all — while the shared limiter's 429 still showed a toast. The
  switch route now answers a missing PIN and a wrong PIN differently
  (`This profile is protected by a PIN` vs `Incorrect PIN`); both still count
  toward the same login limiter and `hasPin` was already public to same-origin
  clients, so the split gives an attacker nothing new. The prompt stays open
  on a wrong PIN, shows `Incorrect PIN` under the field with the caret kept
  there, and clears the message as soon as the user retypes. The stale-`hasPin`
  fallback is unchanged: a missing PIN still opens the prompt. The E2E now
  asserts retrying in the same prompt instead of expecting the old toast text.
- **No known production advisories ship, and the release gate proves it.**
  `npm audit --omit=dev` reported seven advisories (one critical:
  `proxy-addr` 2.0.7, the `req.ip` trust boundary itself; plus body-parser's
  compressed-body DoS, qs, react-router, source-map-js and
  postcss-selector-parser). All are fixed in semver-compatible releases; the
  one `npm audit fix --omit=dev` could not reach is `qs`, pinned by Express's
  `~6.14.0` range, so a `qs` override closes it without a breaking Express
  upgrade. Production audit is now 0. `scripts/check-release.mjs` runs the
  audit itself (against the public registry, which is the only one serving
  advisories) and fails the release on any production advisory — or when the
  audit cannot be reached. Six unit cases cover the new gate, including
  fail-closed on an unreachable registry.
- **Four write endpoints join the same-origin gate.** `POST /api/videos/:id/hls-prewarm`,
  `POST /api/videos/:id/cast-token`, `POST /api/videos/:id/offline-prepare` and
  `DELETE /api/videos/:id/offline-file` had no `isTrustedWriteRequest` check.
  Prewarm was the real hole: it reads no body and required no content type, so
  a cross-site `<form action>` — which a browser submits without any preflight —
  could start an encoder run on every LAN visitor's host. The other three were
  narrower than they looked (the answer to cast-token cannot be read cross-origin,
  offline-prepare already insisted on JSON, and a cross-origin DELETE never gets
  its preflight), but they now carry the same check. Prewarm and cast-token stay
  open to viewers — the manifest GET starts the identical transcode for anyone
  who may watch — while the offline pair keeps its manager requirement. All 120
  mutating routes were audited; these four were the only ones without a
  same-origin or stronger host-only check.
- **The trash list is host-only.** `GET /api/trash` named the original absolute
  path of every deleted file for anyone, viewers and password-less LAN clients
  included, while every other route on the same resource was host-only. It now
  answers 403 off the host, and the store only asks for it as the host (a LAN
  client no longer collects a 403 toast on every load).
- **LAN trust can be revoked in the app.** "Trust this network" was a one-way
  door: `setLanTrusted(false)` existed and had no caller. The Access Password
  section now shows "Stop trusting this network" while the network is trusted
  (confirmation included; when the page itself was opened through a LAN address
  it names the `localhost` URL to reopen, because the listener returns to
  loopback the moment the answer has left). Host-only, persisted, and the
  first-run banner comes back with the question open again. A trust forced by
  `VIDEOVAULT_TRUST_LAN=1` cannot be revoked this way; `/auth/status` reports
  `lanTrustedByEnv` and the panel explains instead of offering the button.
- **Rate-limit buckets follow the declared proxy hop count.** `clientKey()`
  always took the last `X-Forwarded-For` entry, so behind two proxies every
  device shared the one bucket keyed by the proxy they all went through — one
  device failing eight logins locked the whole household out for 15 minutes. It
  now uses the hop-resolved `req.ip` (the same address the local-control gate
  judges) and falls back to the socket only when that is not an IP literal.
- **A malformed share cookie is no cookie.** `decodeURIComponent` on the share
  grant cookie had no `try/catch`; a bare `%` turned every page of a
  password-protected share link into a 500 for that browser. It is now treated
  as absent (401, password form). The grant table is bounded on all three
  sides: at most 50 grants per link (oldest evicted), dropped at once when the
  link is revoked, and pruned with the link list when a link expires.
- **Cast tokens do not outlive the access password.** The signing secret is
  rotated whenever the access password changes, so a token minted while the
  library was open stops working the moment a password goes on — the same rule
  live sessions already followed.

### Changed

- **The phone top bar wraps instead of clipping its controls.** One `h-14`
  row with full text on every button needed ~800px at 375px, and the shell's
  `overflow-hidden` cut off Add Folder and the member switcher with no other
  entry point. Search now owns a full-width row on phones with `min-w-0`, the
  controls wrap to a second row, Select/Add Folder keep icons only under `sm`
  with `aria-label`s, and the member name gives way to the avatar. A 320px E2E
  checks every header button is inside the viewport and the switcher opens.
- **The Docker image gets the same slimming as the Windows package.** The
  runtime copied the whole tree left by `npm ci --omit=dev`, so every frontend
  library and every other platform's native binaries (~340 MB) were pulled,
  built and stored by NAS users for nothing. The dependency stage now prunes
  with `scripts/prune-node-modules.mjs` — the same whitelist module the
  Windows packager uses — for linux/x64/glibc, and the runtime runs the
  packager's two load probes as `RUN` steps so a missing import fails the
  image build instead of the user's first start. The pruner is parameterized
  by platform/arch/libc (win32/x64 for the package, linux/x64 for the image,
  linuxmusl for an alpine image) and has six unit cases. On this machine a
  real 646.9 MB `node_modules` pruned to 161.7 MB, with native modules still
  loading.
- **The Windows package carries what the server loads, not everything npm
  installed.** The packager copied every dependency and let
  `npm prune --omit=dev` trim it — but one dependency list serves both the
  app and its website, so the package shipped the frontend's runtime
  libraries (lucide-react, hls.js, react-dom, react-router: ~85 MB the server
  never imports), onnxruntime-node's four other platforms (224 MB beside the
  64 this package loads), better-sqlite3's other prebuilds and its whole gyp
  source tree (~25 MB), the dev install's Vite cache (14 MB), and a 12 MB
  coverage directory inside a package nothing imports. The zip was 208.6 MiB
  and its unpacked tree 619 MB, which pushed every Gitee release onto three
  split volumes under the 100 MB attachment cap and left about four versions'
  worth of room in the repository's 1 GB budget. What ships now is the
  lockfile closure of the server's direct dependencies (139 packages), each
  native addon cut to its win32-x64 binary, and no `.d.ts`/`.map` files —
  nothing loads them. The package-level probes (native modules load, then
  the whole route graph loads through tsx) run against the finished tree, so
  a package this list misses fails the build on the release machine instead
  of on a user's. Unpacked: 619 MB → 254 MB; the zip (7-Zip's zip writer,
  about 4% tighter than Compress-Archive, via the `7zip-bin` dev dependency)
  lands at 94.3 MiB / 96.6 MB — a single Gitee attachment again, with the
  split-volume recipe kept as the fallback. fluent-ffmpeg turned out to be
  imported by nothing at all and left the dependency list.
- **`server/core/data.ts` is split by responsibility.** At 2,513 lines it was
  the largest single file in the repository, and 14 lines longer than at the
  previous review. It is a 58-line facade now: `data-core.ts` holds the shared
  in-memory state and the database lifecycle, and nine modules beside it hold
  the persist writers — library rows, video metadata, faces, collections,
  watch progress and play events, the search index, the cache census, the
  datasets outside AppData, and backup restore. Nothing was rewritten. All 161
  top-level statements were carried to exactly one file, and `./data` exports
  the same 102 names with the same value/type kind as before, so not one
  importer changed. The startup call stays in the facade and still runs after
  every other module has evaluated. Two groups share a file on purpose: the
  recycle-bin stash is the one dataset outside AppData that lives in memory and
  `persistAllData` is one of its writers, and an imported binding cannot be
  assigned from a second module. Thirteen comment lines were reworded or
  removed where the move itself made them untrue (position words such as "the
  persist helpers below", and a dead-zone justification for `cacheStatsMemo`
  that no longer holds once it has a module of its own).
- **`src/components/video-card.tsx` gives up its cover, its badges and its
  progress bar.** `Thumbnail` — with its load scheduler, session caches and
  hover preview — moved to `video-thumbnail.tsx`, the five overlay components
  to `video-badges.tsx`, and `WatchProgressBar` to a file of its own. The card
  went from 1,282 to 757 lines and keeps the two views and the tag dialog. All
  27 top-level statements were carried verbatim and no comment changed.
  `Thumbnail` is still exported from `./video-card`, so its five importers and
  the six tests that mock the module are untouched. One export was added, a
  type only: `VideoCardProps`, which `DuplicateLinks` takes and could not
  reach from another file otherwise.
- **The server's test hooks are no longer in the production entry.** 162 lines
  of `module.exports.__test = { … }` sat in `server/index.ts`, next to imports
  only they used. They are built by `server/test-hooks.ts` now and registered
  from the entry's CommonJS guard alone — the branch the packaged app never
  takes, since it runs the entry as ESM under `"type": "module"`. The entry
  went from 829 to 652 lines and imports what it uses. A test boots the bundle
  both ways: with no `module` at all, as production does, and with the one the
  harness provides. `linkableAllowedHosts()` in `core/access.ts` is gone too —
  defined, exported, never called.

- **Settings is split into Common and Advanced.** The panel used to stack all
  sixteen sections on one long page, which buried the four things a new user
  actually needs. It now opens on Common — Video Folders, Appearance &
  Language, Access Password, About — and an "Advanced" disclosure in the rail
  expands the rest in place (the choice is remembered). A search box at the top
  of the rail finds a section by label or by keyword in either language
  ("password" → Access Password, "缓存" → Derived Caches, "chromecast" → LAN
  Sharing) and reaches across both tiers.

- **Settings sections are deep-linkable.** `?settings=<id>` on the library route
  opens the panel on that section and reveals its tier if needed (so a link to
  `?settings=transcoding` works even when the user last left the panel on
  Common). The active section is written back to the same parameter as you
  scroll or click (replace, no history entries), and closing the panel removes
  it — a bookmark or a shared link lands exactly where the sender was.

- **Low-risk actions no longer ask for confirmation.** Risk is now graded:
  - **L0 — reversible, takes effect at once with an Undo toast** (7s window):
    adding or removing a tag on one video in the player (this was the worst
    offender — every single tag click raised an identical dialog), and deleting
    a smart collection (only the saved search goes; Undo recreates it from its
    name and criteria).
  - **L1 — batch operations keep one confirmation** for the whole batch, with
    the impact spelled out (how many, what gets overwritten). Unchanged.
  - **L2 — irreversible operations keep the strong confirmation** and the
    explicit consequence text: recycle bin / permanent delete / discarding a
    restore record, clearing history or statistics, importing a backup over the
    library, deleting face clusters or classification tags. Unchanged.
  An Undo is offered only when the action really can be taken back; the
  single-item deletes that cannot (an offline copy has to be re-downloaded, a
  revoked share link cannot be un-revoked, a cleared watch state is gone) keep
  their confirmation.

- **The settings panel and the first-run banner agree with each other.** The
  panel is a tab of its own and the banner lives on the Videos tab, so the
  banner was never mounted to hear the `vv:security-changed` event the panel
  dispatches, and it remounted with the boot-time posture: it still offered
  "Trust this network" after the network had just been trusted, showed the
  loopback warning after a password went on, and stayed silent after a password
  was removed. Every password/trust answer is now written into the shared client
  posture the banner reads on mount. In the same section a trust that was saved
  but pinned by `VIDEOVAULT_BIND=loopback` is reported as a warning (as the
  banner already did), and the status line no longer claims every device can
  browse while the server is pinned to the machine. Found while driving the new
  revoke control in a real browser.

- **Switching member no longer reloads the page.** The member menu called
  `window.location.reload()`, which threw away the multi-selection, the open
  dialogs and whatever was playing (the scroll position and the URL filters
  already came back through sessionStorage and the address bar). The store now
  performs the switch: it flushes the offline progress parked for the old
  member, flips the profile cookie, re-reads exactly the window of rows that
  was loaded — same pages, same order, so the scroll position holds — and
  bumps a `memberRevision` for everything that reads member data of its own:
  the History page's stats and entries, the player's recommendations, and the
  open video, which asks the server whose record it now has and offers
  "resume" only if the new member left it mid-way. A refused switch (wrong
  PIN) rejects and changes nothing; a switch that succeeded but whose rows
  could not be re-read falls back to the reload. The menu also says what a
  member is: the library password is shared, a member is not a separate
  sign-in, and switching only changes whose progress, ratings and favourites
  this browser records.

- **Off Chromium the player offers "Download to device", not an in-app offline
  copy.** On Safari and other engines the save button still read "Save an
  offline copy (may not play offline in this browser)" and then toasted
  "Offline copy saved" — an offline promise, next to the plain download link,
  with two controls meaning different things. The in-app copy is now offered
  only where it is known to play (Chromium). Everywhere else the header has
  one download control, "Download to device", named for what it does, and the
  History page's "Cache recent plays" — which writes the same copies — is off
  there too. Settings → Offline Content is split accordingly: "In-app offline
  copies (Chromium)" (the Cache API list; where copies are not offered it says
  so, and copies saved by an older build can still be removed) and "Downloaded
  to device", the notes of the downloads started from this browser, with
  "download again" and "forget". The notes say what they are: a web app cannot
  see the Downloads folder, so it cannot list, play or remove the files.

- **The language setting names its range.** The entry said "Language" while
  the dictionary covered the tabs and the Settings panel. It is "Navigation &
  settings language (Beta)" now, with one line under it listing what follows
  the choice and what stays English. The dictionary grew by four strings for
  this round and nothing else — the range note itself and three for the
  phone's section sheet (64 → 68 keys); finishing the rest of the interface
  is a batch of its own.

### Fixed

- **Duplicate detection silently found nothing when the library path reached
  the engine through a path alias.** Windows alias forms — an 8.3 short name
  (`C:\Users\RUNNER~1\...`), a subst drive, a junction — resolve through
  `realpath` to a different string while naming the same directory, and the
  snapshot walker and file validator compared those strings literally: every
  directory was rejected as "Unsafe directory" and every file as "Unsafe video
  path", so a scan on such a layout always ended with "No identical files
  found." Containment is now judged between resolved paths on both sides — the
  resolved file must live inside the resolved root — which still catches every
  symlink escape while accepting alias forms of a real library. Found on
  GitHub's windows runners, where TEMP itself is a short path.

- **Clicking a member right after setting its PIN hit a 403 instead of the
  PIN prompt.** The toast announcing the new PIN appeared before the list
  refresh landed, so a click in that window went through the no-PIN branch:
  the switch was sent, refused with "This profile is protected by a PIN",
  and the only thing on screen was the error. Both ends are closed now.
  Every mutation endpoint already answers with the member's current shape,
  and the switcher applies that answer in place — set/remove PIN, rename,
  create and delete rewrite the local list before the reload reconciles
  behind it — so the window is gone, not shortened. And if staleness ever
  finds its way back, a switch refused for PIN protection opens the prompt
  for the member the user actually clicked instead of stopping at the
  error. The held-response repro (the duplicates suite's route technique,
  service workers blocked) is an end-to-end test now: red on the old build
  with the switch hitting 403 and no prompt, green on both engines.
- **The face-model download could not finish on the network this app is
  aimed at.** The single URL pointed at github.com's release page, and from
  networks where github.com is unreachable the download died after three
  tries, leaving Faces stuck at "missing" behind one opaque line. The
  download now tries the GitHub API asset endpoint first — api.github.com
  and its asset CDN host answer where github.com does not, handing out the
  same archive (275,951,529 bytes ≈ 263 MiB) through a 302 — then the
  release-page link, then `VIDEOVAULT_MODEL_URL` for deployments with a
  mirror of their own, and the failure message names every source it tried
  and why each one failed. Weights can now be imported from disk too:
  Settings → Face Recognition Engine → "Import zip" browses the server's
  disks for a buffalo_l.zip fetched elsewhere and runs the same strict entry
  checks as the download path. The documented sizes now match the archive
  (the "~280 MB" comments and "190 MB" claims matched neither the zip nor
  its contents).
- **The release gate assumed the GitHub mirror shares Gitee's owner name —
  and that owner on GitHub is someone else.** The mirror plan needs
  `github.com/angelowang-gh/VideoVault`: `angelowang` on GitHub is a
  different person's account (registered 2012), so the name the checklist
  asked for could never be created; and once the right name exists, the gate
  would have failed on the runner's first step twice over, comparing origin
  with both `UPDATE_REPO` (the Gitee repository the update check reads) and
  the systemd unit's Gitee URL. Every repository URL is now paired with the
  declared name of its own host instead of with origin: a Gitee URL must be
  the repository the update check reads, a GitHub URL must be the mirror
  constant `angelowang-gh/videovault` (checked on the local `github` remote
  too), and the unit's Documentation= stays a Gitee URL wherever the gate
  runs. The checklist names `angelowang-gh` throughout; the ghcr.io image
  follows `GITHUB_REPOSITORY` to `angelowang-gh/videovault` on its own.
- **The API-latency alert fired without naming the host, and without the
  labels every other alert carries.** `VideoVaultApiSlow` summed its buckets
  `by (le)`, which leaves nothing for the alert to be labelled with — so it was
  the one alert of the seven without `job` or `instance`, an Alertmanager route
  that matches on `job` would never have received it, and its description read
  "1 in 20 API calls on  has taken longer than two seconds", with a hole where
  the name goes. An alert is labelled with whatever its expression leaves, so
  the sum keeps both now (`sum by (job, instance, le)`). The numbers do not
  move: the selector already pins `job`, and the scrape config gives the job a
  single instance. Found by running the rules through promtool's rule engine
  for the first time; the parse check passes both versions, which is the
  difference between the two.
- **"Scan for duplicates" on the Duplicates page could be clicked with nothing
  happening, ever.** The button was disabled only while a scan was running.
  The engine behind it dropped the click without a word whenever the library
  snapshot was not in yet or a library refresh was in flight, and a request it
  had accepted was cancelled the same way by the next refresh, a filter
  change, or the library changing under it. This is the browser-suite flake
  that earlier rounds put down to machine load: a twin restored from the
  recycle bin takes about 2.4 s on Windows, its refresh landed after the
  click, and the page sat idle for the rest of the test. A check-all is now
  the user's request until it runs or something says why not. It waits for
  the snapshot and goes out against the library it finds, survives refreshes
  and filter changes while unsent, and is sent again after a failure — the
  message said "retrying" while nothing did. It still gives up, with the
  reason, when the check is paused or the library changed under the request
  already sent. The page disables its button only for what the engine refuses
  (no folder, a paused check), shows a waiting or submitting state in between,
  and shows the check's errors, which had existed only in the sidebar's
  tooltip. Seven engine tests cover the check-all for the first time, five of
  them red on the old engine. An end-to-end test holds the status requests so
  that the click lands before the snapshot exists; it failed on the old build
  and passes on both engines, as does the resolve test that used to flake.
- **The release gate would have failed on its first real run.** Neither
  workflow had ever executed: the repository's only remote was Gitee, and
  `.github/workflows` runs on GitHub alone. `release.yml` starts with
  `check-release`, and on a GitHub runner `actions/checkout` names the
  origin `https://github.com/angelowang/VideoVault` — no `.git` suffix, and
  not the host the systemd unit documents. The gate demanded both. It now
  compares repositories by owner/repo, which is what the update check, the
  unit and the two remotes share; a test builds the runner's exact checkout
  shape and failed on the old gate. The workflow also publishes the zip's
  `.sha256` beside it, in the form `release:win` writes.
- **The HLS cache stamp reads the file, not its label.** `source.json` beside a
  finished ladder recorded size, mtime and the encoder settings, and nothing
  about the bytes. Every copy tool worth using carries timestamps along
  (robocopy, `rsync -t`, `cp -p`) and `touch -r` sets them by hand, so a file
  replaced in place at the same size kept being served as the old transcode.
  The stamp (version 4 now) carries a SHA-256 of the first and last 64 KiB of
  the source — the whole file when it is no longer than 128 KiB. That is two
  short reads per master-playlist request, where hashing a multi-gigabyte file
  on every play would not be affordable. Every ladder written before this is
  retired by its version alone and rebuilt once, on its next play. A source
  that cannot be read yields no stamp, so nothing vouches for it. The limit,
  stated: a change confined to the middle of a file is outside the sample, and
  no re-encode produces one.
- **A folder that is half copied no longer gets remapped.** The remap reported
  the videos missing at the new location and went on to rewrite the configured
  folders anyway; the next scan then took those videos for gone, and the
  orphan cleanup — which scrubs the daily backups too — could erase their
  records for good. A job with anything missing now ends `blocked`, with
  nothing written. The dialog says what to do: finish the copy and check again
  from where it stands. `force: true` ("Remap the N found") commits the videos
  that are there; the others keep their records under the old id, are listed
  in the orphan report at once, and should the files turn up later they come
  in as new videos without their metadata — the dialog says that too, before
  the click. `force` has to be the boolean: `"yes"` and `1` are a 400.
- **A Windows recycle-bin operation took 10–25 seconds, and under load it
  failed.** Every delete ran three full PowerShell scans of the bin (quota,
  verification, and the restore's own search), each reading every `$I` record
  on every volume, and the restore script then polled for up to 30 seconds. On
  this machine's bin of 26,462 records a single-file delete went from 23.5 s to
  **1.7–1.8 s**, a restore from 6.6 s to **2.0–2.1 s**, a purge to 4 ms. What
  replaced the scans:
  - *Verification* lists the bin's `$I` names before the delete and reads only
    the records that appeared since (about 40 ms at 52,000 entries). A record
    can reuse a name the snapshot already held — six random hex digits against
    26,000 existing names is about one delete in 700 — so a file the diff does
    not account for is confirmed against the live records of its volume before
    it counts as permanently deleted. The verdict is never weaker than the old
    full scan; only the common case is faster.
  - *Restore and purge* go straight to the `$I` record stored with the trash
    row (`recently_deleted.recycle_record`, added automatically to existing
    databases). Rows from before the column, and records that no longer
    describe the file, fall back to searching the file's volume — 5.8 s here,
    once per such row.
  - *Quota* reads the capacity from the registry alone and caches it for ten
    minutes. The old lookup compared a whole device id against a key named by
    volume GUID, so it never matched and `maxBytes` was always null: the
    "recycle bin full" precheck had never refused anything. Now it reports
    27.0 GiB for `C:` here. The used bytes are counted by Node once at startup
    (about 5 s in the background, never on a request), corrected by every
    delete, restore and purge, and re-counted when the figure is a minute old.
  - Two facts about the real shell, measured with 10 ms polling, are now
    covered by tests that imitate them: the `$I` record is written 33–41 ms
    **after** the delete call returns, so the proof is repeated over the first
    second; and the shell's restore verb moves the file back but leaves the
    `$I` behind for good (51 orphan records were in this bin, one per restore
    the E2E suite had ever performed). A restore now removes the spent record,
    and a record without its content file is neither found nor counted.
  Each delete, restore, purge and duplicate resolve writes one line with the
    duration of every stage, so a slow one can be attributed from the log:
    `[recycle] batch delete of 3 file(s): quota 0ms, delete 1614ms, verify
    41ms, total 1697ms`.

- **A slow recycle-bin operation no longer looks like a hang.** Deleting,
  restoring, purging and resolving duplicates show a notice only when the call
  is still running after three seconds — "Still working — a large recycle bin
  can take a while to answer" — and take it back the moment the call settles,
  whether it succeeded or failed. A call that answers quickly shows nothing.

- **A settings deep link only worked inside the panel's own unit test.** The
  page deleted `?settings=` whenever the panel was closed — including at the
  moment a link loaded, before the panel had mounted to read it. The page now
  starts on the panel when a link is present, treats a link that arrives later
  as a request to open it, and strips the link only once a panel that was on
  the page has closed. Landing also holds: on the short Common page the linked
  section cannot reach the top strip, and the scroll observer used to move the
  highlight (and the address bar) to the section above it at once.

- **The first-run banner's "Set a password" opened Video Folders.** It asked
  for the panel without naming a section. Entry points now write the link
  (`?settings=access` for the banner, `?settings=folders` for "Advanced: add
  by path") and the page opens the panel on it — also after the user left the
  panel through the tab strip, when the panel was still flagged open and a
  plain "open settings" changed nothing.

- **The subtitle menu's offset, size, background and upload controls could not
  be clicked.** They rendered below the popover in normal flow, under the
  menu's own full-screen click catcher, so any click on them only closed the
  menu. They now live inside the popover, which grew to fit them and scrolls
  on a short screen. The regression test drives a real browser, because a
  DOM-level click never showed the problem.

- A filter edit no longer drops the `?settings=` deep link from the address
  bar: the query is rebuilt from the filter state, which did not know that key.
  The carried value is now passed through, and every filter-owned key is
  cleared before a rebuild so a stale copy can never re-parse as filter state.

- **The GitHub release body was the whole CHANGELOG.** `release.yml` passed
  `body_path: CHANGELOG.md`, so a release page presented `[Unreleased]` and
  every earlier version after it as that release's "what's new". The workflow
  now writes only the pushed tag's own section
  (`node scripts/release-notes.mjs <tag> --out release-notes.md`) and publishes
  that. The same module produces `release/RELEASE-NOTES-<version>.md` locally,
  so both release paths read one definition of "this version's notes" instead
  of two copies of the same parser.

- The remove button on a classification-list entry (Countries, Scenes,
  Persons) was an icon with no accessible name. It is announced as
  "Remove <entry>" now.

- **On a phone, Select mode hid the cards it was there to tick.** The batch
  bar wrapped its dozen actions into a column about half the screen tall, and
  the first-run banner — its two actions kept on one line — squeezed its
  sentence to a word or two per line, growing to two thirds of the height and
  leaving the grid a 125 px strip underneath. The banner's actions now wrap
  under the sentence and the bar is one scrollable line along the bottom.
  Measured at 412×839: the library went from 125 px to 571 px of height. The
  phone E2E for Select is what found it.

- **The player header ran off the left edge of a phone.** Up to a dozen icon
  controls sat on one line anchored to the right. The row wraps inside the
  screen now, and each control carries a name that says what it opens
  ("Playback speed, 1x", "Chapters, 3", "Audio track, eng") where an icon or a
  bare value used to be the whole name.

- **The backup timestamps no longer reset at every restart.** `lastBackupAt`
  and `lastBackupVerifiedAt` were two variables in memory, so the first
  scrape after a start read `videovault_last_backup_timestamp_seconds` as 0
  — "never backed up" — however recent the newest file on disk was. An alert
  on backup age fired for nothing after each restart, and one adjusted to
  tolerate the first readings would have missed a backup that really stopped
  in a process that restarts daily. At startup the newest
  `videovault.db.bak-*` in the backup directory is read back into both (the
  stamp is in the file name; a value the process already holds is never
  lowered, and a legacy `app-data.json.bak-*` does not count).
- **`videovault_videos_total` counts what the library lists.** It was the row
  count of the library snapshot, which carries an offline disk's videos
  forward on purpose — so a detached drive made the number jump while
  nothing had gone from the UI, and a dashboard could not be reconciled with
  `/api/videos`. The gauge now follows the listing's rule: an offline root's
  and an unreadable subfolder's videos are not in it. It reads the rows the
  list route already holds in memory when they are current and otherwise
  filters the snapshot by the online roots, so a scrape never walks a folder.
  The cost of reading instead of walking: a subfolder that became unreadable
  is excluded once a walk has recorded it — between a restart and the first
  listing it is still counted.

### Added

- **The derived view is its own context, and the grid and sidebar read it
  instead of the whole store.** `computeView` now takes the narrow fields it
  actually reads (view preferences, the library envelope, two catalog lists)
  instead of the entire state, and the provider publishes its output as
  `useDerived()`. The grid and the sidebar — the two components that render
  from the census — migrate to it plus their other domains, so a selection
  toggle, an opened settings panel and a member switch no longer re-render
  the census facets or the grid shell. `addScanPath` joins the stable
  actions. Render-count tests pin the isolation: a filter keystroke moves
  only the view domain; a watch write moves library and derived but not
  catalog, selection, actions or the member revision.
- **The history page and the chapter navigation follow the same shape.** The
  history page reads the library rows, the member revision and its two write
  actions through narrow subscriptions (`useLibraryData` /
  `useMemberRevision` / `useStoreActions`), so tag edits and selection
  toggles stop re-rendering the play-history table. The chapter menu and the
  jump-forward/back navigation move into the timeline hook
  (`useTimelinePreview` now returns `seekToTime` / `jumpChapter`), with five
  unit tests covering the offline chapter list, the skip-you-own-cut rule
  and the rewind-to-start clamp.
- **The interaction-heavy surfaces read the store through view and selection
  domains too.** The provider publishes the view preferences and the selection
  workspace as their own contexts (`useViewPrefs` / `useSelection`), and the
  stable-actions context widens to everything the batch bar and the top bar
  need. The top bar, the batch action bar, the filter URL sync and the smart
  filters migrate off the merged context: a library write, a watch update or
  a member switch no longer re-renders the search box or the selection
  toolbar. The render-count suite grows to cover it — a filter keystroke
  re-renders only the view domain; a selection toggle only the selection
  domain; opening settings re-renders none of them.
- **Cards read the store through domain contexts, and memo skips them when
  nothing they read moved.** `VideoCard`, `VideoListItem`, `Thumbnail` and the
  series chip were subscribed to the entire merged context, so a selection
  toggle or an opened settings panel re-rendered every card on the grid. The
  provider now also publishes the library, catalog and actions domains as
  their own contexts (the actions value is stable by construction), with
  `useLibraryData` / `useCatalog` / `useStoreActions` as the narrow
  subscriptions; `useApp()` is unchanged for everything else. `VideoCard`,
  `VideoListItem` and `Thumbnail` are `memo`'d and migrated. Four context
  tests count real renders: a selection toggle or a watch write leaves the
  catalog and actions subscribers untouched, opening settings leaves all
  three untouched, and a parent rerender with identical props renders the
  memo'd card zero times.
- **The player page hands its three inline capabilities to dedicated hooks.**
  `video-player.tsx` (1310 lines) still carried subtitle discovery/remembering/
  upload/online-search, the decode-failure escalation ladder (native → lossless
  remux → fallback panel) and the playback clock inline. Each is now a hook
  with its own suite: `usePlayerSubtitles` (track discovery, per-video
  remembered pick, auto-pick chain, uploads, OpenSubtitles search),
  `useDecodeFallback` (failure ref guard, retry ladder, remux progress) and
  `useProgressReporter` (periodic/pause/pagehide saves behind the resume
  guard). Fourteen new tests drive them — the progress clock against fake
  timers and a plain-object element, including the remount rebinding that
  once silently stopped saving. The page drops to 1044 lines and keeps its
  behaviour: HLS/player E2E and the player component suites all pass.
- **The store is split into domains: library, catalog, view, selection, ui,
  member.** One `useState<AppState>` meant every write — a filter keystroke, a
  watch-state write-through, a tick of the batch-move poller — spread and
  rewrote all 25 fields through one giant updater, churning identities across
  domains that had nothing to do with each other. Each domain is now its own
  atom with a narrow patch updater; `setFilter` touches the view atom, a
  progress write touches the library atom, and the context value is a memo.
  `useApp()` and `AppState` keep their exact shapes, so no consumer changed.
  Five seam tests pin the boundaries: a filter update leaves row and catalog
  identities alone, a watch write moves only the library atom, selection stays
  inside selection, the settings flag stands alone, and a member switch
  replaces the rows instead of keeping the previous member's window.
- **The language setting covers the action surfaces, and a gate keeps the
  dictionary honest.** The first slice beyond navigation/settings brings the
  shared confirmation buttons, notification dismissal and the whole batch
  action bar (including its three dialogs) into both languages, with a
  `formatCount` / `formatDate` / `formatDuration` trio so components stop
  concatenating sentences. `scripts/check-i18n.mjs` (also `npm run
  i18n:check`, wired into ci.yml and `test:all`) rejects a `t()` key without
  an entry, an entry missing en or zh, and mismatched `{placeholders}`;
  `t()` itself logs instead of silently falling back. The entry still says
  Beta and names its exact range; the library, the player and the lists stay
  English for now. Component tests read the bar and the confirmation box back
  in Chinese.
- **`check-release --require-tag`: a missing `v<version>` tag is a failure.**
  The gate treated it as a note, and the 0.3.2 package was built exactly that
  way — `package.json`, the lockfile, the CHANGELOG section and
  `build-info.json` all said 0.3.2, no tag existed, and the script printed
  "consistent". The flag is always on in `release:win` (before the build and
  against the finished package) and in the release workflow, where it also
  catches a pushed tag that is not this version's. `check-release.test.cjs`
  grows from 17 to 22 cases; `scripts/release-notes.mjs` has its own suite of
  ten.
- The release workflow and `release:win` call `node scripts/check-release.mjs`
  directly instead of `npm run release:check -- <flags>`. npm only forwards
  what follows `--`, and PowerShell 5.1 removes that `--` before npm sees it,
  so `--skip-package` never reached the script and the quick check silently ran
  as the strict one (measured on Windows PowerShell 5.1).
- `docs/release-checklist.md`: the five-step manual release for Gitee, the
  only remote. It records what the code cannot show. The update check reads
  Gitee's *releases* (`/releases/latest`), and as of 2026-12-01 the repository
  has tags v0.2.0–v0.3.1 but no Release at all — the API answers 404, so
  "Check for updates" has never worked for any version. The community-plan
  attachment limit is 100MB per file against a 208.6 MiB zip, with a
  split-and-rejoin procedure that was round-trip tested. And a release must be
  built from the tag's own checkout, because `build-info.json` records the
  commit.
- `package-windows.mjs` copies `node_modules` with `dereference: true`. A
  `node_modules` that is a junction (a release worktree reusing the main
  checkout's install) used to be recreated as a link inside the package: `EPERM`
  where the symlink privilege is missing and, where it is not, the packager's
  own `npm prune --omit=dev` ran through the link and removed the dev
  checkout's devDependencies. Verified on a scratch directory before and after.

- **A section sheet for Settings on a phone.** Under `md` the rail is not
  rendered at all, which left a phone on the Common four with no way to any
  other section. A bar above the content names the section on the page and
  opens a bottom sheet with the rail's own list — Common, the Advanced
  disclosure, the search — and picking one jumps and closes it. Focus opens
  on the current section and returns to the bar; Escape and the backdrop close
  the sheet without leaving Settings.

- **`/api/metrics` is a scrape target an operator can work with.** The
  endpoint had fourteen numbers and no latency: every request's duration was
  measured, written to the log and forgotten, so there was no P95 to graph.
  It now exports a request histogram for the API and stream requests the
  request log already timed,
  `videovault_http_request_duration_seconds{method,route}`, where `route` is
  the matched template (`/api/videos/:videoId`) and never a path — an id
  does not become a label, a path no route knows is `unrouted`, and past 256
  series new observations fold into `other` so nothing can grow the
  exposition without end. Alongside it: the data volume's free and total
  bytes, the transcode queue (pending, running, failures, HLS and remux jobs
  in flight, progress entries), decode failures, process start time and the
  per-cache file and byte counts — twenty-eight metric families in all. Two
  of them deliberately differ from the `/api/health` fields they mirror. A
  scrape never starts a cache census — that walk blocks for seconds on a
  large library — so the gauges report the last one and
  `videovault_cache_census_timestamp_seconds` says when it ran (0 until the
  first). And the scan-path gauge counts a folder with no verdict yet as
  unreachable, the fail-closed reading every destructive gate applies.
- **`VIDEOVAULT_METRICS_TOKEN`: a scrape token for a monitor on another
  machine.** `/api/metrics` was readable on the host machine or in a
  signed-in browser session, which for a Prometheus anywhere else means not
  at all — and a monitor has no business holding a session that can write. A
  request carrying the token as a Bearer credential is let through the
  password gate for that one GET and checked again by the route. The token
  opens nothing else (with it, `/api/videos` and every mutating route still
  answer 401), is never accepted from the query string, and is ignored with
  a line in the log when it is shorter than 16 characters.
- **`deploy/prometheus.yml` and `deploy/alerts.yml`.** The scrape config —
  a same-machine target, plus the off-host variant with the Bearer
  credential file written out — and seven alert rules: down for two minutes,
  database not writable, data volume under 5% free, a scan path unreachable
  for ten minutes (a restart's first probes never fire it), newest backup
  older than 48 hours, resident memory that grew by more than half and by
  more than 256 MiB over six hours in a process up for more than seven, and
  an API P95 above two seconds. Every threshold is in its expression; the
  ones that depend on the installation are marked CONFIGURABLE.
- **`check-release` reads the deployment files too.** It verifies that
  `docker-compose.yml` and `deploy/compose.remote.yml` tag the image they
  build `videovault:<version>`, and that `deploy/videovault.service` links
  to the same repository `origin` points at. Both had been wrong for three
  releases with nothing to notice (see Documentation).

### Documentation

- **The two READMEs stop saying Chromecast cannot write progress back.** Both
  said neither TV path records playback; the Cast sender has polled the
  receiver and reported through the same progress PUT as local playback
  since 0.3.2, with a switch in Settings → LAN Sharing (DLNA). The limit is
  DLNA's alone now, and the text names the one real Chromecast boundary:
  the reports come from the browser tab that started the cast, so once it
  is closed the TV keeps playing with nobody recording.
- **Where a deleted video goes, by platform.** "Moves to the system recycle
  bin" was true on Windows only; macOS and Linux use the app's own
  `data/trash`, which the desktop's bin does not show. Both READMEs say so,
  with what a delete costs on Windows. Measured on this machine's bin of
  26,000 records, three scratch clips through the real delete and restore
  routes: 6.05 s for a delete issued half a second after start — 4.1 s of
  it the quota precheck waiting for the background census — then 2.17 s and
  2.16 s; 2.0 s each when the first was issued 15 s after start.
- **The English README gains the duplicate-check mechanism and the scan path
  remap**, which had existed in Chinese only, and the remote access guide
  has an English edition (`docs/remote-access.md`) beside the Chinese one;
  each names the other and says to keep them in sync.
- **The deployment files describe the project they belong to.** The two
  compose files tagged the image `videovault:0.2.0`; the tag is
  `videovault:<version>` through `VIDEOVAULT_IMAGE` and moves with each
  release, because `docker compose up -d` reuses an image whose tag already
  exists. The systemd unit's `Documentation=` pointed at
  `github.com/your-org`; it is the Gitee repository now. The release
  workflow states its one platform, `linux/amd64`, in `platforms` and in a
  comment — the 0.3.0 notes had called the image "multi-arch-friendly", and
  no arm64 build exists. No `USER` was added to the Dockerfile on purpose: a
  bind mount keeps its owner, so the image cannot know which uid should run,
  and fixing one would strand every install whose data directory the root
  container created. The compose files take `VIDEOVAULT_RUN_AS` instead
  (default `0:0`, the previous behaviour), and the Dockerfile explains the
  choice where that line would be. The 0.2.0 notes list "the Docker image
  is not built in CI" as a known limitation; the tag workflow has built one
  since 0.3.0 — on GitHub only, which this repository does not push to.

### Tests

- **The store sandbox fixture finds the merged context by identity, not by
  nesting depth.** The provider now nests the domain contexts inside the
  merged store context, and the fixture assumed the outermost element was the
  store's — it silently read the actions context instead, failing 42 tests
  with "undefined" fields. The fixture walks the tree and matches the
  exported `AppContext` by identity (index.tsx exports it as a test seam),
  so the wrappers are free to reorder. The `VIDEO_VAULT_STORE_TEST_SOURCE=HEAD`
  negative control compiles `src/lib/store/index.tsx` (the old `store.tsx`
  path no longer exists), and the scan-layer link-cycle test skips with a
  stated reason on machines whose policy denies junction creation — the CI
  runners allow it, so the coverage stays exercised.
- **people / collections / history now have browser-level smoke tests.**
  These were the three largest tab pages with zero E2E coverage. One case per
  tab drives the People review entry points, creates/fills/deletes a collection,
  and records/clears play history — two engines, six green. The People case
  asserts the no-model empty state rather than faking face inference: no model
  archive is downloaded by this suite.
- **The alert rules are run through Prometheus's own rule engine.** Until now
  nothing had evaluated them: `server/observability.test.cjs` parsed the YAML
  and crossed the metric names against a live scrape, and neither can see a
  `for` that never elapses, an exclusion that excludes nothing, or an
  annotation naming a label the expression dropped. `deploy/alerts.test.yml`
  holds 16 cases for `promtool test rules`. Every rule fires on the scrapes
  that should fire it and stays quiet on the rest — a one-minute restart, 6%
  free, a fresh backup, flat memory, a young process, fast calls, and the two
  long transfers the rule leaves out — with each rule checked a quarter of a
  minute before its `for` runs out and again once it has, and with the label
  set and the rendered annotations compared in full. CI downloads a
  checksum-pinned promtool (v3.16.0) and runs `check config`, `check rules`
  and `test rules` in a job of its own. The other half, what promtool cannot
  see, is one more case in `server/observability.test.cjs`: every selector's
  labels and both route regexes are checked against a live scrape and against
  the routes the server really registers.
  Twenty-two mutations of the rules — every `for` shortened or lengthened, a
  selector spelled another way, each threshold moved across its case, the
  exclusion removed, the aggregation losing its labels again — were run
  against the tests on copies, and all 22 failed at the case built for them;
  eight of the same kind against the selector test failed there too. That run
  is also what showed the first draft of the file pinned its `for` values far
  more loosely than its comments claimed: a series such as `1x40 0x40` changes
  on its 41st sample, not its 40th, so "nothing at 11m" only proved that the
  rule waits 45 seconds, and one control still passed with its condition
  deleted outright. Every case was rebuilt on an exact timeline afterwards.
  What this does not say: no live Prometheus has fired one of these rules yet,
  and the CI job has not run. Its three commands were rehearsed on the
  development machine with the same promtool version (the Windows build of the
  same release, checksum matched against the published list); the Linux
  binary, the download and the unpacking have not been exercised.
- **The data modules are private to the facade, and the rule that says so is
  tested.** Before the split those names were private by module scope; reaching
  them is an import now. `no-restricted-imports` refuses `data-core.ts` and the
  other `data-*.ts` modules everywhere outside the family — `data-backup.ts`
  excepted, which was always a public module — for imports and re-exports
  alike. `scripts/lint-data-boundary.test.cjs` lints snippets through the real
  configuration in both directions, with the module list read from disk so a
  new `data-*.ts` module is covered without anyone adding it. The first version
  of the rule used a `regex` pattern, which only inspects imports; its own
  re-export case is what caught that.
- **Eleven mutations behind the HLS stamp and the remap's `blocked` state, all
  caught.** Dropping the sample comparison, hashing nothing, and leaving the
  cache version at 3 each fail a named test. The first cut of the stamp test
  passed the version mutation: the stamp it wrote back lacked the sample as
  well, so the missing field retired the ladder, not the version. It now
  plants each defect on its own, beside a control that a matching stamp keeps
  the ladder. Never blocking, always forcing, and taking a non-boolean `force`
  fail the remap suite, which also pins what force costs the videos left
  behind. Opening the CommonJS guard, or registering an empty hook object,
  fails the hook contract. A dialog that never sends `force`, never treats
  `blocked` as final, or sends it on "Check again" fails its component tests.
- **Coverage counts every client module now, not only the components.** The
  Vitest gate measured `src/**/*.tsx` alone, which kept 37 client `.ts`
  modules — `api.ts`, `offline.ts`, the player hooks, the store's selectors —
  outside the floor. Over `src/**/*.{ts,tsx}` (type-only modules and test
  scaffolding excluded) the suite measures 89.39% statements/lines, 88.77%
  branches and 79.73% functions, against 99.48 / 91.38 / 95.78 over `*.tsx`
  alone, and no file is at zero. The ratchet is reset to **88 / 87 / 78 / 88**,
  just under that baseline. The 180-line narrative that used to sit in
  `vitest.config.ts` quoted numbers no measurement had produced; it is gone —
  the table prints the baseline, and this entry is where ratchets are recorded
  from now on. The node:test suites in `src/lib` exercise several of the newly
  counted files but run outside Vitest, so those files show less than they
  have; porting them is the next ratchet. Still missing: a per-file floor, so
  emptying one mid-sized module does not pass on the strength of the rest.
- **`e2e/`, `vitest.config.ts` and `playwright.config.ts` are linted and
  type-checked.** A new `tsconfig.e2e.json` joins `tsc -b`, `npm run
  typecheck:e2e` runs it alone, and `npm run lint` covers the specs. The first
  pass found three real type errors in `hls-playback.spec.ts` (a locator's
  `evaluate` element is typed `SVGElement | HTMLElement`, so `muted`, `play()`
  and `currentTime` were not on it).
- **The release gate includes the browser suite and the first-play smoke.**
  `release.yml`'s verify job now runs the Playwright suite, and both it and
  `ci.yml`'s e2e job run `npm run smoke`, which had never been in any
  workflow. Both workflows only run on GitHub and the repository's sole remote
  is Gitee, so the gate that actually runs is the developer's: `npm run
  test:all` chains typecheck, lint, the three test suites, the build, E2E and
  smoke, and the release checklist names it as a precondition for tagging —
  `release:win` itself runs no tests.
- **The E2E fixture keeps the face pipeline and duplicate checks on.** With no
  models in its throwaway directory the face pipeline downloads nothing — it
  holds its queue until the settings panel asks — so the People page shows its
  real state instead of a switched-off feature; `E2E_FACE_MODELS=<dir>` seeds
  the models for a run that detects. Duplicate checks run as on a real
  install. Metadata backfill and scene upgrade stay off: they spawn ffmpeg
  for every clip at startup and compete with the specs' own transcodes.
- **New browser specs for paths that had none.** A member created, protected
  with a PIN, refused on a wrong PIN and switched into through the prompt
  (`members.spec.ts`); the DLNA "TV browses as" member changed and found again
  after a reload, sharing still off (`dlna-profile.spec.ts`); a classification
  list edited in Settings and read back after a reload
  (`settings-persistence.spec.ts`); a tag created, renamed and deleted on the
  Tags page (`tags.spec.ts`); a confirmed duplicate group resolved from the
  page, the copy left as a restorable record (`duplicates.spec.ts`, on two
  byte-identical clips the fixture now seeds); and the cleanup page's Recycle
  and Review-in-Duplicates actions actually clicked, on a clip reserved for
  the round trip (`cleanup.spec.ts`). Each spec restores what it changed, so
  the shared fixture starts the same way for the next project.
- **One HLS failure path runs on WebKit.** "A failing HLS manifest falls back
  to native playback" needs no ladder and passed there on its first run, so
  it left the Chromium-only group. "An unreachable stream" stays on Chromium
  by measurement rather than habit: with every stream route blocked, the
  Playwright WebKit build issues no media request at all, so that failure
  cannot be staged there — and its recovery is an HLS ladder.
- **The Windows recycle-bin branch is covered without touching the real bin.**
  `server/core/windows-bin.test.cjs` (11 cases) reads the `$I` record format,
  the name snapshot, and the matching rules from temporary files.
  `server/windows-recycle.test.cjs` (14) drives the branch's delete, verify,
  restore, purge and quota against a fake bin whose shell keeps the real one's
  timings: the content leaves before the call answers, the record lands
  afterwards, a restore keeps the record. The route fixtures in
  `video-files.test.cjs` and `duplicates-resolve.test.cjs` use the same fake
  (`test-recycle-bin.cjs`) through `VIDEOVAULT_RECYCLE_BIN_ROOT` instead of
  recognising PowerShell scripts by their text, and gain the round trip
  delete → restore → delete → purge through the stored record. The seam
  answers for volume roots only, and that is not a detail: the first version
  mapped any path to the fake bin, a lookup that passed a file path where a
  volume root belongs passed every test and returned nothing on the real bin.
  It surfaced only by measuring on the real bin, and the unit tests of the
  reader failed the moment the seam was tightened — four of them had the same
  mix-up.
- **A recycle-bin E2E teardown can no longer hide the assertion that failed.**
  The specs' `finally` blocks restore the clip they recycled, and on a loaded
  machine that request was reset at the socket; a reset thrown from a `finally`
  replaced the test's own error, so the report said `ECONNRESET` on
  `GET /api/trash` and nothing about what actually broke. `withCleanup` runs
  the teardown after the body failed and keeps its failure as an annotation on
  the test instead. Listing and restoring retry through a connection-level
  error, the record wait and the restore toast get 60 seconds, and the README
  and release checklist say not to run `test:all` beside another heavy job.
- **The security gates are pinned by tests that fail on the old code.**
  `server/security-gates.test.cjs` (6 cases) drives a foreign-origin form POST
  into each of the four endpoints on a password-less trusted LAN, checks the
  SPA and each role still get through, the trash list against a viewer, a
  manager and a password-less LAN client, and the untrust round trip including
  the host-only and `VIDEOVAULT_TRUST_LAN` answers. The two-proxy bucket lives
  in `host-allowlist.test.cjs` (one declared hop collapses the household, two
  declared hops keep the lockout with the device that earned it, and the same
  resolution decides the local gate); the share cookie and the grant table in
  `share-link.test.cjs` (malformed values on all four read surfaces, the cap,
  the revoke and the expiry prune through a `shareGrantCount` seam); the token
  rotation in `auth.test.cjs`; the persisted revocation in
  `security-status.test.cjs`. Each group was run once against the pre-fix
  sources: the foreign prewarm reached the lookup (404, not 403), the trash
  list answered 200 with its items, the malformed cookie answered 500, device B
  inherited device A's lockout, and a token minted on the open library kept
  streaming after the password went on. The component side is covered by the
  Access Section (confirm, cancel, LAN-address reopen hint, env-forced
  explanation, the `vv:security-closed` event), the banner returning after a
  revocation even when it never trusted anything itself, and the store never
  asking for the trash list as a LAN client.

- **The phone suite has four E2E tests, up from one** (`mobile.spec.ts`,
  Pixel 7): browse and open a clip; change the playback speed from the header
  and, at 320 px wide, prove the row wraps with nothing past the left edge;
  enter Select mode and tick a card, with the library keeping more than half
  the screen and the batch bar one line tall; reach an Advanced settings
  section through the sheet. `members.spec.ts` proves on both engines that the
  switch happens without a navigation (a marker on `window` survives it and
  the list view in the URL comes through). `offline-replay.spec.ts` asserts
  the engine split: on WebKit no control on the player is named "offline", the
  one download control really downloads (the `download` event, with the
  suggested file name) and Settings shows both blocks; on Chromium "Save an
  offline copy" is there without a caveat. The save-and-replay test is
  Chromium-only now, because there is no save control to click on WebKit; its
  WebKit run only ever re-showed the worker's 206, and the evidence it rested
  on is recorded in `src/lib/offline.ts`.
- Component and unit side of the same round: the store's member switch (five
  cases — in place with the filter, the sort and the selection kept; following
  the cursor; the reload fallback; the refused switch; the offline flush), the
  player's reaction to a switch under an open video (the record is asked of
  the server; one that arrives after the video changed is ignored), the
  switcher (no reload, the footnote outside the menu role), `offerResume`, the
  offline button's absence off Chromium, the History page's bulk cache gating,
  the two Settings blocks and the device-download notes (registry: six cases
  under node:test), the section sheet (six cases, plus one through the panel)
  and the language entry. Each guard was run once against the pre-fix source
  and failed as it should.

- **`/api/metrics` has a suite of its own** (`server/observability.test.cjs`,
  12 cases). Requests are filed under their route template and no id from a
  path reaches a label; the histogram's buckets are in order, cumulative and
  end at the count; the new gauges are present and a scrape starts no cache
  census (the census timestamp stays 0 across two scrapes and reports 2048
  bytes only after one has run); `videos_total` equals the `/api/videos`
  total before and after a disk goes away — asked before the listing is
  reloaded, and again first thing after a restart — and leaves out a locked
  subfolder, which the test makes real through an fs overlay because Windows
  ignores chmod; the backup timestamps survive a restart and ignore both an
  older file and a legacy JSON backup; the scrape token is refused without,
  refused when wrong, refused from the query string, honoured in a header and
  worthless on every other route, with a password set and without; and the
  shipped templates parse, name only metrics the server exports and contain
  the five required alerts. `server/metrics.test.cjs` (7 cases) covers the
  histogram arithmetic standalone: bucket placement, series order, the
  256-series cap, readings that are not durations. Twenty-one guards were
  each run once against the pre-fix source, and the first run found two that
  did not fail: the `videos_total` test asked the listing before the scrape,
  so the derived count was never exercised. It is now.
- One limit on the template checks: they parse the YAML and cross-check it
  against the exposition. `promtool` and a Prometheus binary are not
  available on the development machine, so no Prometheus has evaluated the
  rules yet. The expressions follow the documented forms
  (`histogram_quantile` over `sum by (le) (rate(...))`, `offset` for the
  memory comparison); that is not the same as a firing test.
- The release gate has six more cases (22 → 28): a stale image tag in either
  compose file, a tag written without the `VIDEOVAULT_IMAGE` default, a unit
  that documents another repository, a unit with no `Documentation=` at all,
  and the plain web form of the right URL passing. The gate was then run
  against the repository with each deployment file put back as it was — the
  hard-coded `0.2.0`, the `your-org` placeholder — and refused each. There
  is no Docker on the development machine: the compose files were parsed
  and their interpolation checked with the variables unset and set, not
  run, and the non-root path (`VIDEOVAULT_RUN_AS`) has not been exercised
  in a container.

## [0.3.2] - 2026-11-29

### Fixed

- The shared-audio ladder was treated as stale on the first request after every
  server restart. The cache fingerprint records how many audio renditions a
  ladder carries, but validation compared it against the in-memory probe result,
  which is empty after a boot — so a multi-audio source looked like a
  single-audio one, the finished ladder was deleted, and the whole file was
  re-encoded (tier by tier) the next time someone pressed play. Validation now
  falls back to the count recorded in the fingerprint; a real source change
  still fails the size/mtime part of the same check. Covered by the new
  "a finished multi-audio ladder survives a restart without re-transcoding"
  integration test.

- A duplicate copy outside the grid's loaded window never appeared on the
  Duplicates page. The batch-ids fetch stored its rows by video id, but the
  lookup asked for `details[byId.get(id)?.id]` — undefined for exactly the
  members that fetch exists to resolve — so every such copy sat on its loading
  spinner, and the keeper named in the confirmation dialog was the bare id.
  Members now resolve by id. Found by the new `duplicates-page` component suite,
  which is also what pins the behaviour.

- **Restore from the Windows recycle bin always failed** (500 "No matching file
  found in the recycle bin") for every recycled video, and the error sent users
  to the wrong place — the entry was in the bin all along. The restore script
  matched the record correctly, then tried to `Move-Item` the `$R` file out of
  `C:\$Recycle.Bin`, which a non-elevated process may not do: the move throws
  "Access to the path is denied", the loop's `catch { continue }` swallows it,
  and the script exits 3 — which reads as "not in the bin". Deletion looked
  healthy because its verifier only needs read access. The script now identifies
  the record from its `$I` metadata and hands the actual move to the shell's own
  restore verb (`Shell.Application` → `InvokeVerb('undelete')`), which performs
  the operation with the rights the shell has; a record found but not restored is
  reported separately instead of masquerading as a missing entry. Measured with
  this machine's bin at 2083 entries: old path 100% failure, new path restores in
  under 3s end-to-end. The existing `server/trash.test.cjs` case is what caught
  it: it asserts the restore, and fails on a token that lacks the right (this
  machine) while the same call can succeed where the move is permitted — which is
  the likely reason an ACL-dependent path survived review. The rewritten script
  also drops a dead branch: the legacy-vs-current record test asked whether the
  decoded name `Contains('')`, which is always true, so its fallback arm was
  unreachable.

- **Playback on a Chromecast never reached the library.** While a cast session
  was live the local `<video>` stayed paused, so its progress saver never fired:
  a film watched on the TV left no resume point, no history and no watched mark.
  The sender now reads the receiver's media clock every 5 seconds and reports it
  through the same `/progress` call the local player uses, with the same
  session/seq pair so the server's late-report guard sees one clock. A remote
  seek or pause is written at once (the receiver's `MEDIA_STATUS`), the end
  position lands on `MEDIA_FINISHED` instead of one tick late, and a session
  that ends — stop button, TV sleeping, Wi-Fi dropping — flushes the final
  position. Positions within a second of the last report are the same frame and
  are not resent. Starting a cast resolves a pending resume prompt, because the
  receiver begins at 0 regardless and the prompt would otherwise block every
  write. DLNA is unchanged: that protocol carries no playback feedback, and the
  LAN Sharing settings row now says so next to the new switch.

### Changed

- Settings → LAN Sharing states the DLNA / Chromecast watch-state boundary in
  both directions, where before only the DLNA caveat was written down.

### Added

- Settings → LAN Sharing → "Count Chromecast playback in the library" (on by
  default, host-only to change, persisted in the settings table). Turning it off
  stops the sender from polling the receiver; DLNA playback is never recorded
  either way.

- `npm run release:check` (`scripts/check-release.mjs`) proves, before a
  release is built and again against the finished package, that the version is
  the same everywhere it is written down: `package.json` = the lockfile = the
  `CHANGELOG.md` section (present and non-empty, above `[Unreleased]`) = the
  `v<version>` tag (if it exists, it points at HEAD) = the `origin` remote the
  update check polls = the packaged `build-info.json` (version and commit). The
  working tree must be clean (`--allow-dirty` to override). `release:win` runs
  it first and last; the release workflow runs it before the test suite. Its
  own suite (`scripts/check-release.test.cjs`, 17 cases) builds a throwaway
  repository per failure branch so each refusal is proven to fire.
- A packaged install now refuses to start when `build-info.json` records a
  different version than its own `package.json`. The About panel and the
  update check report the latter while the startup log reports the former, so a
  package built from a stale manifest would have compared one version against
  the latest release while claiming another. The check is skipped when either
  file is absent (a source checkout).
- `scripts/*.mjs` are linted: the ESLint config had no Node globals for that
  directory, so every `process`/`console` read as undefined and the whole
  folder — including both release scripts — sat outside `npm run lint`.

- Component coverage for nine previously untested surfaces: `people-page`,
  `collections-page`, `history-page`, `tags-page`, `trash-page`,
  `duplicates-page` and the `cache`, `scan-paths` and `overview` settings
  sections. Each suite walks one user path (load → primary action → one
  failure branch) and asserts behaviour rather than markup. Zero-coverage
  `*.tsx` files: 25 → 14; measured coverage: 31.84 → 50.34% statements/lines,
  61.27 → 69% branches, 33.75 → 43.72% functions.
- The component coverage gate moved from 30/60/32/30 to 48/66/41/48
  (statements/branches/functions/lines), keeping the usual two-point margin
  below the measured baseline.
- E2E now covers the recycle-bin round trip (`e2e/trash.spec.ts`): recycle a
  clip, see the Trash tab appear, press Restore, and confirm the toast, the
  consumed record and the clip back in the library — driven through the real
  server, so it runs the OS-level restore rather than a mocked call. It had been
  declared out of scope (`playwright.config.ts` excluded "Windows-only
  capabilities (Explorer reveal, recycle bin)"), which is exactly the blind spot
  that let the ACL failure ship. A dedicated `e2e-trash.mp4` sample keeps the
  path off the clips other specs assert on, and a teardown restores the file even
  when an assertion fails, so a red run leaves nothing in the real bin. Suite:
  33 → 35 passed (chromium + webkit), 5 pre-existing skips unchanged.

## [0.3.1] - 2026-11-26

### Fixed

- **Offline copies no longer promise a playback they cannot deliver.** Saving a
  copy works on any engine with a Cache API; decoding it does not, because the
  player points `<video>` at a service-worker URL and WebKit does not route a
  media element's fetches through the worker. Playwright's WebKit reproduces
  this deterministically: a plain `fetch()` of `/offline-stream/<id>` returns the
  correct ranged 206, while the same URL on the element fails with
  `MEDIA_ERR_SRC_NOT_SUPPORTED` and no frame is ever decoded. The app now
  detects the engine once (`detectOfflinePlaybackSupport`) and says so before
  the download — the save button carries a warning badge and a label naming
  Chromium, the success toast repeats it, and Settings → Offline shows the
  limitation above the copy list. Chrome, Edge and other Chromium browsers are
  unchanged and remain verified by the decode assertion in
  `e2e/offline-replay.spec.ts`. On WebKit, chunked copies now take the in-page
  blob path when they are small enough for it (the worker URL cannot decode
  there), so the fallback no longer depends on an engine that will reject the
  stream.

### Changed

- **One live transcode now encodes every audio track of a source.** Selecting a
  different language used to start a second ladder in its own `-a1` directory —
  the same video re-encoded tier by tier for a different audio stream. The
  ladder is now video-only renditions plus one audio rendition per source
  stream, all produced by a single ffmpeg run over one segment timeline: the
  master playlist carries the `EXT-X-MEDIA` group (with the source's language
  codes), hls.js switches renditions in place, and the video segments on disk
  are never rebuilt. A single MP3 track is still copied bit-exact; multi-track
  sources and non-MP3/AAC codecs become AAC stereo renditions. The old per-audio
  directories are swept on startup, and the cache fingerprint version (3)
  rebuilds every ladder written by the previous layout. Safari's native HLS path
  still cannot pin a rendition, so the audio menu says so instead of no-op'ing
  there.
- Software live transcodes encode a **single** quality rung by default. One rung
  is one realtime libx264 encode, which is what a low-power NAS can actually
  sustain — the previous two-rung ladder was the main reason a software
  transcode fell behind real time. The budget is a setting ("Software quality
  tiers", 1–3) so a machine with CPU to spare buys adaptive bitrate back, and
  the ladder's shape joined the source fingerprint, so changing the budget
  rebuilds the cached ladder instead of serving the old shape.
- The player now asks the server for a **prewarm** when it opens a file the
  browser cannot decode. The prewarm starts exactly the job the manifest
  request would start, one step earlier, so a viewer joins the segments already
  on disk instead of waiting for the encoder to reach the first one. It is
  strictly opportunistic: it never queues behind live traffic, a real playback
  request preempts it, and it expires on its own when nobody joins it.

### Added

- `POST /api/videos/:videoId/hls-prewarm` starts the live transcode ahead of
  the first viewer and answers why it did (or did not): `started`, `running`,
  `cached`, `native` (the browser plays the codec itself), `busy`,
  `unknown-codec` or `missing`.

### Tests

- The component suite grew from 21 to 24 files and now covers the **library
  card**, the **virtualized grid** (sort, month grouping, selection) and the
  **app chrome** alongside the existing primitives and sections. Measured
  coverage rose to 31.84% statements/lines, 61.27% branches and 33.75%
  functions over every `src/**/*.tsx`, and the ratchet went from 25/58/28/25 to
  **30/60/32/30**. The heaviest pages (people, history, tags, the large settings
  sections) still carry no coverage, so the complexity-heavy half of the
  denominator is not yet measured — that is the next ratchet, not a claim.
- `e2e/offline-replay.spec.ts` gained a second case: on Chromium the save
  control is offered plainly, on WebKit it is offered with the limitation in
  its label and tooltip, so the warning cannot regress out of the UI.
- The audio-switch E2E case now proves the shared ladder: it reads the master's
  rendition directories, switches tracks, and asserts every video segment still
  comes from one transcode run — a regression that restarts the transcode shows
  up as a second run token. The server integration suite pins the same property
  on disk (identical segment hashes before and after an audio switch) plus the
  two-rendition master and its language tags.

## [0.3.0] - 2026-11-24

### Fixed

- A fresh install could not boot: the module ran its database bootstrap before
  the FTS state declared later in the same file existed, so the first
  `persistAllData` died in the temporal dead zone (`Cannot access 'ftsSchemaDb'
  before initialization`) and the server exited with code 1. The bootstrap now
  runs as the last statement of the module, after every binding is initialised.
  The bundled integration tests had hidden this, while `npm run dev`,
  `npm run serve` and the Playwright server were affected.
- The hourly backup check could be swallowed by the write throttle: the boot
  pass counted as a check, so a server that started writing immediately waited
  out the full ten minutes before the first scheduled attempt. The periodic
  check now bypasses the throttle and honours only the 24h interval, so an idle
  library gets its snapshot on the first tick after boot.

### Added

- Automatic backups can hand off to a post-backup hook: setting
  `VIDEOVAULT_BACKUP_HOOK` runs an operator-provided shell command after every
  verified snapshot, with the file path in `VIDEOVAULT_BACKUP_PATH`. This closes
  the manual half of disaster recovery — the snapshot carries only the database,
  while `data/models/` (a non-redownloadable ONNX download) and the rest of
  `data/` still need a copy somewhere else. The hook is fire-and-forget with a
  five-minute timeout, and any failure is logged without failing the backup.
- The Playwright suite now covers the HLS/ABR surface: Auto hands control to
  hls.js and names the tier it is actually playing, a manual pick pins a real
  published rung (a 240p source no longer advertises a cosmetic 1080p),
  switching to the second audio track restarts the ladder on that stream, and an
  unreachable manifest degrades to the decode-failure panel and recovers through
  "Transcode & play". The throwaway server gained a two-language sample clip so
  the audio menu is reachable.
- `npm run release:win` produces a release on a machine without GitHub: build,
  Windows package, zip, SHA-256 file and release notes cut from this file's
  matching version section. The tag workflow remains the CI path; this covers
  the Gitee-only remote, where that workflow cannot run.
- Share links gain two options aligned with Jellyfin's: downloading can be
  turned off (playback-only page, no download action, native download control
  hidden) and a 4–64 character password can be set. Passwords are scrypt-hashed,
  guesses are rate-limited separately, and the unlock grant is an HttpOnly
  cookie held in memory — a restart or expiry locks the link again. Managed from
  the share dialog, which also badges each active link.
- A tag-triggered release workflow builds the Windows portable zip, publishes
  the GitHub release with the changelog, and pushes a multi-arch-friendly
  Docker image to GHCR.
- The English README now mirrors the Chinese one on screenshots, cleanup views,
  new backup variables and all test commands, and both READMEs state the
  English-first UI and single-family (profile PIN, not accounts) positioning.
- Vitest + Testing Library component tests (jsdom) for the cleanup page,
  settings shell and player page, plus an App-shell suite (real store, sidebar,
  grid, search, first-load failure) with a v8 coverage floor wired into
  `npm test` and CI. Coverage measures **every** `src/**/*.tsx` file rather
  than the tested handful; after the shell suite the measured baseline is
  19.07% statements / 46.42% branches, and the thresholds sit just under it
  (17% statements/lines, 43% branches, 15% functions) as a ratchet. The release
  workflow now runs typecheck, lint and the full `npm test` before it packages
  or publishes anything, so a red gate blocks a tag.
- The backup panel gains "Back up now" (a snapshot outside the daily gate),
  backed by `POST /api/library/db-backups`. The E2E suite now also proves that a
  saved offline copy streams a ranged 206 through the service worker with the
  network down and then actually decodes and advances (not just a probe fetch),
  that the newest snapshot is listed and passes the built-in quick_check drill,
  and that restoring a snapshot really rolls the database back: a tag created
  after the snapshot disappears and the library reloads. Password-protected
  share links gained a server test pinning the unlock throttle (ten guesses,
  then 429) so a short code cannot be enumerated.
- Database snapshots are no longer left to chance on an idle server: the
  listener checks the existing daily gate every hour (plus once a minute after
  boot), so a library nobody touches still produces its 24h backup. Retention
  is configurable with `VIDEOVAULT_BACKUP_KEEP` (1–30), and
  `VIDEOVAULT_BACKUP_ENCRYPT=1` with `VIDEOVAULT_BACKUP_PASSPHRASE` writes a
  rolling encrypted twin next to each plaintext snapshot.
- Library search now runs through an FTS5 trigram index (title, filename, tags,
  cast/person, studio, synopsis and pinyin keys). The index is maintained
  incrementally: one metadata or tag edit rewrites exactly one document, while
  scans, tag renames and restores queue a background reconciliation that only
  writes documents whose body actually changed and drops ids that left the
  library. That pass is sliced across event-loop ticks, so a twenty-thousand-row
  rebuild no longer freezes requests — searches keep answering from the
  in-memory haystack until it finishes. Invalidation is driven by real writes
  instead of a version string, so face and collection changes no longer trigger
  a rebuild. One- and two-character queries keep the in-memory path because
  trigram tokens need three characters, and results are still verified by the
  existing predicate, so ranking and pinyin semantics are unchanged.
- HLS playback is now real ABR instead of a one-shot tier pick: one ffmpeg run
  encodes up to 1080p/720p/480p from the same decoded frames into a master
  playlist with aligned segments, so hls.js measures the buffer and switches
  levels mid-playback. "Auto" is hls.js' own adaptation (the connection-based
  pick only chooses the first fragment, still capped by the source
  resolution), a manual tier pins the level without reloading, and switching
  audio tracks keeps its own ladder. The rung list is now derived from the
  source: tiers that would encode to the same output frame collapse into one
  (keeping the cheaper bitrate), software encoding (`libx264`) stops at two
  rungs, and the quality menu lists the heights that were actually produced —
  a 480p source never advertises "1080p". The quality menu also shows the tier
  hls.js is actually playing ("Auto · 720p") and tracks it across ABR switches.
  Old per-tier cache directories are swept at startup. Because one
  ladder already runs three encoders, the concurrent-job cap drops to one on a
  software-only server (no hardware encoder, or libx264 forced); hardware
  encoders keep two.
- A finished HLS ladder is now stamped with a `source.json` fingerprint (source
  size and mtime, encoder, quality, ladder policy). Replacing a file in place
  keeps the same path-derived id, and changing the transcode settings changes
  the output, so both now invalidate the cache: the stale directory is dropped,
  any running job is abandoned, and the video is transcoded again. Previously a
  completed ladder was reused on the strength of `#EXT-X-ENDLIST` alone and
  could serve the old video.
- Casting reuses the transcode pipeline. Chromecast receives the HLS master for
  containers or codecs the default receiver may not decode (mkv/avi/hevc/…)
  and a direct URL only when it is known to play; DLNA advertises an on-demand
  MP4 remux `<res>` next to the original for containers a television may not
  know, and Settings → LAN Sharing can pin which household profile DLNA browses
  as (so unplayed/favorite folders reflect the right person). Because a TV
  cannot carry the browser's session cookie, the player mints a per-video,
  two-hour cast token and threads it through the HLS playlists (master, variant
  and segment URIs), so casting still works behind an access password.
- A manager-only Cleanup tab with the two rule-based views from the roadmap:
  finished videos that are still on disk (largest first, one-click recycle with
  a confirmation) and duplicate groups where every copy is rated 1–2★. The
  server's `watchFilter` gains `watched`, so the list covers the whole library
  rather than the loaded grid window.

### Changed

- Offline copies are stored in 8 MB chunks instead of one Cache API entry: the
  download asks the server for each range, skips chunks already present so an
  interrupted save resumes, checks every chunk length, and keeps an index that
  only flips to complete after the last byte. Playback goes through a new
  service worker `/offline-stream/<id>` handler that answers Range requests
  (200/206/416) from those chunks, so seeking a large copy no longer needs the
  whole file in memory. Whole-file copies from older builds still play, and the
  service worker now keeps `vv-offline-videos-v1` across its own updates.
- Reverse-proxy guidance corrected: the proxy must **preserve the browser's
  Host** (not rewrite it to `localhost`) and whitelist that name, because the
  write guard requires `Origin` to match `Host`. `VIDEOVAULT_TRUST_PROXY=1`
  no longer implies that the app loses track of local versus remote clients;
  the password gate still applies, and a regression test pins the contract.
- Chapter screenshots are encoded as WebP (`libwebp`, quality 80) instead of
  JPEG, cutting the shots cache by roughly a third at the same 1280 px width.
  Serving resolves either extension, so existing `.jpg` caches keep working
  until regenerated; choosing a WebP shot as a cover re-encodes it to JPEG
  (covers and thumbnails remain JPEG).
- Settings → Derived caches lists the pre-SQLite leftovers (`app-data.json*`,
  `library-snapshot.json*`, including the `.imported-*` copies migration
  renames), reports their total size, and offers a host-only one-click removal
  that refuses to run unless the database exists.

### Added

- Playwright end-to-end suite (`npm run test:e2e`) on a throwaway server: it
  generates sample clips with the bundled FFmpeg, scans them through the real
  API, and drives the built UI through the library → player path, the settings
  derived-cache overview, applying rule-based tag suggestions, selecting a
  sidecar subtitle, minting a share link, saving an offline copy, and the
  standalone share page (including its unknown-token rejection). A second,
  never-seeded instance covers the first-run welcome card. Every spec runs on
  Chromium and WebKit, and a Pixel 7 viewport covers the mobile library → player
  path. CI runs it as a separate `windows-latest` job, so a broken browser path
  fails the PR instead of only the unit tests.
- Passphrase-encrypted copies of the newest database snapshot (AES-256-GCM,
  scrypt, passphrase never stored) from Settings → Database backups or
  `npm run backup:tool -- encrypt/decrypt`.
- Restore drill: `quick_check` and row counts against a snapshot (plain or
  encrypted) without touching the live database, in the same settings panel or
  via `npm run backup:tool -- drill`.
- In-app restore of an encrypted copy: pick a `.enc` file under Encrypted
  copies, enter its passphrase, and the server decrypts, verifies and restores
  it (with the usual safety backup first); the plaintext temporary is removed.
- Optional OpenSubtitles integration: the player's subtitle menu searches by
  title/year/season/episode, shows release and download count, and a manager
  download saves a normal sidecar (`<video>.<language>.srt`) and selects it.
  Enabled by `VIDEOVAULT_OPENSUBTITLES_API_KEY`; hidden otherwise.
- Read-only, revocable share links for a single video. A manager mints one
  from the player (1, 7 or 30 days); `/s/<token>` is a standalone minimal
  player that needs no account, cannot browse the library and cannot modify
  anything. Tokens are 256-bit and stored only as SHA-256 hashes, the raw link
  is returned once, and revocation or expiry takes effect immediately. The
  stream supports Range, is served uncached and prefers an existing MP4 remux
  twin. The public page and `/api/share/*` bypass the access-password gate
  (the token is the credential), while `/api/shares` management stays
  manager-only.
- Remote-access guide and templates: [docs/远程访问方案.md](docs/远程访问方案.md)
  covers Tailscale (direct tailnet address or `tailscale serve` HTTPS) and a
  Caddy/Nginx TLS reverse proxy, with the required `VIDEOVAULT_TRUST_PROXY` /
  `VIDEOVAULT_ALLOWED_HOSTS` settings, a security checklist and a
  troubleshooting table. [deploy/compose.remote.yml](deploy/compose.remote.yml)
  and [deploy/Caddyfile](deploy/Caddyfile) are ready to edit; the app port is
  published on loopback only.
- Storage overview in Settings → Derived caches: the cache-stats endpoint now
  also reports the SQLite files (main + WAL/SHM), the summed derived-cache
  bytes and the data volume's free/total space, and the panel shows how much a
  cleanup pass could free under the current per-tier limits.
- Rule-based tag suggestions on the Tags page: 4K/1080p/720p from height,
  release decades from the year, and Long (≥ 2.5 h) / Short (≤ 10 min) from
  duration. The preview only counts videos missing the tag, applying creates
  missing tags and attaches them in one transaction, and the server recomputes
  the rules on apply (stale selections are rejected) so repeated runs converge.
- Diagnostics bundle from Settings → About: log tail, health, version, settings
  presence and library counts in one JSON, with home/data/media paths replaced
  by placeholders and credential-like pairs redacted. Host-only.

## [0.2.0] - 2026-11-21

First tagged release. The notes group the work that landed since the project
started being packaged and shared.

### Added

- **Online metadata (optional)**: TMDB provider behind `VIDEOVAULT_TMDB_API_KEY`,
  batch match/apply with a preview table, poster cache at 320/1280 px, and a
  "only fill empty fields" rule so hand-written values always win.
- **Delivery**: multi-stage `Dockerfile` + `docker-compose.yml` (`/data` and
  `/media` volumes, `/api/health` healthcheck), a systemd unit template, and a
  Windows portable package with a bundled `node.exe` and a `build-info.json`
  fingerprint that refuses a mismatched `dist/`.
- **First-play smoke check**: `npm run smoke` generates a clip with the bundled
  FFmpeg and times health, first scan, thumbnail and first ranged playback.
- **Default security**: a fresh install listens on 127.0.0.1 until a password is
  set or the network is explicitly trusted; DLNA is off by default; login and
  write actions are audited.
- **About panel and metrics**: Settings → About shows version, build commit and
  runtime; `GET /api/metrics` serves Prometheus text (host or signed-in client
  only); the manual update check is behind the same panel.
- **Cross-platform trash**: app-owned trash on macOS/Linux with restore and
  permanent delete, matching the Windows recycle bin workflow.
- **Scan progress**: live scanned/total counts, ETA and cancel for the first big
  folder.
- **Interface**: English/Chinese switch and a light theme that follows the
  system preference.
- `LICENSE` (MIT) and a 3-minute quick start in both READMEs.

### Changed

- Version bumped to 0.2.0.
- A packaged install now refuses to start when `dist/` does not match
  `build-info.json`, instead of silently serving stale service-worker assets.

### Known limitations

- The Docker image is not built in CI; run `docker compose up -d --build` on
  the target host (or a build machine) once after upgrading.
- On Docker/NAS, deleting a video whose media lives on a different filesystem
  copies it into `/data/trash` first, so the data volume needs that much free
  space.
