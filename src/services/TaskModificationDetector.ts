/**
 * TaskModificationDetector - Detects task changes in markdown files
 * Extracts modification detection logic from SyncModule (lines ~158-756)
 *
 * Responsibilities:
 * - Detect new tasks added to files
 * - Detect modifications to existing tasks
 * - Detect task items (sub-tasks) changes
 * - Calculate change hashes for efficiency
 */

import {
	App,
	Editor,
	type EditorPosition,
	type MarkdownFileInfo,
	MarkdownView,
	Notice,
	TFile,
	TFolder
} from 'obsidian';
import type TickTickSync from '@/main';
import type { ITask } from '@/api/types/Task';
import type { LocalTask } from '@/db/schema';
import { NewFileMap, type ITaskItemRecord, type ITaskRecord } from '@/services/NewFileMap';
import { FolderSyncService } from '@/services/FolderSyncService';
import { getSettings } from '@/settings';
import log from '@/utils/logger';
import ObjectID from 'bson-objectid';
import { normalizeRepeatFlag } from '@/utils/RecurrenceConverter';
import {
	TASK_STATUS,
	checkboxCharacterFromLineText,
	getTaskStatusFromLineText,
	isCancelledStatus,
	isOpenStatus,
	normalizeTaskStatus
} from '@/taskStatus';

export interface TaskModifications {
	titleModified: boolean;
	tagsModified: boolean;
	statusModified: boolean;
	datesModified: boolean;
	parentIdModified: boolean;
	priorityModified: boolean;
	taskItemsModified: boolean;
	notesModified: boolean;
	projectMoved: boolean;
	repeatFlagModified: boolean;
	remindersModified: boolean;
}

/**
 * A task found in a vault file that is neither in the local cache nor on
 * TickTick. Collected during a sync scan so all such tasks (across all files)
 * can be confirmed for deletion in a single dialog.
 */
export interface PendingTickTickDeletion {
	file: TFile;
	filepath: string;
	lineTask: ITask;
}

export class TaskModificationDetector {
	private app: App;
	private plugin: TickTickSync;
	private folderSyncService?: FolderSyncService;

	constructor(app: App, plugin: TickTickSync, folderSyncService?: FolderSyncService) {
		this.app = app;
		this.plugin = plugin;
		this.folderSyncService = folderSyncService;
	}

	/**
	 * Check for new task content in the current editor line
	 */
	async checkLineForNewTask(editor: Editor, view: MarkdownView | MarkdownFileInfo): Promise<boolean> {
		const fileContent: string | undefined = (view as MarkdownView)?.data;
		const cursor = editor.getCursor();
		const line = cursor.line;
		const linetxt = editor.getLine(line);
		const beforeLength: number | undefined = fileContent?.length;

		const fileMap = new NewFileMap(this.app, this.plugin, (view as MarkdownView).file!);
		await fileMap.init(fileContent);
		await this.addNewTask(linetxt, line, editor, cursor, fileMap);

		const afterLength: number | undefined = fileContent?.length;
		return (beforeLength != afterLength);
	}

	/**
	 * Add a new task from a markdown line
	 */
	async addNewTask(
		lineTxt: string,
		line: number,
		editor: Editor | null,
		cursor: EditorPosition | null,
		fileMap: NewFileMap
	): Promise<void> {
		if (!lineTxt || lineTxt.length == 0) {
			return;
		}

		// Check if it's a new task (has #ticktick tag but no ID yet)
		if (!this.plugin.taskParser.hasTickTickId(lineTxt) && this.plugin.taskParser.hasTickTickTag(lineTxt)) {
			try {
				const { getPausedProjectIds } = await import('@/db/projects');
				const paused = await getPausedProjectIds();
				const defaultProjectId = await this.plugin.fileTaskQueries?.getDefaultProjectIdForFilepath(fileMap.getFilePath());
				if (defaultProjectId && paused.has(defaultProjectId)) {
					new Notice('Cannot add tasks to a paused list');
					return;
				}
				// Convert markdown to task object
				const currentTask = await this.plugin.taskParser.convertLineToTask(
					lineTxt,
					line,
					fileMap.getFilePath(),
					fileMap,
					null
				);

				// Create task in TickTick
				const newTask = await this.plugin.tickTickRestAPI?.createTask(currentTask) as ITask | null;
				if (!newTask) {
					// createTask already surfaced the API error in a Notice.
					return;
				}

				// Handle parent-child relationship
				if (currentTask.parentId) {
					const parentTask2 = await this.plugin.taskRepository.loadTaskById(currentTask.parentId);
					if (parentTask2) {
						this.plugin.taskParser.addChildToParent(parentTask2, currentTask.parentId);
						const updatedParent = await this.plugin.tickTickRestAPI?.updateTask(parentTask2) as ITask;
						await this.plugin.taskRepository.upsertTask(updatedParent, undefined, Date.now());
					}
				}

				new Notice(`New task created: ${newTask.title} (ID: ${newTask.id})`);

				// A line can be created directly in any of the three states.
				// The create payload already carries the status, but the explicit
				// status call makes the transition consistent with edits to an
				// existing task (and with older TickTick versions).
				const createdStatus = normalizeTaskStatus(currentTask.status);
				if (createdStatus !== TASK_STATUS.OPEN) {
					if (isCancelledStatus(createdStatus)) {
						await this.plugin.tickTickRestAPI?.AbandonTask(newTask.id, newTask.projectId);
					} else {
						await this.plugin.tickTickRestAPI?.CloseTask(newTask.id, newTask.projectId);
					}
					// Do this before the final upsert: otherwise the created task
					// object would overwrite the repository's status change.
					newTask.status = createdStatus;
					newTask.completedTime = currentTask.completedTime || newTask.completedTime;
				}

				// Preserve date holder (Obsidian-specific data)
				newTask.dateHolder = currentTask.dateHolder;

				// Update the markdown line with TickTick ID
				await this.updateTaskLineInFile(newTask, lineTxt, editor, cursor, line, fileMap);

				// Calculate hash for change detection
				const taskRecord = fileMap.getTaskRecord(newTask.id);
				const taskString = taskRecord.task;
				const stringToHash = taskString + this.plugin.taskParser.getNoteString(taskRecord, newTask.id);
				newTask.lineHash = (await this.plugin.taskParser?.getLineHash(stringToHash))!;

				// Save to database
				await this.plugin.taskRepository.upsertTask(newTask, fileMap.getFilePath());
				await this.plugin.saveSettings();

			} catch (error) {
				log.error('Error adding task:', error);
				log.error(`The error occurred in file: ${fileMap.getFilePath()}`);
				new Notice(
					`Failed to add task to TickTick: ${error instanceof Error ? error.message : String(error)}. The task was not modified.`,
					8000
				);
			}
		}
	}

	/**
	 * Check an entire file for new tasks
	 */
	async checkFileForNewTasks(file_path: string): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(file_path);

		if (!file || file instanceof TFolder) {
			return false;
		}

		// Ensure file is registered in metadata before scanning
		await this.plugin.fileTaskQueries?.getDefaultProjectForFile(file_path);

		if (!(file instanceof TFile)) { return false; }
		const fileMap = new NewFileMap(this.app, this.plugin, file);
		await fileMap.init();

		// Add TickTick tags if full vault sync is enabled
		if (getSettings().enableFullVaultSync) {
			await this.plugin.fileOperation?.addTickTickTagToFile(fileMap);
		}

		// Check each line for new tasks
		const lines = fileMap.getFileLines().split('\n');
		for (let line = 0; line < lines.length; line++) {
			const linetxt = lines[line];
			await this.addNewTask(linetxt, line, null, null, fileMap);
		}

		return true;
	}

	/**
	 * Check a line for task modifications
	 */
	async checkLineForModifications(
		filepath: string | undefined,
		lineText: string,
		lineNumber: number | undefined,
		fileMap: NewFileMap,
		pendingDeletions?: PendingTickTickDeletion[]
	): Promise<boolean> {
		// Only process full tasks here.  taskParser.isTaskItem handles item
		// identification; note-level content is skipped entirely.
		if (!this.plugin.taskParser?.hasTickTickId(lineText) ||
			!this.plugin.taskParser?.hasTickTickTag(lineText)) {
			// Not a full task — check if it's a genuine task item.
			if (lineNumber !== undefined) {
				const fileLines = fileMap.getFileLines().split('\n');
				for (let i = lineNumber - 1; i >= 0; i--) {
					const ancestorLine = fileLines[i];
					if (this.plugin.taskParser.isMarkdownTask(ancestorLine) && this.plugin.taskParser.hasTickTickId(ancestorLine)) {
						const ancestorTabs = this.plugin.taskParser.getNumTabs(ancestorLine);
						if (this.plugin.taskParser.isTaskItem(lineText, ancestorTabs)) {
							return await this.checkTaskItemModification(lineText, fileMap, lineNumber);
						}
						break;
					}
				}
			}
			return false;
		}

		const taskId = this.plugin.taskParser.getTickTickId(lineText) ?? '';
		const taskRecord = fileMap.getTaskRecord(taskId);

		if (!taskRecord || !taskRecord.task) {
			log.error('Task not found in file map', taskId, filepath);
			return false;
		}

		// Get saved task from database
		const localTaskRecord = await this.plugin.taskRepository.loadLocalTaskById(taskId);
		const savedTask = localTaskRecord?.task;
		if (!savedTask) {
			// Task not in local DB — check TickTick API before deleting.
			// Handles the race where a file syncs to this device via external
			// sync before the pull phase fetched the task from TickTick.
			const remoteTask = await this.plugin.tickTickRestAPI?.getTaskById(taskId, undefined);
			if (remoteTask) {
				log.warn(`Task ${taskId} not in local DB but exists on TickTick. Importing.`);
				await this.plugin.taskRepository.upsertTask(remoteTask, filepath, Date.now());
				return false;
			}

			if (pendingDeletions) {
				log.error(`Task ${taskId} not found on TickTick. Queueing for deletion from file ${filepath}`);
				const file = this.app.vault.getAbstractFileByPath(filepath!);
				if (!(file instanceof TFile)) { return false; }
				const lineTask = (await this.plugin.taskParser?.convertLineToTask(lineText, lineNumber!, filepath!, fileMap, taskRecord));
				if (lineTask) {
					pendingDeletions.push({ file, filepath: filepath!, lineTask });
				}
				return false;
			}

			log.error(`Task ${taskId} not found on TickTick. Deleting from file ${filepath}`);
			new Notice(`Task not found. It will be removed from the file.`);
			const file = this.app.vault.getAbstractFileByPath(filepath!);
			if (!(file instanceof TFile)) { return false; }
			const lineTask = (await this.plugin.taskParser?.convertLineToTask(lineText, lineNumber!, filepath!, fileMap, taskRecord));
			await this.plugin.fileOperation?.deleteTaskFromSpecificFile(file, lineTask, true);
			return false;
		}

		// A locally deleted task must never be re-imported or pushed back to
		// TickTick just because its markdown line is still around. Once the DB
		// has disassociated the task from all files (the "clean DB" action),
		// also remove the stale line silently.
		if (localTaskRecord?.deleted) {
			log.debug(`Skipping line for locally deleted task ${taskId} in ${filepath}`);
			if (!localTaskRecord.file) {
				const file = this.app.vault.getAbstractFileByPath(filepath!);
				if (file instanceof TFile) {
					const lineTask = await this.plugin.taskParser?.convertLineToTask(lineText, lineNumber!, filepath!, fileMap, taskRecord);
					if (lineTask) {
						await this.plugin.fileOperation?.deleteTaskFromSpecificFile(file, lineTask, false);
					}
				}
			}
			return false;
		}

		// A paused list is not synchronized in either direction. Ignore edits to
		// its tasks; the previous hash is kept so nothing is pushed.
		const { getPausedProjectIds } = await import('@/db/projects');
		const pausedProjectIds = await getPausedProjectIds();
		if (savedTask.projectId && pausedProjectIds.has(savedTask.projectId)) {
			log.debug(`Ignoring modification of task ${taskId} in paused list ${savedTask.projectId}`);
			return false;
		}

		// Calculate hash for change detection
		let taskNotes = '';
		if (taskRecord.taskLines && taskRecord.taskLines.length > 1) {
			taskNotes = this.plugin.taskParser.getNoteString(taskRecord, taskId);
		}
		const newHash = await this.plugin.taskParser?.getLineHash(lineText + taskNotes);

		// Check if hash matches (no changes)
		if (savedTask.lineHash && newHash === savedTask.lineHash) {
			// Check for moves
			const moveCheck = await this.checkForTaskMove(taskId, filepath!);
			const parentChanged = (taskRecord.parentId || '') !== (savedTask.parentId || '');

			if (!moveCheck.moved && !parentChanged) {
				// A cancelled task pulled from TickTick can still have the old
				// `[ ] … ✅` line when the vault update was suppressed by a
				// stale timestamp. Repair it instead of treating the unchanged
				// line as a user request to reopen the task.
				if (isCancelledStatus(savedTask.status) && getTaskStatusFromLineText(lineText) !== TASK_STATUS.WONT_DO) {
					await this.plugin.fileOperation?.abandonTaskInTheFile(taskId);
					return true;
				}

				// Task hasn't changed, ensure sync timestamps are current
				const localTask = await this.plugin.taskRepository.loadLocalTaskById(taskId);
				if (localTask && (!localTask.lastVaultSync || localTask.lastVaultSync < localTask.updatedAt || !localTask.file)) {
					await this.plugin.taskRepository.upsertTask(localTask.task, filepath, Date.now());
				}
				return false;
			}
		}

		// Convert line to task object
		const lineTask = (await this.plugin.taskParser?.convertLineToTask(lineText, lineNumber!, filepath!, fileMap, taskRecord));

		// If TickTick already has a genuine "ticktick" tag on this task, keep
		// it so comparisons/updates don't silently strip it (see
		// TaskParser.preserveTickTickTag).
		this.plugin.taskParser?.preserveTickTickTag(lineTask, savedTask);

		// Ensure task has required fields
		if (!savedTask.dateHolder) {
			this.plugin.dateMan?.addDateHolderToTask(savedTask, undefined);
			await this.plugin.taskRepository.upsertTask(savedTask, undefined, Date.now());
		}
		if (!savedTask.lineHash) {
			savedTask.lineHash = newHash!;
		}

		// Detect what changed
		const modifications = this.detectModifications(lineTask, savedTask, taskRecord);

		return await this.applyModifications(lineTask, savedTask, modifications, filepath!, taskId, newHash ?? '');
	}

	/**
	 * Check entire file for modifications
	 */
	async checkFileForModifications(filepath: string | null, pendingDeletions?: PendingTickTickDeletion[]): Promise<void> {
		if (!filepath) {
			return;
		}

		const file = this.app.vault.getAbstractFileByPath(filepath);
		if (!(file instanceof TFile)) {
			return;
		}

		const fileMap = new NewFileMap(this.app, this.plugin, file);
		await fileMap.init();

		const lines: string[] = fileMap.getFileLines().split('\n');

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (this.plugin.taskParser?.isMarkdownTask(line)) {
				try {
					await this.checkLineForModifications(filepath, line, i, fileMap, pendingDeletions);
				} catch (error) {
					log.error('Error checking task modification:', error);
				}
			}
		}
	}

	/**
	 * Check if a task's project changed to a different project group
	 * If so, trigger file movement to the new project group's folder
	 * @param task - The updated task from TickTick
	 * @param localTask - The local task record from database
	 */
	async checkForProjectGroupChange(task: ITask, localTask: LocalTask): Promise<void> {
		// Only check if folder organization is enabled
		if (!getSettings().keepProjectFolders) {
			return;
		}

		// Don't move unassociated files
		if (!this.folderSyncService) {
			return;
		}

		const shouldManage = await this.folderSyncService.shouldManageFile(localTask.file ?? undefined);
		if (!shouldManage) {
			log.debug(`File ${localTask.file} is user-managed, skipping project group change check`);
			return;
		}

		try {
			// Check if projects are in different groups
			const groupsAreDifferent = await this.folderSyncService.projectsInDifferentGroups(
				localTask.task.projectId,
				task.projectId
			);

			if (groupsAreDifferent) {
				log.info(`Task ${task.id} moved to different project group`);
				await this.handleProjectGroupMove(task, localTask);
			}
		} catch (error) {
			log.error(`Error checking for project group change for task ${task.id}:`, error);
		}
	}

	/**
	 * Detect all modifications between line task and saved task
	 */
	private detectModifications(lineTask: ITask, savedTask: ITask, taskRecord: ITaskRecord): TaskModifications {
		return {
			titleModified: this.plugin.taskParser?.isTitleChanged(lineTask, savedTask) || false,
			tagsModified: this.plugin.taskParser?.isTagsChanged(lineTask, savedTask) || false,
			statusModified: this.plugin.taskParser?.isStatusChanged(lineTask as unknown as Record<string, unknown>, savedTask as unknown as Record<string, unknown>) || false,
			datesModified: this.plugin.dateMan?.areDatesChanged(lineTask, savedTask) || false,
			parentIdModified: this.plugin.taskParser?.isParentIdChanged(lineTask, savedTask) || false,
			priorityModified: lineTask.priority !== savedTask.priority,
			taskItemsModified: this.plugin.taskParser.areItemsChanged(lineTask.items, savedTask.items),
			notesModified: this.detectNotesModification(lineTask, savedTask),
			projectMoved: false, // Will be set separately
			repeatFlagModified: normalizeRepeatFlag(lineTask.repeatFlag) !== normalizeRepeatFlag(savedTask.repeatFlag),
			remindersModified: this.plugin.taskParser?.areRemindersChanged(lineTask, savedTask) || false
		};
	}

	/**
	 * Detect if notes/description changed
	 */
	private detectNotesModification(lineTask: ITask, savedTask: ITask): boolean {
		if (!getSettings().syncNotes) {
			return false;
		}

		if (lineTask.content) {
			return this.plugin.taskParser.areNotesChanged(lineTask.content, savedTask.content);
		} else if (lineTask.desc) {
			return this.plugin.taskParser.areNotesChanged(lineTask.desc, savedTask.desc);
		}

		return false;
	}

	/**
	 * Apply detected modifications
	 */
	private async applyModifications(
		lineTask: ITask,
		savedTask: ITask,
		modifications: TaskModifications,
		filepath: string,
		taskId: string,
		newHash: string
	): Promise<boolean> {
		let modified = false;

		// Preserve timezone
		lineTask.timeZone = savedTask.timeZone;

		// Check for project move
		const moveCheck = await this.checkForTaskMove(taskId, filepath);
		if (moveCheck.moved) {
			const { getPausedProjectIds } = await import('@/db/projects');
			const paused = await getPausedProjectIds();
			if (paused.has(savedTask.projectId) || paused.has(lineTask.projectId)) {
				// Only warn for an actual attempt to move the task. An automatic
				// restore out of a deleted/paused list is re-detected on every
				// scan and must stay silent.
				if (!moveCheck.restored) {
					new Notice('Cannot move tasks in or out of a paused list');
				}
			} else if (!moveCheck.restored) {
				await this.handleProjectMove(lineTask, savedTask, moveCheck.oldFilePath, filepath);
				modifications.projectMoved = true;
				modified = true;
			}
			// `restored` with the same file path means only the task's project
			// changed (e.g. it was restored out of a deleted list). Its file is
			// placed by the vault sync; there is no move to perform or announce.

			// Immediately persist the new file mapping to DB so subsequent API
			// failures don't leave the local record stale, preventing a sync loop.
			lineTask.lineHash = newHash;
			await this.plugin.taskRepository.upsertTask(lineTask, filepath, Date.now());
		}

		// Handle project change from tag modification
		if (modifications.tagsModified && !modifications.projectMoved) {
			if (lineTask.projectId && savedTask.projectId && lineTask.projectId !== savedTask.projectId) {
				const { getPausedProjectIds } = await import('@/db/projects');
				const paused = await getPausedProjectIds();
				if (paused.has(savedTask.projectId) || paused.has(lineTask.projectId)) {
					new Notice('Cannot move tasks in or out of a paused list');
				} else {
					await this.plugin.tickTickRestAPI?.moveTaskProject(lineTask, savedTask.projectId, lineTask.projectId);
					modified = true;
				}
			}
		}

		// Handle parent change
		if (modifications.parentIdModified) {
			const { getPausedProjectIds } = await import('@/db/projects');
			const paused = await getPausedProjectIds();
			if (paused.has(savedTask.projectId) || paused.has(lineTask.projectId)) {
				new Notice('Cannot modify tasks in a paused list');
			} else {
				const parentChanged = await this.handleParentChange(lineTask, savedTask, taskId);
				if (parentChanged) {
					modified = true;
				}
			}
		}

		// Handle status change (complete/incomplete)
		if (modifications.statusModified) {
			await this.handleStatusChange(lineTask);
			modified = true;
		}

		// Update task if any content changed
		if (this.hasContentChanges(modifications)) {
			savedTask.modifiedTime = this.plugin.dateMan?.formatDateToISO(new Date());
			const saveDateHolder = lineTask.dateHolder;
			// Preserve reminder fields from saved task when the line task lacks
			// them (and the user didn't explicitly clear/change them with `⏰ off`
			// or a new `⏰` value).
			if (!modifications.remindersModified) {
				this.plugin.taskParser?.preserveReminders(lineTask, savedTask);
			}
			if (!lineTask.repeatFlag && savedTask.repeatFlag) {
				lineTask.repeatFlag = savedTask.repeatFlag;
			}
			const updatedTask = await this.plugin.tickTickRestAPI?.updateTask(lineTask) as ITask;
			updatedTask.dateHolder = saveDateHolder;
			updatedTask.lineHash = newHash;

			const targetPath: string | undefined = modifications.projectMoved ? filepath : undefined;
			await this.plugin.taskRepository.upsertTask(updatedTask, targetPath, Date.now());
			modified = true;

			this.notifyUserOfChanges(taskId, modifications);
		}

		// Update hash even if no API call was made
		if (!modified && newHash !== savedTask.lineHash) {
			lineTask.lineHash = newHash;
			await this.plugin.taskRepository.upsertTask(lineTask, undefined, Date.now());
		}

		return modified;
	}

	/**
	 * Check if there are any content changes (excluding status)
	 */
	private hasContentChanges(modifications: TaskModifications): boolean {
		return modifications.titleModified ||
			modifications.tagsModified ||
			modifications.datesModified ||
			modifications.parentIdModified ||
			modifications.priorityModified ||
			modifications.taskItemsModified ||
			modifications.notesModified ||
			modifications.projectMoved ||
			modifications.repeatFlagModified ||
			modifications.remindersModified;
	}

	/**
	 * Check if task moved to a different file/project
	 */
	private async checkForTaskMove(taskId: string, currentPath: string): Promise<{
		moved: boolean;
		oldFilePath: string;
		restored: boolean;
	}> {
		const oldFilePath = await this.plugin.fileTaskQueries.getFilepathForTask(taskId);
		let moved = !!(oldFilePath && oldFilePath !== currentPath);
		// `restored` marks a task that was automatically restored out of a
		// deleted/paused list. It is a consequence of the list lifecycle, not a
		// user-requested move, so it must not trigger move warnings.
		let restored = false;
		if (!moved && oldFilePath) {
			try {
				const { getFile } = await import('@/db/files');
				const { db } = await import('@/db/dexie');
				const fileRecord = await getFile(oldFilePath);
				const oldProjectId = fileRecord?.defaultProjectId;
				if (oldProjectId) {
					const lt = await db.tasks.where('taskId').equals(taskId).first();
					// The task's project no longer matches the project that owns the
					// file it still lives in: it was restored into another list.
					if (lt?.task?.projectId && lt.task.projectId !== oldProjectId) {
						moved = true;
						restored = true;
					}
				}
			} catch {
				// ignore
			}
		}
		return { moved, oldFilePath: oldFilePath || '', restored };
	}

	/**
	 * Handle task moving between projects/files
	 * Also checks if project groups differ and moves file if necessary
	 */
	private async handleProjectMove(newTask: ITask, oldTask: ITask, oldPath: string, newPath: string): Promise<void> {
		// Nothing actually moved: same file and same project. Never announce a
		// no-op move (e.g. "moved from X.md to X.md").
		if (oldPath === newPath && oldTask.projectId === newTask.projectId) {
			return;
		}
		const { getPausedProjectIds } = await import('@/db/projects');
		const paused = await getPausedProjectIds();
		if (paused.has(oldTask.projectId) || paused.has(newTask.projectId)) {
			new Notice('Cannot move tasks in or out of a paused list');
			return;
		}
		await this.plugin.tickTickRestAPI?.moveTaskProject(newTask, oldTask.projectId, newTask.projectId);

		const message = `Task ${newTask.id} moved from ${oldPath} to ${newPath}`;
		new Notice(message, 5000);
		log.debug(message);
	}

	/**
	 * Handle moving a task's file when its project group changes
	 * @param task - The updated task with new projectId
	 * @param localTask - The local task record with current file path
	 */
	private async handleProjectGroupMove(task: ITask, localTask: LocalTask): Promise<void> {
		if (!this.folderSyncService) {
			return;
		}

		try {
			const oldPath = localTask.file;
			if (!oldPath) { return; }

			// Get the new folder path based on task's new project
			const newFolderPath = await this.folderSyncService.getFolderPathForTask(task);

			// Extract filename from old path
			const filename = oldPath.split('/').pop() || 'Unknown.md';

			// Move the file
			const newPath = await this.folderSyncService.moveFileToProjectFolder(
				oldPath,
				newFolderPath,
				filename
			);

			if (newPath) {
				const message = `Task ${task.id} file moved from ${oldPath} to ${newPath} due to project group change`;
				new Notice(message, 5000);
				log.info(message);
			}
		} catch (error) {
			log.error(`Error handling project group move for task ${task.id}:`, error);
			new Notice(`Error moving task file: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Handle task parent change (subtask hierarchy)
	 * @returns true when the parent relationship actually changed and was applied
	 */
	private async handleParentChange(lineTask: ITask, savedTask: ITask, taskId: string): Promise<boolean> {
		const oldParentId = savedTask.parentId?.trim() ?? '';
		const newParentId = lineTask.parentId?.trim() ?? '';

		// Nothing to do when the parent id is unchanged. Keeping this guard here
		// prevents a no-op move and a misleading "none" -> "none" notice.
		if (oldParentId === newParentId) {
			log.debug(`Task ${taskId} parent unchanged (${newParentId || 'none'}); skipping parent move`);
			return false;
		}

		await this.plugin.tickTickRestAPI?.moveTaskParent(taskId, savedTask.parentId, lineTask.parentId, lineTask.projectId);

		const oldParent = oldParentId ? await this.plugin.taskRepository.loadTaskById(oldParentId) : undefined;
		const newParent = newParentId ? await this.plugin.taskRepository.loadTaskById(newParentId) : undefined;

		const oldLabel = this.formatParentLabel(oldParentId, oldParent);
		const newLabel = this.formatParentLabel(newParentId, newParent);

		const message = `Task ${taskId} parent changed from "${oldLabel}" to "${newLabel}"`;
		new Notice(message, 5000);
		log.debug(message);
		return true;
	}

	/**
	 * Build a readable label for a parent task, falling back to the id when the
	 * parent is not in the local cache (or has no title). This keeps real parent
	 * changes distinguishable instead of rendering as "none" -> "none".
	 */
	private formatParentLabel(parentId: string, parent: ITask | undefined): string {
		if (!parentId) {
			return 'none';
		}

		const title = parent?.title?.trim();
		return title ? `${title} (${parentId})` : parentId;
	}

	/**
	 * Handle task status change (complete / won't do / incomplete)
	 */
	private async handleStatusChange(lineTask: ITask): Promise<void> {
		const status = normalizeTaskStatus(lineTask.status);
		switch (status) {
			case TASK_STATUS.WONT_DO:
				await this.plugin.tickTickRestAPI?.AbandonTask(lineTask.id, lineTask.projectId);
				await this.plugin.taskRepository.abandonTask(lineTask.id);
				break;
			case TASK_STATUS.COMPLETED:
				await this.plugin.tickTickRestAPI?.CloseTask(lineTask.id, lineTask.projectId);
				await this.plugin.taskRepository.closeTask(lineTask.id);
				break;
			default:
				await this.plugin.tickTickRestAPI?.OpenTask(lineTask.id, lineTask.projectId);
				await this.plugin.taskRepository.reopenTask(lineTask.id);
				break;
		}
		new Notice(`Task ${lineTask.id} status updated`);
	}

	/**
	 * Notify user of what changed
	 */
	private notifyUserOfChanges(taskId: string, modifications: TaskModifications): void {
		const changes: string[] = [];
		if (modifications.titleModified) changes.push('content');
		if (modifications.statusModified) changes.push('status');
		if (modifications.datesModified) changes.push('dates');
		if (modifications.tagsModified) changes.push('tags');
		if (modifications.projectMoved) changes.push('project');
		if (modifications.priorityModified) changes.push('priority');
		if (modifications.parentIdModified) changes.push('parent');
		if (modifications.taskItemsModified) changes.push('items');
		if (modifications.notesModified) changes.push('notes');

		const message = `Task ${taskId} updated: ${changes.join(', ')}`;
		new Notice(message);
		if (getSettings().debugMode) {
			log.debug(message);
		}
	}

	/**
	 * Check for task item (sub-task) modifications
	 */
	private async checkTaskItemModification(lineText: string, fileMap: NewFileMap, lineNumber: number | undefined): Promise<boolean> {
		if (!this.plugin.taskParser?.isMarkdownTask(lineText)) {
			return false;
		}

		const lineItemId = this.plugin.taskParser.getLineItemId(lineText);
		let currentObject: ITaskItemRecord | undefined;

		if (lineItemId) {
			currentObject = fileMap.getTaskItemRecord(lineItemId);
		} else if (lineNumber !== undefined) {
			currentObject = fileMap.getTaskItemRecordByLine(lineNumber);
		}

		if (!currentObject) {
			log.warn('Item not found in file map:', lineText);
			return false;
		}

		if (!currentObject.parentId || currentObject.parentId === '' || currentObject.parentId.length < 1) {
			return false;
		}

		const parentID = currentObject.parentId;
		const itemId = currentObject.ID;
		let modified = false;

		const newItem = this.plugin.taskParser?.taskFromLine(lineText);
		const parentTask = await this.plugin.taskRepository.loadTaskById(parentID);

		if (parentTask?.projectId) {
			const { getPausedProjectIds } = await import('@/db/projects');
			const paused = await getPausedProjectIds();
			if (paused.has(parentTask.projectId)) {
				log.debug(`Ignoring sub-task change in paused list ${parentTask.projectId}`);
				return false;
			}
		}

		if (parentTask && parentTask.items) {
			if (itemId) {
				// Existing item - check for modifications
				const oldItem = parentTask.items.find((item) => item.id == itemId);
				if (oldItem) {
					if (oldItem.title.trim() != newItem!.description.trim() ||
						oldItem.status != newItem!.status) {
						oldItem.title = newItem!.description.trim();
						oldItem.status = newItem!.status;
						modified = true;
					}
				} else {
					// Item ID not found - force add it
					log.warn('Item', newItem, 'not found in parent items. Forcibly adding...');
					parentTask.items.push({
						id: itemId,
						title: newItem!.description,
						status: newItem!.status
					});
					modified = true;
				}
			} else {
				// New item - generate ID and add
				const Oid = ObjectID();
				const OidHexString = Oid.toHexString();
				parentTask.items.push({
					id: OidHexString,
					title: newItem!.description,
					status: newItem!.status
				});

				// CRITICAL: Get the file from fileMap, not from active workspace
				const filepath = fileMap.getFilePath();
				const file = this.app.vault.getAbstractFileByPath(filepath);
			if (!(file instanceof TFile)) { return false; }

				if (file && lineNumber !== undefined) {
					try {
						await this.app.vault.process(file, (data) => {
							const lines = data.split('\n');
							if (lineNumber >= 0 && lineNumber < lines.length) {
								lines[lineNumber] = `${lines[lineNumber]} %%${OidHexString}%%`;
							}
							return lines.join('\n');
						});
					} catch (error) {
						log.error(`Error updating item in file ${filepath}:`, error);
					}
				}
				modified = true;
			}
		} else {
			return false;
		}

		// Update parent task if modified
		if (modified) {
			try {
				const updatedTask = await this.plugin.tickTickRestAPI?.updateTask(parentTask);
				if (updatedTask) {
					await this.plugin.taskRepository.upsertTask(updatedTask, undefined, Date.now());
				}
			} catch (error) {
				log.error('Error updating parent task:', error);
			}
		}

		return modified;
	}

	/**
	 * Update task line in file with TickTick ID
	 */
	private async updateTaskLineInFile(
		newTask: ITask,
		lineTxt: string,
		editor: Editor | null,
		cursor: EditorPosition | null,
		line: number | null,
		fileMap: NewFileMap
	): Promise<void> {
		const newTaskCopy = { ...newTask };
		newTaskCopy.items = [];
		const lineCheckboxCharacter = checkboxCharacterFromLineText(lineTxt);
		if (lineCheckboxCharacter && isOpenStatus(newTaskCopy.status)) {
			newTaskCopy.checkboxCharacter = lineCheckboxCharacter;
		}

		const numTabs = this.plugin.taskParser.getNumTabs(lineTxt);
		const decoratedText = await this.plugin.taskParser?.convertTaskToLine(newTaskCopy, numTabs, lineTxt);


		try {
			const taskLine = line ?? cursor?.line ?? 0;
			const taskRec = await fileMap.getTaskRecordByLine(taskLine);
			const noteLineCount = taskRec.taskLines ? taskRec.taskLines.length : 0;

			if (editor && cursor) {
				const from = { line: cursor.line, ch: 0 };
				const endLine = cursor.line + noteLineCount;
				const to = noteLineCount > 0
					? { line: endLine, ch: editor.getLine(endLine).length }
					: { line: cursor.line, ch: lineTxt.length };
				editor.replaceRange(decoratedText, from, to);
			} else if (line !== null) {
				fileMap.replaceLines(line, 1 + noteLineCount, decoratedText);
				const file = this.app.vault.getAbstractFileByPath(fileMap.getFilePath());
				if (file instanceof TFile) {
					await this.app.vault.process(file, (data) => {
						const freshMap = new NewFileMap(this.app, this.plugin, file);
						freshMap.initFromContent(data);
						freshMap.replaceLines(line, 1 + noteLineCount, decoratedText);
						return freshMap.getFileLines();
					});
				}
			}
		} catch (error) {
			log.error('Error updating task line in file:', error);
		}
	}
}
