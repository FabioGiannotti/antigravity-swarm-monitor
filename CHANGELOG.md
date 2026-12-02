# Changelog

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
