# Real-data E2E coverage map

This maps every Vitest file in `src/test/**/*.test.ts` to the repeatable real-data
runner in this folder. The runner uses the live TickTick account, the Obsidian
plugin in `E:\otherDev\test-vault`, and the vault files on disk.

Categories:

- **A** — directly testable end to end: TickTick task writes or vault line edits,
  then assert TickTick state, Dexie state, and vault markdown.
- **B** — indirectly testable: needs a plugin/CDP call, settings toggle, or an API
  helper for lists/projects/tags.
- **C** — unit-only: pure functions, mocked services/Dexie, CSS/DOM assertions.
  These stay as Vitest gates; no meaningful live-account equivalent.

## Running

```bash
npm run test:unit          # Vitest, one shot (mocked/unit tests)
npm run test:e2e           # full live run: builds, deploys, reloads, then tests
npm run test:e2e:g13       # G13 only, reuses the deployed plugin
```

`npm test` stays the Vitest watch mode for unit tests. The `test:e2e*` scripts
require the live TickTick credentials, Obsidian running with CDP on the test
vault, and mutate real lists/tasks (they clean up after themselves).

Scenario groups:

| Group | Area |
|-------|------|
| G1 | Won't do (`-1`, `[-]`, `❌`) |
| G2 | In progress (`[/]`) |
| G3 | Completion / cancelled dates |
| G4 | Dataview ↔ emoji format |
| G5 | Tasks-only + unknown Dataview fields |
| G6 | Move / parent / project changes |
| G7 | Deletion / recovery / missing-line repair |
| G8 | Reminders |
| G9 | Recurrence |
| G10 | Notes |
| G11 | Tags and hierarchy |
| G12 | Full sync / echo / checkpoint / journal |
| G13 | List lifecycle and project sync |
| G14 | Task creation / new file / default folder |
| G15 | Settings matrix |

## File map

| Vitest file | Cat. | Groups |
|-------------|------|--------|
| `src/test/wontDoStatus.test.ts` | A | G1, G2, G3 |
| `src/test/wontDoStatus.operations.test.ts` | A | G1, G2 |
| `src/test/wontDoStatus.styles.test.ts` | C | — |
| `src/test/version.test.ts` | C | — |
| `src/test/tasks.test.ts` | C | — |
| `src/test/taskParser.ticktickTag.test.ts` | B | G11, G15 |
| `src/test/taskParser.test.ts` | A | G11 |
| `src/test/taskParser.reminders.test.ts` | A | G8 |
| `src/test/sync.test.ts` | C | G7, G12 (indirect) |
| `src/test/services/VaultSyncCoordinator.test.ts` | B | G12 |
| `src/test/services/updatePathWritesMissingTasks.test.ts` | B | G7, G14 |
| `src/test/services/TickTickService.test.ts` | C | — |
| `src/test/services/TicktickRestAPI.test.ts` | C | — |
| `src/test/services/ScheduledSyncService.test.ts` | C | G12 (indirect) |
| `src/test/services/taskModificationDetector.paused.test.ts` | B | G13 |
| `src/test/services/taskModificationDetector.parent.test.ts` | A | G6 |
| `src/test/services/taskModificationDetector.move.test.ts` | A | G6 |
| `src/test/services/taskModificationDetector.deleted.test.ts` | A | G7 |
| `src/test/services/taskModificationDetector.cancelledRepair.test.ts` | A | G1 |
| `src/test/services/TagService.test.ts` | B | G11 |
| `src/test/services/ProjectSyncService.test.ts` | B | G13, G14 |
| `src/test/services/popoutCompatibility.test.ts` | C | — |
| `src/test/services/listLifecycle.actions.test.ts` | B | G13 |
| `src/test/services/listLifecycle.trash.test.ts` | B | G13 |
| `src/test/services/listLifecycle.restore.test.ts` | B | G13 |
| `src/test/services/listLifecycle.pause.test.ts` | B | G13 |
| `src/test/repositories/TaskRepository.test.ts` | C | — |
| `src/test/repositories/TaskCache.test.ts` | C | — |
| `src/test/repositories/FileTaskQueries.test.ts` | C | — |
| `src/test/reminderConverter.test.ts` | A | G8 |
| `src/test/RecurrenceConverter.test.ts` | A | G9 |
| `src/test/query/TaskDisplayProcessor.test.ts` | C | — |
| `src/test/pull_field_mapping.test.ts` | B | G1, G2, G12 |
| `src/test/NewFileMap.addTask.test.ts` | A | G14 |
| `src/test/NewFileMap.roundtrip.test.ts` | A | G7, G11, G14 |
| `src/test/journal.test.ts` | B | G12 |
| `src/test/getNoteString.test.ts` | A | G10, G15 |
| `src/test/dexieBundling.test.ts` | C | — |
| `src/test/db/projects.test.ts` | C | G13 (indirect) |
| `src/test/db/files.test.ts` | C | G14 (indirect) |
| `src/test/db/tasks.test.ts` | C | G7 (indirect) |
| `src/test/dateMan_timezone_drift.test.ts` | A | G3 |
| `src/test/dateMan_scheduled.test.ts` | A | G3 |
| `src/test/dateMan_completion_date_209.test.ts` | A | G3 |
| `src/test/dataviewFormat.test.ts` | A | G4, G5, G15 |
| `src/test/convertTaskToLine.note-first-line.test.ts` | A | G10 |
| `src/test/convertLineToTask.note-destination.test.ts` | A | G10 |
| `src/test/convertLineToTask.deepHierarchy.test.ts` | B | G11 |
| `src/test/conflicts.test.ts` | C | — |
| `src/test/api/projectLifecycle.test.ts` | B | G13 |
| `src/test/api/reminderPayload.test.ts` | C | G8 (indirect) |
| `src/test/api/responseBoundary.test.ts` | C | — |
| `src/test/services/atomicFileWrites.test.ts` | C | — |
| `src/test/a11yStyles.test.ts` | C | — |
| `src/test/modals/duplicateSortA11y.test.ts` | C | — |
| `src/test/ui/settingsDefinitions.test.ts` | C | — |

## Runner order

Groups run in this order so the harness is proven before it mutates anything:

1. G12 full sync / echo / checkpoint
2. G1 won't do
3. G2 in progress
4. G3 completion dates
5. G4 format switching
6. G5 vault-only fields
7. G8 reminders
8. G9 recurrence
9. G14 creation / placement
10. G10 notes
11. G11 tags / hierarchy
12. G6 move / parent / project
13. G7 deletion / recovery
14. G13 list lifecycle
15. G15 settings matrix

### G13 list lifecycle

The runner exercises the list-management path with disposable `E2E-RR-` lists:

- plugin `createList` -> TickTick list, local cache row, and vault file;
- a task in the new list imports into that list's file;
- plugin `archiveList` -> TickTick `closed`, frozen local state, file moved to
  `archivedListsFolder`;
- plugin `restoreList` -> active TickTick list, unfrozen state, file back at its
  original path;
- plugin pause -> a new TickTick task is not imported; resume -> a full sync
  catches the task up and imports it (the delta cursor moves on while paused);
- plugin `deleteList` -> remote list gone, local project row gone, file removed,
  task rows marked deleted;
- API `createProject` -> project-sync creates the vault file; API rename -> the
  list file is renamed and keeps its task lines; the disposable list is removed.

Lifecycle prompts are disabled for this group: the plugin actions are called
directly, and the runner must not answer a prompt for a user's real archived
list. All created lists are removed in `finally` (unless `--keep-tasks`).

## Isolation rules

- Every task title, note, tag, project, and temporary markdown file is generated
  with an `E2E-RR-<timestamp>-<label>` prefix. Lists are treated as disposable:
  the runner cleans up every list it creates, and a startup sweep removes stale
  `E2E-RR-` lists (remote, local cache, file, and task rows).
- Cleanup runs in `finally`, plus a final sweep of stale `E2E-RR-` tasks.
- Settings and `data.json` are snapshotted and restored per mutating group.
- `automaticSynchronizationInterval` stays at `9999`; syncs are triggered
  explicitly so background jobs cannot race an assertion.
- Obsidian is launched with CDP on the dedicated test vault only. Its IndexedDB
  is **kept** — this run must not reset the user's local cache.
- Deleting a vault line can raise a confirmation modal. The runner patches both
  deletion-confirmation paths (`VaultSyncCoordinator` and `TaskDeletionHandler`)
  to auto-confirm only when every affected task title starts with `E2E-RR-`; any
  other modal is cancelled so real vault content is never deleted.
- Assertions poll; no fixed sleeps except bounded debounce waits.
