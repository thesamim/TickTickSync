export interface NotableChange {
	version: string;
	title: string;
	description: string;
	anchor: string;
}

export const NOTABLE_CHANGES: NotableChange[] = [
	{
		version: '1.0.36',
		title: "Prior to 1.0.36 — New Task Limiting Rules",
		description: "Introduced AND/OR limiting rules for tag + project combinations\nTasks tagged `#ticktick` always upload to TickTick\nLimiting project and/or tag control which tasks sync from TickTick to Obsidian",
		anchor: '1.0.36',
	},
	{
		version: '1.0.40',
		title: "1.0.36 → 1.0.40 — New Date/Time Handling",
		description: "Start/Scheduled date, Due date, Creation date, Completed date, and Cancelled date are all treated as distinct fields\nDate times are now preserved across syncs\nOld date formats are converted automatically on next sync\nTime representation uses `[hh:mm]` syntax in task lines",
		anchor: '1.0.40',
	},
	{
		version: '1.1.1',
		title: "1.0.40 → 1.1.1 — Note Synchronization",
		description: "Notes are now synchronized between TickTick and Obsidian\nMarkdown formatting is preserved",
		anchor: '1.1.1',
	},
	{
		version: '1.1.7',
		title: "1.1.1 → 1.1.7 — Note & Default Project Settings",
		description: "Note synchronization is now optional (toggle in settings)\nDefault project settings fixed: updates from TickTick no longer misplace tasks in files without project associations",
		anchor: '1.1.7',
	},
	{
		version: '1.1.8',
		title: "1.1.7 → 1.1.8 — Configurable Task Links",
		description: "Links between Obsidian and TickTick can now be configured: **No Link**, **Link in Task**, or **Link in Description**",
		anchor: '1.1.8',
	},
	{
		version: '1.1.10',
		title: "1.1.9 → 1.1.10 — Several Enhancements",
		description: "Tasks created in a file stay in that file when updated from TickTick (fixes duplicate task issues)\nBackup settings moved to Manual Operations section\nNote separator is now configurable (custom delimiter or none)\nNew note separator option for DataView compatibility",
		anchor: '1.1.10',
	},
	{
		version: '1.1.14',
		title: "1.1.11 → 1.1.14 — Desktop SSO / 2FA Login",
		description: "Desktop users with SSO or 2FA can now log in via a web browser\nMobile still requires regular login, but can use the session authenticated from desktop",
		anchor: '1.1.14',
	},
	{
		version: '1.1.16',
		title: "1.1.15 → 1.1.16 — Note Handling Improvements",
		description: "Notes can now contain checklist items and TickTick task links\nTo start a new note, just indent the line after the task by two spaces — no need to type delimiters",
		anchor: '1.1.16',
	},
	{
		version: '2.0.1',
		title: "1.1.7 → 2.0.1",
		description: "Complete re-architecture for better cross-device handling\nGeneral performance improvements\n**Recurrence processing**\n**Task display visibility controls** — custom rendering for TickTick tasks in reading & edit mode\n**Granular link hiding** for TickTick tasks in reading & edit mode\n**Sync journal persisted to Dexie**, with modal viewer\n**Device identity & tracking** — mobile device ID capture, device naming in settings\n**Project preservation** — follow TickTick project folder structure\n**Orphan task detection** modal, **found duplicate tasks** modal\n**Conflict resolution** logging\n**Access control / SSO 2FA login** improvements\n**Soft-delete task lifecycle** — auto-cleanup of deleted tasks after configurable retention period (default 7 days), manual permanent deletion, recovery,\n**Tag handling overhaul** — case-sensitivity respected, sub-tags handled correctly.\n**Case-insensitive project matching** (via normalized dashes)\n**Task file stickiness on sync** — tasks stay associated with their source file across syncs",
		anchor: '2.0.1',
	},
	{
		version: '2.0.5',
		title: "2.0.1 → 2.0.5 — Sync Fixes & TickTick Tag Handling",
		description: "**Fresh installs now sync correctly** — tasks pulled from TickTick appear in your vault from the very first sync (project-to-file mapping is created automatically)\n**All-day task dates no longer drift** — due dates on all-day tasks could shift by a day on each sync in some timezones; now stable\n**TickTick tag handling is now configurable** — new settings under **Task Display** let you stop injecting the `ticktick` tag onto TickTick tasks, and strip the legacy tag when you reset your tasks\n**Better documentation** — sync timing, conflict handling, and known TickTick quirks are now covered in the docs\n**Make settings 1.13.x compatible**\nGeneral stability and performance improvements",
		anchor: '2.0.5',
	},
	{
		version: '2.0.8',
		title: "2.0.5 → 2.0.8 — Misplaced File Conflict Resolution & Sync Fixes",
		description: "**Misplaced project files are now resolved instead of duplicated** — when a new vault file matches a project by name but is located outside the expected folder, you're asked how to proceed: move it to the correct location (merging the two files if one already exists), delete the misplaced file, delete the file at the correct location, or skip (leaves the file unassociated)\n**Reminders** — set TickTick reminders from Obsidian with the `⏰` emoji plus a relative duration (`⏰ 30m`, `⏰ 1d`, `⏰ 0m` for on time, `⏰ off` to clear). Multiple `⏰` tokens add multiple reminders. Editing a task without `⏰` no longer wipes reminders set in the TickTick app. See [Task Format](task-format.md#reminders).\n**Aggregated deletions** — tasks missing from TickTick are now grouped into a single confirmation dialog\n**Project rename safety** — guard added so a renamed project can't be mistaken for a moved project\nGeneral stability and performance improvements",
		anchor: '2.0.8',
	},
	{
		version: '2.0.10',
		title: "2.0.8 → 2.0.10 — Reminder Creation from Obsidian",
		description: "**Create tasks with reminders** — writing `⏰ 30m` on a new Obsidian task now creates it in TickTick with the reminder set (previously reminders were only pulled from TickTick, not pushed on create). See [Task Format](task-format.md#reminders).\n**Multiple reminders round-trip correctly** — reminders synced from TickTick are fully preserved when editing the task in Obsidian, including their IDs and trigger values.",
		anchor: '2.0.10',
	},
	{
		version: '2.0.15',
		title: "2.0.10 → 2.0.15 — Sync, Reminder & Tag Fixes",
		description: "**Missing project files are re-created on sync** instead of their tasks being deleted (#386)\n**Sync checkpoints persist after errors**, and files no longer gain stray blank lines when a sync has nothing to add (#383)\n**Android reminders fixed** — reminder IDs are now generated so reminders sync correctly on mobile\n**Hyphens in tags are handled correctly**\n**Task link setting is honored** when setting the task title during sync\n**Runs alongside other Dexie-based plugins** (e.g. Omnisearch) — no more \"Two different versions of Dexie loaded\" plugin failure\nGeneral stability and performance improvements",
		anchor: '2.0.15',
	},
	{
		version: '2.0.16',
		title: "2.0.15 → 2.0.16 — Archived & Deleted List Handling",
		description: "**Pause a list manually at any time** — pause or resume any active list from **Sync Control → List lifecycle → Paused lists** or with the **Pause or resume a list** command. Paused lists are not synced in either direction, disappear from project dropdowns, and their files stay where they are. Edits made to tasks while a list is paused are kept in the file and sync on the next scheduled or manual sync after you resume it.\n**Archived, deleted and paused lists stop syncing** — a list archived in TickTick (or deleted there, or paused by you) is left alone: no pulls, pushes, moves, dropdown entries or folder reorganization. Handling is opt-in under **Sync Control → List Lifecycle**, and archived files can be collected in a folder of your choice (default `Archived`). Tasks from a deleted list are treated as moved without showing move notifications.\n**Unarchiving a list puts its file back** — the file returns to the list's current location. If a file already exists there, you choose to move and merge, delete one of the two files, or skip; a skipped restore is retried silently once the conflict is gone.\n**Trashing a deleted list's file cleans the database** — its tasks are removed rather than moved to the default project, with no move notifications.\n**New lists appear immediately in project dropdowns** — lists created in TickTick, even ones without tasks, can be selected under **Sync Control** without waiting for a sync.\n**Task display settings hold in Live Preview and Reading mode** - link, ID and tag visibility stays applied while editing, and nested subtasks no longer hide their parent's metadata.\n**Parent-change notices show the real parent** - when a task's parent changes, the notice now shows the parent's title and id instead of repeating `none`, falls back to the id when the parent isn't cached, and stays silent when the parent relationship didn't actually change (#404).\n**Parent changes made in TickTick are announced** - when a task is re-parented in TickTick, the vault update now shows one notice per affected file naming the new parent instead of changing the file silently. Paused, archived and deleted lists remain silent.\nGeneral stability and performance improvements",
		anchor: '2.0.16',
	},
	{
		version: '2.0.17',
		title: "2.0.16 → 2.0.17 — List Management, Dataview Format & Status Support",
		description: "**Manage lists from Obsidian** — create, archive, restore and delete TickTick lists with the new **Create a TickTick list**, **Archive a TickTick list**, **Restore an archived TickTick list** and **Delete a TickTick list** commands, or by right-clicking in the file explorer. Deleting always asks for confirmation first. See [Lists and Folders](lists-and-folders.md).\n**Create lists in folders** — the create dialog can place the list file in a vault folder, and the list is created inside the matching TickTick folder (created first if missing). TickTick only supports one folder level, so for a nested vault folder you're warned that the deepest folder name becomes the TickTick folder while the full local path is still created. Files you place yourself stay where you put them during later folder reorganizations, and their tasks keep syncing to that file.\n**Dataview task format** — choose **Tasks Emoji Format** or **Tasks Dataview Format** under **Settings → TickTickSync → Task format**. Both formats are always read, so a vault can move to the new format gradually; writing follows the selected format. Dates, priority and recurrence convert either way, and Tasks-only fields (`🆔`/`[id::]`, `⛔`/`[dependsOn::]`, `🏁`/`[onCompletion::]`) plus unknown Dataview fields are preserved on the task line. See [Task Format](task-format.md).\n**\"Won't do\" status is supported** — tasks marked won't do in TickTick now appear as cancelled `[-]` tasks with their `❌` date in Obsidian, and marking a task `[-]` in Obsidian marks it won't do in TickTick.\n**\"In Progress\" is preserved** — the Tasks checkbox `[/]` is kept as a vault-only state while the task is open in TickTick; it survives syncs and is replaced only when the task is closed or marked won't do. Cancelled checklist items are shown as completed.\nGeneral stability and performance improvements",
		anchor: '2.0.17',
	},
	{
		version: '2.0.18',
		title: "2.0.17 → 2.0.18 Minor Code Enhancements",
		description: "**Centralize Regex Evaluation** — Eliminate the possibility of change drifts.\n**Resolve Lint Issues** — Address Obsidian lint issues",
		anchor: '2.0.18',
	},
	{
		version: '2.0.19',
		title: "2.0.18 → 2.0.19 — Per-Vault Login Sessions & TickTick Client Update",
		description: "**Independent login sessions per vault** — SSO/web (\"Login with TickTick\") and Regular Login now keep each vault's cookies and Electron login session separate by vault and home server, so signing in with one account no longer switches other vaults to it (#379).\n**Log out of a vault** — a **Log out** button in Settings → Access Control clears this vault's token, inbox ID, checkpoint, stored cookie and web login session without affecting other vaults.\n**Account switch confirmation** — signing in to a different TickTick account asks for confirmation before replacing the current vault's credentials; cancelling keeps the existing login. When already signed in, **Login with TickTick** clears that vault's cached web session and requires a deliberate sign-in instead of silently reusing the old one.\n**Updated TickTick web client identity**",
		anchor: '2.0.19',
	}
];
