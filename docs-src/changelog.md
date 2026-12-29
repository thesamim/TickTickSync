# Changelog
!!! tip "If TickTickSync provides value."
    <a href='https://ko-fi.com/O0C12398ZK' target='_blank'><img height='36' style='border:0px;height:36px;' src='https://storage.ko-fi.com/cdn/kofi6.png?v=6' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>

## Notable Changes

### 2.0.18 → 2.0.19 — Per-Vault Login Sessions & TickTick Client Update { #2.0.19 }

- **Independent login sessions per vault** — SSO/web ("Login with TickTick") and Regular Login now keep each vault's cookies and Electron login session separate by vault and home server, so signing in with one account no longer switches other vaults to it (#379).
- **Log out of a vault** — a **Log out** button in Settings → Access Control clears this vault's token, inbox ID, checkpoint, stored cookie and web login session without affecting other vaults.
- **Account switch confirmation** — signing in to a different TickTick account asks for confirmation before replacing the current vault's credentials; cancelling keeps the existing login. When already signed in, **Login with TickTick** clears that vault's cached web session and requires a deliberate sign-in instead of silently reusing the old one.
- **Updated TickTick web client identity** 

### 2.0.17 → 2.0.18 Minor Code Enhancements { #2.0.18 }

- **Centralize Regex Evaluation** — Eliminate the possibility of change drifts.
- **Resolve Lint Issues** — Address Obsidian lint issues

### 2.0.16 → 2.0.17 — List Management, Dataview Format & Status Support { #2.0.17 }

- **Manage lists from Obsidian** — create, archive, restore and delete TickTick lists with the new **Create a TickTick list**, **Archive a TickTick list**, **Restore an archived TickTick list** and **Delete a TickTick list** commands, or by right-clicking in the file explorer. Deleting always asks for confirmation first. See [Lists and Folders](lists-and-folders.md).
- **Create lists in folders** — the create dialog can place the list file in a vault folder, and the list is created inside the matching TickTick folder (created first if missing). TickTick only supports one folder level, so for a nested vault folder you're warned that the deepest folder name becomes the TickTick folder while the full local path is still created. Files you place yourself stay where you put them during later folder reorganizations, and their tasks keep syncing to that file.
- **Dataview task format** — choose **Tasks Emoji Format** or **Tasks Dataview Format** under **Settings → TickTickSync → Task format**. Both formats are always read, so a vault can move to the new format gradually; writing follows the selected format. Dates, priority and recurrence convert either way, and Tasks-only fields (`🆔`/`[id::]`, `⛔`/`[dependsOn::]`, `🏁`/`[onCompletion::]`) plus unknown Dataview fields are preserved on the task line. See [Task Format](task-format.md).
- **"Won't do" status is supported** — tasks marked won't do in TickTick now appear as cancelled `[-]` tasks with their `❌` date in Obsidian, and marking a task `[-]` in Obsidian marks it won't do in TickTick.
- **"In Progress" is preserved** — the Tasks checkbox `[/]` is kept as a vault-only state while the task is open in TickTick; it survives syncs and is replaced only when the task is closed or marked won't do. Cancelled checklist items are shown as completed.
- General stability and performance improvements

### 2.0.15 → 2.0.16 — Archived & Deleted List Handling { #2.0.16 }

- **Pause a list manually at any time** — pause or resume any active list from **Sync Control → List lifecycle → Paused lists** or with the **Pause or resume a list** command. Paused lists are not synced in either direction, disappear from project dropdowns, and their files stay where they are. Edits made to tasks while a list is paused are kept in the file and sync on the next scheduled or manual sync after you resume it.
- **Archived, deleted and paused lists stop syncing** — a list archived in TickTick (or deleted there, or paused by you) is left alone: no pulls, pushes, moves, dropdown entries or folder reorganization. Handling is opt-in under **Sync Control → List Lifecycle**, and archived files can be collected in a folder of your choice (default `Archived`). Tasks from a deleted list are treated as moved without showing move notifications.
- **Unarchiving a list puts its file back** — the file returns to the list's current location. If a file already exists there, you choose to move and merge, delete one of the two files, or skip; a skipped restore is retried silently once the conflict is gone.
- **Trashing a deleted list's file cleans the database** — its tasks are removed rather than moved to the default project, with no move notifications.
- **New lists appear immediately in project dropdowns** — lists created in TickTick, even ones without tasks, can be selected under **Sync Control** without waiting for a sync.
- **Task display settings hold in Live Preview and Reading mode** - link, ID and tag visibility stays applied while editing, and nested subtasks no longer hide their parent's metadata.
- **Parent-change notices show the real parent** - when a task's parent changes, the notice now shows the parent's title and id instead of repeating `none`, falls back to the id when the parent isn't cached, and stays silent when the parent relationship didn't actually change (#404).
- **Parent changes made in TickTick are announced** - when a task is re-parented in TickTick, the vault update now shows one notice per affected file naming the new parent instead of changing the file silently. Paused, archived and deleted lists remain silent.
- General stability and performance improvements

### 2.0.10 → 2.0.15 — Sync, Reminder & Tag Fixes { #2.0.15 }

- **Missing project files are re-created on sync** instead of their tasks being deleted (#386)
- **Sync checkpoints persist after errors**, and files no longer gain stray blank lines when a sync has nothing to add (#383)
- **Android reminders fixed** — reminder IDs are now generated so reminders sync correctly on mobile
- **Hyphens in tags are handled correctly**
- **Task link setting is honored** when setting the task title during sync
- **Runs alongside other Dexie-based plugins** (e.g. Omnisearch) — no more "Two different versions of Dexie loaded" plugin failure
- General stability and performance improvements

### 2.0.8 → 2.0.10 — Reminder Creation from Obsidian { #2.0.10 }

- **Create tasks with reminders** — writing `⏰ 30m` on a new Obsidian task now creates it in TickTick with the reminder set (previously reminders were only pulled from TickTick, not pushed on create). See [Task Format](task-format.md#reminders).
- **Multiple reminders round-trip correctly** — reminders synced from TickTick are fully preserved when editing the task in Obsidian, including their IDs and trigger values.

### 2.0.5 → 2.0.8 — Misplaced File Conflict Resolution & Sync Fixes { #2.0.8 }

- **Misplaced project files are now resolved instead of duplicated** — when a new vault file matches a project by name but is located outside the expected folder, you're asked how to proceed: move it to the correct location (merging the two files if one already exists), delete the misplaced file, delete the file at the correct location, or skip (leaves the file unassociated)
- **Reminders** — set TickTick reminders from Obsidian with the `⏰` emoji plus a relative duration (`⏰ 30m`, `⏰ 1d`, `⏰ 0m` for on time, `⏰ off` to clear). Multiple `⏰` tokens add multiple reminders. Editing a task without `⏰` no longer wipes reminders set in the TickTick app. See [Task Format](task-format.md#reminders).
- **Aggregated deletions** — tasks missing from TickTick are now grouped into a single confirmation dialog
- **Project rename safety** — guard added so a renamed project can't be mistaken for a moved project
- General stability and performance improvements

### 2.0.1 → 2.0.5 — Sync Fixes & TickTick Tag Handling { #2.0.5 }

- **Fresh installs now sync correctly** — tasks pulled from TickTick appear in your vault from the very first sync (project-to-file mapping is created automatically)
- **All-day task dates no longer drift** — due dates on all-day tasks could shift by a day on each sync in some timezones; now stable
- **TickTick tag handling is now configurable** — new settings under **Task Display** let you stop injecting the `ticktick` tag onto TickTick tasks, and strip the legacy tag when you reset your tasks
- **Better documentation** — sync timing, conflict handling, and known TickTick quirks are now covered in the docs
- **Make settings 1.13.x compatible** 
- General stability and performance improvements

### 1.1.7 → 2.0.1 { #2.0.1 }

- Complete re-architecture for better cross-device handling
- General performance improvements
- **Recurrence processing** 
- **Task display visibility controls** — custom rendering for TickTick tasks in reading & edit mode 
- **Granular link hiding** for TickTick tasks in reading & edit mode
- **Sync journal persisted to Dexie**, with modal viewer 
- **Device identity & tracking** — mobile device ID capture, device naming in settings
- **Project preservation** — follow TickTick project folder structure
- **Orphan task detection** modal, **found duplicate tasks** modal
- **Conflict resolution** logging 
- **Access control / SSO 2FA login** improvements
- **Soft-delete task lifecycle** — auto-cleanup of deleted tasks after configurable retention period (default 7 days), manual permanent deletion, recovery, 
- **Tag handling overhaul** — case-sensitivity respected, sub-tags handled correctly.
- **Case-insensitive project matching** (via normalized dashes)
- **Task file stickiness on sync** — tasks stay associated with their source file across syncs

### 1.1.15 → 1.1.16 — Note Handling Improvements { #1.1.16 }

- Notes can now contain checklist items and TickTick task links
- To start a new note, just indent the line after the task by two spaces — no need to type delimiters

### 1.1.11 → 1.1.14 — Desktop SSO / 2FA Login { #1.1.14 }

- Desktop users with SSO or 2FA can now log in via a web browser
- Mobile still requires regular login, but can use the session authenticated from desktop

### 1.1.9 → 1.1.10 — Several Enhancements { #1.1.10 }

- Tasks created in a file stay in that file when updated from TickTick (fixes duplicate task issues)
- Backup settings moved to Manual Operations section
- Note separator is now configurable (custom delimiter or none)
- New note separator option for DataView compatibility

### 1.1.7 → 1.1.8 — Configurable Task Links { #1.1.8 }

- Links between Obsidian and TickTick can now be configured: **No Link**, **Link in Task**, or **Link in Description**

### 1.1.1 → 1.1.7 — Note & Default Project Settings { #1.1.7 }

- Note synchronization is now optional (toggle in settings)
- Default project settings fixed: updates from TickTick no longer misplace tasks in files without project associations

### 1.0.40 → 1.1.1 — Note Synchronization { #1.1.1 }

- Notes are now synchronized between TickTick and Obsidian
- Markdown formatting is preserved

### 1.0.36 → 1.0.40 — New Date/Time Handling { #1.0.40 }

- Start/Scheduled date, Due date, Creation date, Completed date, and Cancelled date are all treated as distinct fields
- Date times are now preserved across syncs
- Old date formats are converted automatically on next sync
- Time representation uses `[hh:mm]` syntax in task lines

### Prior to 1.0.36 — New Task Limiting Rules { #1.0.36 }

- Introduced AND/OR limiting rules for tag + project combinations
- Tasks tagged `#ticktick` always upload to TickTick
- Limiting project and/or tag control which tasks sync from TickTick to Obsidian

