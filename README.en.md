# dsh-archive-manager

[简体中文](README.md) | **English**

[![CI](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-archive-manager/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/axuan-1314/dsh-archive-manager)](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)

A DeepSeek Harness archive management plugin: view and search archived sessions, restore archived sessions, manage the trash, and clean up archive records whose logs are missing.

> [!NOTE]
> This is an unofficial community plugin and is not affiliated with DeepSeek.

- Current version: 0.3.7
- Requirements: DeepSeek Harness `>=0.3.0-0 <0.4.0`; Node.js `^22.19.0` or `>=24.0.0`
- Release packages: [GitHub Releases](https://github.com/axuan-1314/dsh-archive-manager/releases/latest)
- License: MIT

## Features

- **Archive list**: shows the title, directory, size, creation time, update time, and workspace of archived sessions, sorted by update time descending.
- **Search**: live, case-insensitive filtering by title, directory, workspace name, or session ID.
- **Restore**: removes a session from the archive set and returns it to its original workspace; only the archive state changes, no files on disk are touched.
- **Trash**: moving a session to the trash (soft delete) moves the whole session log directory into the plugin's trash directory, with restore, permanent delete, and empty trash support.
- **Batch move**: moves the entire archive set or the current search results to the trash in one action; requires typing a confirmation word, and can stop or skip running sessions first.
- **Orphan cleanup**: removes archive records whose logs no longer exist, and cleans up workspace slots that point to sessions that have disappeared.
- **Session details**: click an archived row to expand the first user message and event count; large logs only read the first 64 KB prefix, falling back to a full read when the first message is not in the prefix.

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
   - `dsh-archive-manager-0.3.7.tgz`: install package containing the files required at runtime;
   - `dsh-archive-manager-0.3.7.zip`: full source archive containing tests and documentation.
2. In DSH **Plugins → Add Plugin**, select the install package `dsh-archive-manager-0.3.7.tgz` or enter its absolute path.

After installation, an **Archive** entry appears in the left sidebar, and the main panel has two tabs: **Archive** and **Trash**.

## Usage

### Archive tab

- The top summary bar shows **Archived**, **Trash**, and **Total sessions**.
- The toolbar contains a search box, refresh, clean up orphan records, and move all to trash buttons; when a search term is entered, the button label changes to "Move filtered results".
- Each row shows the title, directory, size, creation time, update time, pinned marker, missing-log marker, and workspace, with **Restore** and **Move to Trash** actions; rows with missing logs show **Clean up record** instead of **Move to Trash**.
- Click the row body to expand details: first user message, event count, and short ID. When using the 64 KB prefix read, the event count is shown as "events ≥N"; with a full read it is shown as "events N".

### Moving to trash

- Single move: the session log directory is moved as a whole to `<DSH_HOME>/archive-manager/trash/<sessionId>/session/`, and a `meta.json` is written.
- The archive set is left unchanged: soft-deleted sessions remain in the archive set and show as "missing log" in the archive list, so deleted sessions do not reappear in the workspace session list. After permanent deletion from the trash, use **Clean up orphan records** to remove the record.
- Running sessions: by default the move is refused and the confirmation panel shows the current activity (turn, job, reminder, etc.); checking **Stop the session's ongoing activity first** requests the host to stop the activity before moving files.
- Batch move: requires typing the confirmation word "全部移入" (move all); the target set is recalculated server-side from the current query and is not limited by the number of displayed rows; checking **Stop ongoing activity of these sessions first** stops sessions before moving, otherwise running sessions are skipped, with skipped and failed items reported one by one.

### Trash tab

- Lists trash entries, including title, directory, size, deletion time, **originally archived** marker, and **corrupted metadata** marker.
- **Restore** moves the session directory back to its original location and restores the archived state if it was archived before deletion.
- **Permanent delete** deletes only that entry inside the trash and cannot be undone.
- **Empty trash** permanently deletes all entries one by one and requires typing the confirmation word "清空" (empty); failed entries are reported if some deletions fail.

### Cleaning up orphan records

**Clean up orphan records** cleans up two kinds of entries where "the record remains but the log is gone":

- Archive orphans: session IDs in the archive set with no corresponding session directory on disk.
- Workspace stale slots: session IDs still listed in a workspace's `sessionIds` that have no log on disk and are not in the archive set.

Cleanup only modifies the archive set and workspace records; it does not move files, does not write to the trash, and has no undo entry; entries whose payload is still in the trash are skipped.

## Data and security boundaries

- Read-only sources: `<DSH_HOME>/storages/workspace.json` (archive set, pinned set, workspace records), `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json` (title, working directory, creation time), and `<DSH_HOME>/sessions/<project directory key>/<sessionId>/session.v4.jsonl.zstd` (session logs).
- The only writable location: `<DSH_HOME>/archive-manager/`. Permanent deletion only acts inside the trash directory; original logs are only moved to the trash by directory rename.
- Archive state changes go through the host `workspaceRegistry`; restore, trash restore, and orphan cleanup require that service and return `no-registry` when it is missing. Soft delete has zero dependency on `workspaceRegistry`.
- Session IDs only allow `[A-Za-z0-9_-]{1,128}`; trash paths are validated by `assertInsideTrash`.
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
node --test                          # unit tests
npm run check                        # syntax check
node scripts/smoke-readonly.mjs      # read-only smoke test against DSH_HOME (defaults to ~/.dsh)
node scripts/diagnose-readonly.mjs   # compare files before and after read-only calls
```

The read-only smoke scripts read the `DSH_HOME` environment variable and fall back to `~/.dsh` when it is unset. The scripts call read-only endpoints such as `list`, `detail`, and `stats` against `DSH_HOME`, and compare the file state of `<DSH_HOME>/archive-manager/` before and after the calls.

Detailed docs are currently in Chinese.

## Known limitations

- Restore, trash restore, and orphan cleanup depend on the host `workspaceRegistry`; without that service they return 500 `no-registry`.
- Session logs are an opaque format: the list only reads file metadata; details read and decode the first 64 KB prefix, falling back to a full read when the prefix does not contain the first user message; no full-text index is built and logs are never modified.
- The event count from a prefix read is only a lower bound; the API returns `eventCountExact: false`.
- When the projcache field is missing, `createdAt` uses the log file's `birthtimeMs`; it is empty when the file system does not record creation time.
- Activity checks depend on the host `workspace/session-activity` event; when ctx has no events capability the probe is unavailable, soft delete logs a warning and continues, and whether a session is running cannot be determined.
- The fallback path (no `connection` service) depends on the host's `connection.requestRejection`; when the host lacks that method, a warning is logged once and the endpoints remain reachable.
- The archive list returns at most 200 entries by default (API `limit` max 500); narrow the range with search. The target set of a batch move is not subject to that limit.
- The trash does not expire automatically; restore or permanently delete entries manually.
- When soft-deleting an unarchived session (reachable only through the API), its workspace slot remains until the host restarts and filters it out.

## License

[MIT](LICENSE)
