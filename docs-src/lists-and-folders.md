# Lists and Folders

TickTick lists live in your vault as Markdown files, and TickTick folders (project groups) are mirrored as vault folders. TickTickSync lets you create, archive, restore and delete lists without leaving Obsidian, and keeps the vault file and TickTick folder in step.

!!! note "The Inbox is special"
    The Inbox always exists in TickTick. It cannot be archived, restored or deleted from the plugin, and it is not offered in the list pickers.

## Command reference

| Operation | Command palette | File explorer |
|-----------|-----------------|---------------|
| Create a list | **Create a TickTick list** | Right-click a folder or empty space → **Create a TickTick list** |
| Archive a list | **Archive a TickTick list** | Right-click the list's file → **Archive TickTick list "…"** |
| Restore a list | **Restore an archived TickTick list** | Right-click the archived file → **Restore TickTick list "…"** |
| Delete a list | **Delete a TickTick list** | Right-click the list's file → **Delete TickTick list "…"** |

The archive, restore and delete entries appear on Markdown files that the plugin recognizes as a list file. The create entry appears on folders and on the empty space below the file tree; creating from empty space puts the list in the vault root.

## Creating a list

### From the command palette

1. Run **Create a TickTick list**.
2. Enter the list name.
3. Optionally turn on **Choose a folder** and pick the vault folder that should hold the new list file.

With **Choose a folder** off, the plugin uses its normal placement: the [default folder](configuration/sync-control.md#default-folder), inside the matching TickTick folder when [Organize Tasks by TickTick Folders](configuration/task-settings.md#organize-tasks-by-ticktick-folders) is enabled.

### From the file explorer

- Right-click a folder and choose **Create a TickTick list** to create the list there. The folder is pre-selected in the create dialog.
- Right-click empty space in the file explorer to create the list in the vault root.

### How the TickTick folder is chosen

TickTick folders are one level deep, while Obsidian folders can be nested. When you pick a vault folder, TickTickSync uses the **last folder in the path** as the TickTick folder. An existing TickTick folder with that name is reused; otherwise it is created first, and then the list is created inside it.

| Vault location you choose | Local file | TickTick folder |
|---------------------------|------------|-----------------|
| Vault root | `List.md` | none |
| Tasks folder itself (`tasksRoot`) | `tasksRoot/List.md` | none |
| One folder (`Projects`) | `Projects/List.md` | `Projects` |
| Subfolder of the tasks folder (`tasksRoot/Projects`) | `tasksRoot/Projects/List.md` | `Projects` |
| Nested (`this/is/deep`) | `this/is/deep/List.md` | `deep` |
| Existing folder (`Work`) | `Work/List.md` | `Work` (reused) |

For a nested folder such as `this/is/deep`, the plugin first warns that TickTick only supports one level of folders and tells you that the list will go into the TickTick folder `deep`. The full `this/is/deep` structure is still created in the vault; the other levels exist only locally. Cancelling the warning creates nothing.

A list file that was placed in a folder you chose is **user-managed**. Later folder reorganizations — including **Move Existing Files** and the **Organize Tasks by TickTick Folders** setting — leave it where you put it. Its tasks continue to go to that same file.

### Validation and errors

- Empty names are rejected.
- List names are unique (case-insensitively); creating a duplicate is refused.
- If TickTick rejects the request, a dialog shows TickTick's message. When the account is over its list limit it says **TickTick list limit reached**; other failures show the server's error text.
- If the TickTick folder cannot be created, the list is not created either.
- On success the new list file appears in the vault and opens automatically.

## Archiving and restoring lists

### Archive a list

Run **Archive a TickTick list** from the command palette, or right-click the list's file and choose **Archive TickTick list "…"**.

Archiving:

1. Archives (closes) the list in TickTick.
2. Moves its vault file into the **Archived lists folder** configured under [Sync Control → List lifecycle → Archived lists folder](configuration/sync-control.md#archived-and-deleted-lists). The default is `Archived`.
3. Pauses the list locally, so it takes no part in future pulls, pushes, task moves or folder reorganization until it is restored.

Only active lists are offered for archiving. If the same list is archived directly in TickTick, TickTickSync handles it on the next sync according to the [archived/deleted list settings](configuration/sync-control.md#archived-and-deleted-lists).

### Restore a list

Run **Restore an archived TickTick list**, or right-click the archived file and choose **Restore TickTick list "…"**.

Restoring reopens the list in TickTick, moves its file back and resumes syncing. A user-managed file returns to the folder it was archived from. A plugin-managed file returns to the location implied by the current folder settings.

If a file already exists at the restore target, you are asked how to resolve it (move and merge, delete one of the files, or skip). Choosing **skip** leaves the archived file where it is; the plugin retries the restore silently on later syncs once the conflict is gone.

## Deleting a list

Run **Delete a TickTick list**, or right-click the list's file and choose **Delete TickTick list "…"**. A confirmation dialog is always shown first, and deletion cannot be undone.

Deleting:

- removes the list and its tasks from TickTick;
- sends the list's vault file to the trash, using your Obsidian file-deletion setting;
- removes the list's local record, its task records and any leftover task lines.

Tasks from a deleted list can be recovered from the TickTick **Trash** folder, but they return to the Inbox because their original list no longer exists. Lists deleted directly in TickTick are handled by the [deleted-list setting](configuration/sync-control.md#archived-and-deleted-lists).

## Folders

TickTick folders group lists, and TickTickSync mirrors them as one vault folder level:

- Creating a list in a folder creates or reuses the matching TickTick folder automatically. Names are sanitized the same way as list names, and invalid characters (`\ / : * ? " < > |`) become `-`.
- The plugin does not provide separate create, rename, archive or delete actions for TickTick folders. Manage folders in TickTick; lists and their files follow the folder layout on later syncs, except for files you explicitly placed yourself.
- The **Archived lists folder** is an ordinary vault folder used to collect archived list files. It is not a TickTick folder.
- Pausing a list is different from archiving it: pausing is local-only and leaves the file and the list in TickTick untouched. See [Paused Lists](configuration/sync-control.md#paused-lists).
