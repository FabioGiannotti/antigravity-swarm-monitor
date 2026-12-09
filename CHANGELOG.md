# Changelog

## 0.1.6

- **5-language localization (IT, EN, ES, FR, DE)**: expanded `src/i18n.ts` (`Lang`, `resolveLang`, `langToLocale`, `CollectorStrings`, `WEBVIEW_STRINGS`) and `src/doctor.ts` to support Italian, English, Spanish, French, and German.
- **Runtime `l10n` bundles & `package.nls.*.json`**: added `l10n/bundle.l10n.{json,it.json,es.json,fr.json,de.json}` (`"l10n": "./l10n"` in `package.json`) and completed `package.nls.{json,it.json,es.json,fr.json,de.json}` for host notifications, commands, and configuration descriptions.
- **In-dashboard Settings tab**: added the **Settings** tab in `src/webview/main.ts` and `src/webview/styles.css` with live controls for `swarmMonitor.language` (`auto`, `it`, `en`, `es`, `fr`, `de`), `pollInterval`, `showIdleSwarms`, `maxHistoryItems`, `notifyOn`, `geminiHome`, `openConversationCommands`, and a **Run Doctor** button, backed by `updateConfig` and `runDoctor` handlers in `src/extension.ts` and `Snapshot.settings` propagation.
- **Tests**: expanded `test/pure.test.ts` to verify `resolveLang`, `langToLocale`, and `collectorStrings` across all 5 languages.

## 0.1.5

- **Timeline / Gantt tab**: added pure `src/timeline.ts` (`buildTimelineData`) and a lightweight SVG Gantt chart (`timelineView`, `buildTimelineSvg`) in the new **Timeline** tab (`src/webview/main.ts`, `src/webview/styles.css`, `src/i18n.ts`), showing parallel coordinator and worker execution spans (`startedAt`/`elapsedMs`), task spans (`createdAt`/`doneAt`), board-wait/idle segments, bottleneck highlights, and click-to-open agent details.
- **Swarm Topology graphical upgrade**: upgraded `buildTopologySvg` with adaptive multi-row layout for > 6 workers/ghosts and dynamic `viewBox`, node drop shadows, Coordinator double-ring + crown styling, `unread` count badges, `state · duration` sub-labels, asymmetric Bezier edges with `×n` pill badges at true curve midpoints, animated dash flow on active `brief` edges, hover highlights, and `<title>` tooltips.
- **Tests**: +6 tests in `test/timeline.test.ts` covering timeline bounds, parallel lanes, task spans, board-wait segments, and bottleneck detection (79 tests total).
- **Security (`minimatch`)**: added `"overrides": { "minimatch": ">=11.0.8" }` in `package.json` (resolved to `11.0.10` in `package-lock.json`) to patch transitive Dependabot alerts via `@vscode/vsce`.
- **Security (`esbuild`)**: upgraded `esbuild` devDependency to `^0.25.0` in `package.json` (resolved to `0.25.12` in `package-lock.json`) to patch Dependabot alert (`0` vulnerabilities in `npm audit`).

## 0.1.4

- **Portable SQLite fallback**: added `sqliteBridge` (`node:sqlite` -> `sqlite3` CLI -> `python` `sqlite3` stdlib) so "Open conversation" and sidecar token discovery keep working on runtimes older than Node 22.5; `Swarm Monitor: Doctor` now reports the active SQLite backend.
- **Swarm report export (JSON / Markdown)**: new `Swarm Monitor: Export swarm report...` (`swarmMonitor.exportReport`) command and **Export report** button in the swarm header to export a full JSON snapshot or a readable Markdown post-mortem report (including alerts, tasks, activity, and recent member steps).
- **Live steps & Activity feed filters**: added type filter chips and live text search (`All`, `Commands`, `Edits`, `Errors` inside the Live steps drawer; `All`, `Board`, `Tools`, `Planner`, `Errors` in the Activity tab) while preserving input focus across refreshes.
- **Retry / Re-brief for failed workers**: added a **Retry / Re-brief** button on worker cards in `error` or `stopped` state that prefills `@coordinator` in the board input with the worker's original brief for quick reassignment.
- **Batch swarm & worker actions**: added **Stop active workers** (stops workers while keeping the coordinator alive, also surfaced in the alerts banner) and **Clean terminated workers** / global **Clean terminated** actions to remove finished conversations from disk and database.
- **Worker Git diff viewer**: added a **View diff** button on worker cards with a branch/workspace, backed by a native `swarm-git` document provider (`vscode.diff`), to inspect changes between the base branch and the isolated worker branch/worktree.
- **Click-to-open files from Live steps**: modified file headers (`.diff-file`) inside the Live steps drawer are now clickable buttons that open the target file in VS Code directly at the first changed hunk line.
- **Watcher sync fix**: `SwarmWatcher.sync()` now drops stale targets before adding new ones so slots at `maxTargets` (60) are freed immediately instead of waiting for the next poll cycle.
- **Package metadata & docs**: added `author`, `repository`, and `bugs` fields to `package.json`, removed `--allow-missing-repository` from `package.json` and `scripts/install.ps1`, and updated `README.md` with build/packaging steps and the `Export swarm report` command.
- **Tests**: +21 tests covering SQLite fallback (`node:sqlite` and `python`), JSON/Markdown report generation, step/activity filters, re-brief drafts, batch action helpers, Git diff resolution/file path lookup, and watcher `maxTargets` slot reuse (73 tests total).

## 0.1.3

- **Realtime file watcher (push + adaptive polling)**: targeted `fs.watch` on every swarm's `board.jsonl`, `members.json`, `steps/` and `logs/` (plus the daemon `hub_*.json` files) now triggers an instant re-render (250 ms debounce); periodic polling remains only as a safety heartbeat and for language-server sync.
- **Live steps & output per agent**: new "Live steps & output" drawer on every agent card — last 40 steps with status (running/done/error), terminal preview for `CORTEX_STEP_TYPE_RUN_COMMAND` (command, stdout/stderr, exit code), visual diff for `CORTEX_STEP_TYPE_CODE_ACTION` (unified diff or old/new content), full collapsible thinking block for reasoning models; auto-refresh while open (5 s throttle).
- **Swarm topology view**: new "Topology" tab with a lightweight interactive SVG (no external libraries): coordinator + workers as state-colored nodes (pulsing ring while working), directed arrows aggregated from the recent board messages (briefs blue, results green, replies gray, `×n` counts), ghost nodes for off-roster participants; clicking a node opens the agent details.
- **Direct board interaction**: "Post to board" box in the swarm header (with `@mention` autocomplete over the roster) and a "Nudge" button per idle agent; messages are appended atomically to `board.jsonl` respecting the `seq` sequence and the native ISO timestamp format (single append handle, torn-line safe).
- **Proactive loop & deadlock detection**: the host detects (a) an agent repeating the same failing shell command 3+ times in a row and (b) 2+ workers waiting on the board while the coordinator is idle with no task in progress. Alerts render as a banner with quick actions (Stop agent / Nudge coordinator) and fire a one-shot warning notification.
- **`Swarm Monitor: Doctor` command**: full diagnostics report in the Output Channel — environment (Node, `node:sqlite`), resolved Antigravity home/products/brain dirs, daemon hubs (pid alive, ports, CSRF token), language-server reachability + token candidates + last 10 LS errors (new ring buffer in `lsClient`), swarm dirs found on disk, watcher stats.
- **Model**: `SwarmView` now carries `topology` (board edges) and `alerts`; new webview↔host messages `loadSteps`, `postToBoard`, `nudgeAgent`, `steps`, `toast`.
- **Tests**: +26 tests covering alert detection (command loop, deadlock), line-diff/unified-diff parsing, step detail extraction and the atomic board append (sequence continuation, missing trailing newline, tail read, corrupt-line tolerance).

## 0.1.2

- **Typecheck fixed**: corrected the `disabledTitle` typing of the webview button helper that broke `npm run typecheck`.
- **Single source of truth for swarm status**: the dashboard now renders the status/reason computed by the extension host; removed the divergent recomputation in the webview (KPIs, header and swarm selector agreed with the status bar).
- **Safer destructive actions**: "Clear all history" now only deletes swarm conversations (coordinators and workers) and never touches regular IDE conversations; the stop marker is written atomically to `members.json` (temp file + rename) and appended to `board.jsonl` through a single append-only handle, so a concurrent Antigravity writer can never observe a torn file.
- **Non-blocking I/O**: the entire polling path was migrated from synchronous `fs` calls to async `fs.promises`, with parallel stats of brain directories and parallel reads of steps/transcripts; the editor UI is no longer blocked while polling.
- **Adaptive polling**: the poll interval doubles (up to a 30s cap) while snapshots stay unchanged and resets to the configured value on the first change; the webview is re-rendered only when the snapshot actually changed (content hash); concurrent renders are de-duplicated; swarms are now built in parallel.
- **Status change notifications**: a non-modal notification with an "Open dashboard" action is shown when a swarm transitions to `error`, `stalled` or `done` (configurable via `swarmMonitor.notifyOn`).
- **Bounded "open conversation"**: new `swarmMonitor.openConversationCommands` allowlist; when empty, auto-detection is limited to the top 5 scored candidates instead of executing every Antigravity-looking IDE command.
- **Runtime diagnostics**: activation warns when `node:sqlite` is unavailable (Node < 22.5), which would silently degrade "open conversation" and the sidecar token fallback; new `swarmMonitor.geminiHome` setting to pin the Antigravity home directory explicitly.
- **Test suite**: `node:test` based tests (no extra dependencies) covering the pure logic (title extraction, task extraction, progress, tool descriptions, model mapping) and the on-disk store (board parsing, kill marker, steps tail, transcript tail). Run with `npm test`.
- **CI**: GitHub Actions workflow running typecheck, tests, build and VSIX packaging on push/PR.
- **Packaging**: `@vscode/vsce` added to devDependencies, `--minify` flag of `esbuild.js` is now actually applied, commands/settings localized via `package.nls.json` (EN default) + `package.nls.it.json` (IT), `.vsix` is produced in the project root instead of `dist/`, and `--allow-missing-repository` silences the vsce repository warning for local packaging.

## 0.1.0

- Dashboard for Antigravity swarms: agents, tasks, live activity, board, history and model quotas.
- Integration with the language server (Connect over local HTTPS/2) combined with the on-disk swarm store.
- Actions: open conversation, open workspace, stop agent/swarm, delete swarm and history.
