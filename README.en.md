# dsh-archive-manager

[简体中文](README.md) | **English**

[![CI](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/axuan-1314/dsh-archive-manager)](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)

A DeepSeek Harness archive management plugin: view and search archived sessions, restore archived sessions, manage the trash, and clean up archive records whose logs are missing.

> [!NOTE]
> This is an unofficial community plugin and is not affiliated with DeepSeek.

- Current version: 0.3.11 (see [CHANGELOG.md](CHANGELOG.md))
- Requirements: DeepSeek Harness `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`; Node.js `^22.19.0` or `>=24.0.0`
- Release packages: [GitHub Releases](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)
- License: MIT

## Features

- **Archive list**: shows the title, directory, size, creation time, update time, and workspace of archived sessions, sorted by update time descending.
- **Search**: live, case-insensitive filtering by title, directory, workspace name, or session ID.
- **Restore**: removes a session from the archive set and returns it to its original workspace; only the archive state changes, no files on disk are touched.
- **Trash**: moving a session to the trash (soft delete) moves the whole session log directory into the plugin's trash directory, with search, restore, permanent delete, and empty trash support.
- **Batch move**: moves the entire archive set or the current search results to the trash in one action; requires typing a confirmation word, and can stop or skip running sessions first.
- **Orphan cleanup**: removes archive records whose logs no longer exist, and cleans up workspace slots that point to sessions that have disappeared.
- **Session details**: click an archived row or a trash row to expand the first user message and event count; large logs only read the first 64 KB prefix, falling back to a full read when the first message is not in the prefix.
- **Auto refresh and keyboard support**: the archive tab subscribes to host workspace changes with a 5-second fallback refresh; confirmation strips support Escape to cancel, autofocus, and focus restoration on close.

## Installation

### Option 1: Plugin index installation (recommended)

1. Open DSH **Plugins → Experimental Plugins → Custom Plugin Index**.
2. Go to **Discover → Add Index Source** and enter:
   ```
   git+https://github.com/axuan-1314/dsh-tray-bridge.git
   ```
   This public repository hosts the plugin library index `index.json`; it can be fetched directly without extra credentials.
3. Find **Archive Manager** on the Discover page and install it.

### Option 2: Release package installation

1. Download from [Releases](https://github.com/axuan-1314/dsh-archive-manager/releases/latest):
   - `dsh-archive-manager-0.3.11.tgz`: install package containing the files required at runtime;
   - `dsh-archive-manager-0.3.11.zip`: full source archive containing tests and documentation.
2. In DSH **Plugins → Add Plugin**, select the install package `dsh-archive-manager-0.3.11.tgz` or enter its absolute path.

After installation, an **Archive** entry appears in the left sidebar, and the main panel has two tabs: **Archive** and **Trash**.

## Usage

### Archive tab

- The top summary bar shows **Archived**, **Trash**, and **Total sessions**.
- The toolbar contains a search box, a last-scan hint, refresh, clean up orphan records, and move all to trash buttons; when a search term is entered, the button label changes to "Move filtered results"; when more than 200 matches are truncated, the full match count and a truncation hint are shown.
- Each row shows the title, directory, size, creation time, update time, pinned marker, missing-log marker, and workspace, with **Restore** and **Move to Trash** actions; rows with missing logs disable **Restore** and show **Clean up record** instead of **Move to Trash**. Tab switching and the search box are locked while a write operation is in progress.
- Click the row body to expand details: first user message, event count, and short ID. When using the 64 KB prefix read, the event count is shown as "events ≥N"; with a full read it is shown as "events N". Failed or soft-error reads offer a **Retry** action.
- While the archive tab is open it stays in sync with the host: archiving or unarchiving from the sidebar refreshes immediately, with a 5-second fallback poll and refresh on window focus/visibility; refreshing pauses while a confirmation panel or write operation is active or the page is hidden.

### Moving to trash

- Single move: the session log directory is moved as a whole to `<DSH_HOME>/archive-manager/trash/<sessionId>/session/`, and a `meta.json` is written.
- Soft delete does not write to the archive set or workspace slots: once the session log is moved to the trash, its archive record is hidden from the archive list and shown only once in the trash tab (so deleted sessions do not reappear in the workspace session list). Permanently deleting or emptying the trash goes through the host `workspaceRegistry.deleteSession` to clean the header index, archive/pin sets, and workspace slots, and refreshes the DSH session list (the session does not reappear under "Ungrouped" in the sidebar); older hosts without `deleteSession` fall back to removing the archive record and workspace slot.
- Permanent delete and empty trash: sessions still loaded by the host (including `parentSession` descendants) return 409 `session-live`; logs are not deleted and the trash entry stays unchanged; close the session or restart DSH and retry.
- Running sessions: by default the move is refused and the confirmation panel shows the current activity (turn, job, reminder, etc.); checking **Stop the session's ongoing activity first** requests the host to stop the activity before moving files.
- Batch move: requires typing the confirmation word "全部移入" (move all); the target set is recalculated server-side from the current query and is not limited by the number of displayed rows; checking **Stop ongoing activity of these sessions first** stops sessions before moving, otherwise running sessions are skipped, with skipped and failed items reported one by one.

### Trash tab

- A search box at the top filters loaded entries by title, directory, or session ID; the count shows "M matched · N total · X used". When nothing matches, an empty state is shown, while **Empty trash** still acts on all entries and says so in its confirmation text.
- Lists trash entries, including title, directory, size, deletion time, **originally archived** marker, and **corrupted metadata** marker; click a row or press Enter/Space to expand the first user message and event count.
- **Restore** moves the session directory back to its original location and restores the archived state if it was archived before deletion; if the files are restored but restoring the archived state fails, the result is reported honestly (files are back in place and the session can be archived again from the DSH sidebar). Entries with corrupted metadata disable **Restore**.
- **Permanent delete** cannot be undone: it first uses the host `workspaceRegistry.deleteSession` to clean the header index, archive/pin records, and workspace slots (also removing remaining subagent/side-branch logs on the host side), then deletes the trash entry and refreshes the DSH session list; if the host refuses or the session is still loaded (409 `host-delete-failed` / `session-live`), the trash entry is kept.
- **Empty trash** permanently deletes all entries one by one through the same flow and requires typing the confirmation word "清空" (empty); failed entries are reported and kept in the trash; the DSH session list is refreshed as well.

### Cleaning up orphan records

**Clean up orphan records** cleans up two kinds of entries where "the record remains but the log is gone":

- Archive orphans: session IDs in the archive set with no log file on disk (including empty session directories).
- Workspace stale slots: session IDs still listed in a workspace's `sessionIds` that have no log file on disk and are not in the archive set.

Cleanup only modifies the archive set and workspace records; it does not move files, does not write to or delete anything in the trash, and has no undo entry; entries whose payload is still in the trash are skipped (restore or permanently delete them in the trash tab first).

## Data and security boundaries

- Read-only sources: `<DSH_HOME>/storages/workspace.json` (archive set, pinned set, workspace records), `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json` (title, working directory, creation time), and `<DSH_HOME>/sessions/<project directory key>/<sessionId>/session.v4.jsonl.zstd` (session logs).
- The only location the plugin writes itself: `<DSH_HOME>/archive-manager/`. Original logs are only moved to the trash by directory moves; permanent delete uses the host `workspaceRegistry.deleteSession` to clean host indexes and remaining subagent/side-branch logs before deleting the trash payload (older hosts fall back to removing the archive record and workspace slot).
- `hasLog` strictly means the log file `session.v4.jsonl.zstd` exists, and `hasDir` indicates whether the session directory exists; sessions with only an empty directory are shown as "missing log" and enter the orphan cleanup target.
- Archive state changes go through the host `workspaceRegistry`; restore, trash restore, and orphan cleanup require that service and return `no-registry` when it is missing. `restore` also verifies that the log file exists: IDs without a log on disk return 409 `no-log` and point to orphan cleanup. Soft delete has zero dependency on `workspaceRegistry`; permanent delete prefers the host `deleteSession` (feature-detected) and falls back to `unarchiveSession` + `detachSession` on older hosts; when the registry is missing it still deletes the trash payload and reports it in `recordCleanup.error`.
- Soft delete claims the trash entry with an atomic `mkdir` without `recursive`, so concurrent deletes of the same session have exactly one winner; restore checks that `meta.relPath` stays inside the real `sessions/` root and rejects directory-link traversal; cross-device (EXDEV) restore copies to a unique temporary directory, verifies size, and publishes with an atomic rename, cleaning only its own temporary path on failure.
- `detail` accepts mutually exclusive `{ sessionId }` and `{ trashedId }`; `{ trashedId }` only reads the plugin's trash payload and returns the soft error `session log not found on disk` when missing.
- Session IDs only allow `[A-Za-z0-9_-]{1,128}`; trash paths are validated by `assertInsideTrash`.
- Public error messages never contain absolute paths or raw file system details; raw errors are kept in the host log via `cause`.
- Routes are mounted first on the host `connection` fetch routes (subject to host browser peer authentication); when `connection` is unavailable, they fall back to `webServer` prefix routes and call `connection.requestRejection` at the start of each handler, returning 401 or 403 when authentication fails.
- Attachments are not deleted, and title caches in `session_projcache` are not deleted.

See [docs/DESIGN.md](docs/DESIGN.md) for the full architecture, API contract, and failure handling (Chinese).

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md): architecture, component responsibilities, data sources, API contract, and security boundaries (Chinese).
- [docs/RELEASING.md](docs/RELEASING.md): maintainer release process (Chinese).
- [CHANGELOG.md](CHANGELOG.md): release notes (Chinese).
- [CONTRIBUTING.md](CONTRIBUTING.md): contributing guide (Chinese).
- [SECURITY.md](SECURITY.md): security policy and vulnerability reporting (Chinese).

## Development and testing

For local development, link this repository in the DSH profile (`profiles/<profile>/package.json`) under `dependencies`:

```json
"dsh-archive-manager": "link:<absolute path to the local repository>"
```

Make sure `dsh.profile.bundles` includes `dsh-archive-manager`, then run `pnpm install` in that profile directory.

```bash
npm test                             # self-check + unit tests
npm run check                        # syntax and JSON self-check (node scripts/check.mjs)
npm pack --dry-run                   # inspect release package contents
node scripts/smoke-readonly.mjs      # read-only smoke test against DSH_HOME (defaults to ~/.dsh)
node scripts/diagnose-readonly.mjs   # compare files before and after read-only calls
```

The read-only smoke scripts read the `DSH_HOME` environment variable and fall back to `~/.dsh` when it is unset. The scripts call read-only endpoints such as `list`, `detail`, and `stats` against `DSH_HOME`; checks whose data sources are absent (empty archive, missing `sessions/`, no display sources) are skipped, and the file and directory state of `<DSH_HOME>/archive-manager/` is compared before and after the calls. The diagnose script likewise snapshots `archive-manager/` and attributes changes under it to the plugin rather than to host activity.

Detailed docs are currently in Chinese.

## Known limitations

- Restore, trash restore, orphan cleanup, and the host index cleanup of permanent delete depend on the host `workspaceRegistry`; restore/trash restore/orphan cleanup return 500 `no-registry` when it is missing, while permanent delete still deletes the trash payload and reports `no-registry` in `recordCleanup.error`. Archive records with a missing log cannot be restored (the server returns 409 `no-log`); use **Clean up orphan records** instead.
- The live check depends on the host `sessions` service (and reads `sessionPersistence` headers when a live session has `parentSession`); when those services are unavailable the check is skipped and deletion proceeds, so sessions still loaded by the host cannot be blocked from permanent delete or empty trash in that degraded mode.
- Session logs are an opaque format: the list only reads file metadata; details read and decode the first 64 KB prefix, falling back to a full read when the prefix does not contain the first user message; no full-text index is built and logs are never modified.
- The event count from a prefix read is only a lower bound; the API returns `eventCountExact: false`.
- When the projcache field is missing, `createdAt` uses the log file's `birthtimeMs`; it is empty when the file system does not record creation time.
- Activity checks depend on the host `workspace/session-activity` event; when ctx has no events capability the probe is unavailable, soft delete logs a warning and continues, and whether a session is running cannot be determined.
- Permanent delete through the host `deleteSession` also deletes remaining subagent/side-branch logs of that session and includes their session IDs in `removedSessionIds`.
- The fallback path (no `connection` service) depends on the host's `connection.requestRejection`; when the host lacks that method, a warning is logged once and the endpoints remain reachable.
- The archive list returns at most 200 entries by default (API `limit` max 500); narrow the range with search. The target set of a batch move is not subject to that limit.
- The trash does not expire automatically; restore or permanently delete entries manually.
- When soft-deleting an unarchived session (reachable only through the API), its workspace slot remains until the host restarts and filters it out.

## License

[MIT](LICENSE)
