/**
 * VaultSyncCoordinator - Coordinates syncing between database and vault files
 * Extracts vault sync logic from SyncModule
 */

import { App, Notice, TFile, TFolder } from 'obsidian';
import type TickTickSync from '@/main';
import type { ITask } from '@/api/types/Task';
import type { LocalTask } from '@/db/schema';
import { db } from "@/db/dexie";
import { getSettings } from '@/settings';
import { TaskDeletionModal } from '@/modals/TaskDeletionModal';
import { FolderSyncService } from '@/services/FolderSyncService';
import log from '@/utils/logger';
import { taskIdMarkerSource } from '@/taskFormat';

export class VaultSyncCoordinator {
	private app: App;
	private plugin: TickTickSync;
	private folderSyncService?: FolderSyncService;

	constructor(app: App, plugin: TickTickSync, folderSyncService?: FolderSyncService) {
		this.app = app;
		this.plugin = plugin;
		this.folderSyncService = folderSyncService;
	}

	/**
	 * Sync the vault with the database state
	 * Groups tasks by file and performs additions, updates, and deletions
	 */
	async syncVaultWithDatabase(): Promise<void> {
		const tasks = await db.tasks.toArray();
		let syncTag = getSettings().SyncTag?.toLowerCase();
		if (syncTag && syncTag.includes('/')) {
			syncTag = syncTag.replace(/\//g, '-');
		}
		const syncProject = getSettings().SyncProject;
		const andOr = getSettings().tagAndOr;

		const { getPausedProjectIds } = await import('@/db/projects');
		const pausedProjects = await getPausedProjectIds();

		// A task whose list is no longer known (e.g. the list was trashed in
		// TickTick) must never be re-homed into the default project. Keep the
		// set of ids we can legitimately place tasks in.
		const localProjects = (await db.projects?.toArray?.()) ?? [];
		const knownProjectIds = new Set(localProjects.map(lp => lp.id));
		const inboxId = getSettings().inboxID;
		if (inboxId) knownProjectIds.add(inboxId);
		const defaultProjectId = getSettings().defaultProjectId;
		if (defaultProjectId) knownProjectIds.add(defaultProjectId);
		// Projects that still own a registered file are legitimate too; this
		// also protects older databases whose project cache is incomplete.
		const fileRecords = (await db.files?.toArray?.()) ?? [];
		for (const record of fileRecords) {
			if (record.defaultProjectId) knownProjectIds.add(record.defaultProjectId);
		}
		// A list can have a stray plugin-managed duplicate next to the file the
		// user placed in a deeper folder. Remember the user's file so tasks in
		// the duplicate are moved to it instead of staying split.
		const userManagedFileByProject = new Map<string, string>();
		for (const record of fileRecords) {
			if (record.defaultProjectId && record.managedByPlugin === false) {
				userManagedFileByProject.set(record.defaultProjectId, record.path);
			}
		}
		// Only detect orphans once we have something to compare against. An
		// empty cache must not make every task look orphaned.
		const canDetectOrphans = knownProjectIds.size > 0;
		const orphanedTasksByFile: Map<string, ITask[]> = new Map();

		// Group tasks by file
		const fileGroups: Map<string, { toAdd: ITask[], toUpdate: ITask[], toDelete: ITask[] }> = new Map();
		const dbUpdates: { localId: string, changes: Partial<LocalTask> }[] = [];
		const projectIdToFilepathCache: Map<string, string> = new Map();
		const movedTaskIds: Set<string> = new Set();
		// Old line text for tasks being moved to another file. The destination
		// has no line yet, so the old one is the only place fields TickTick
		// doesn't model (Tasks' `🆔`, `⛔`, `🏁`, custom Dataview fields) live.
		const sourceLinesByTaskId: Map<string, string> = new Map();
		const sourceFileLinesCache: Map<string, string[]> = new Map();

		// Categorize tasks by their target file and action needed
		for (const lt of tasks) {
			if (pausedProjects.has(lt.task.projectId)) {
				continue;
			}
			const task = lt.task;

			if (canDetectOrphans && task.projectId && !knownProjectIds.has(task.projectId)) {
				// The owning list does not exist anymore. Mark the task as
				// deleted and remember any vault line that still contains it.
				log.debug(`Task ${task.id} belongs to unknown list ${task.projectId}; marking deleted`);
				if (lt.file) {
					const list = orphanedTasksByFile.get(lt.file) ?? [];
					list.push(task);
					orphanedTasksByFile.set(lt.file, list);
				}
				dbUpdates.push({
					localId: lt.localId,
					changes: { deleted: true, file: '', updatedAt: Date.now() },
				});
				continue;
			}

			const matchesFilter = this.matchesFilter(task, syncTag, syncProject, andOr);

			let targetFile: string | undefined;

			if (matchesFilter && !lt.deleted) {
				// If the task already lives in a vault file, keep it there.
				// This preserves user-intended placement (e.g. via project-override tags)
				// even when the task's ticktick projectId maps to a different file.
				if (lt.file) {
					const existingFile = this.app.vault.getAbstractFileByPath(lt.file);
					if (existingFile instanceof TFile) {
						// A task whose old list was deleted/paused but which was
						// restored in TickTick (typically into Inbox or another
						// list) must be treated as moved, not left in the stale
						// file. Detect this by looking at the file's project.
						const { getFile } = await import('@/db/files');
						const fileRecord = await getFile(lt.file);
						const oldProjectId = fileRecord?.defaultProjectId;
						const oldProjectGone = !!oldProjectId && pausedProjects.has(oldProjectId);
						const userManagedTarget = userManagedFileByProject.get(task.projectId);
						// The current file is a stray plugin-managed duplicate of
						// the same list. Treat the user's file as the target so the
						// task moves there instead of staying in the duplicate.
						const isStrayDuplicate = fileRecord?.defaultProjectId === task.projectId
							&& fileRecord?.managedByPlugin !== false
							&& !!userManagedTarget
							&& userManagedTarget !== lt.file;
						if (!oldProjectGone) {
							targetFile = isStrayDuplicate ? userManagedTarget : lt.file;
						}
					}
				}
				if (!targetFile) {
					targetFile = await this.determineTargetFile(task, projectIdToFilepathCache);
				}
			} else {
				targetFile = lt.file;
			}

			if (!targetFile) continue;

			// Normalize targetFile to existing mapping if it only differs by case
			if (lt.file && lt.file.toLowerCase() === targetFile.toLowerCase()) {
				targetFile = lt.file;
			}

			if (!fileGroups.has(targetFile)) {
				fileGroups.set(targetFile, { toAdd: [], toUpdate: [], toDelete: [] });
			}
			const group = fileGroups.get(targetFile)!;

			if (lt.deleted) {
				if (lt.file) {
					group.toDelete.push(task);
				}
			} else if (matchesFilter) {
				const actionNeeded = this.determineActionNeeded(lt, targetFile);
				if (actionNeeded.action === 'add') {
					group.toAdd.push(task);
					dbUpdates.push({ localId: lt.localId, changes: { file: targetFile, lastVaultSync: Date.now() } });
				} else if (actionNeeded.action === 'move') {
					// Task moved to a different file (project change)
					const oldFile = lt.file;
					const taskId = (task.id || (task as { taskId?: string }).taskId) ?? '';
					movedTaskIds.add(taskId);
					const oldLine = await this.readTaskLineFromFile(oldFile, taskId, sourceFileLinesCache);
					if (oldLine) {
						sourceLinesByTaskId.set(taskId, oldLine);
					}
					if (!fileGroups.has(oldFile)) {
						fileGroups.set(oldFile, { toAdd: [], toUpdate: [], toDelete: [] });
					}
					fileGroups.get(oldFile)!.toDelete.push(task);
					group.toAdd.push(task);
					dbUpdates.push({ localId: lt.localId, changes: { file: targetFile, lastVaultSync: Date.now() } });
				} else if (actionNeeded.action === 'update') {
					group.toUpdate.push(task);
					dbUpdates.push({ localId: lt.localId, changes: { lastVaultSync: Date.now() } });
				}
			} else if (lt.file) {
				// Task doesn't match current filter but already exists in vault.
				// Leave it alone -- do not delete user's existing tasks.
				continue;
			}
		}

		// Handle deletions with user confirmation
		const proceedWithDeletions = await this.confirmDeletions(fileGroups, movedTaskIds);

		// Process each file group
		await this.processFileGroups(fileGroups, proceedWithDeletions, tasks, dbUpdates, sourceLinesByTaskId);

		// Tasks belonging to deleted lists may still have lines left behind in
		// other files (for example when a previous cleanup failed). Remove those
		// lines without asking again: the user already chose to delete the list.
		await this.removeOrphanedTaskLines(orphanedTasksByFile);

		// Bulk update DB at the end
		if (dbUpdates.length > 0) {
			await db.transaction("rw", db.tasks, async () => {
				for (const update of dbUpdates) {
					await db.tasks.update(update.localId, update.changes);
				}
			});
			log.debug(`VaultSync: Updated ${dbUpdates.length} task records in DB`);
		}

		// Ensure all projects with DB file mappings have their vault files
		await this.ensureProjectFilesExist();
	}

	/**
	 * Remove vault lines of tasks that belong to lists which no longer exist.
	 * These tasks have already been marked deleted in the DB.
	 */
	private async removeOrphanedTaskLines(tasksByFile: Map<string, ITask[]>): Promise<void> {
		for (const [filePath, tasks] of tasksByFile) {
			if (tasks.length === 0) continue;
			const file = this.app.vault.getAbstractFileByPath(filePath);
			if (!(file instanceof TFile)) continue;
			try {
				await this.plugin.fileOperation?.deleteTasksFromSpecificFile(file, tasks, false);
				log.debug(`Removed ${tasks.length} task(s) belonging to deleted lists from ${filePath}`);
			} catch (error) {
				log.error(`Failed to remove tasks of deleted lists from ${filePath}:`, error);
			}
		}
	}

	/**
	 * Determine the target file for a task based on its project
	 *
	 * Priority:
	 * 1. If task has default project ID, check if it exists in any unassociated vault files
	 *    (handles multi-device sync where files arrive before DB is updated)
	 * 2. The file the list is already mapped to, when it still exists (honors
	 *    user-chosen folders that the one-level TickTick layout cannot express)
	 * 3. File derived from the project/folder structure (if enabled)
	 * 4. File associated with the default project
	 */
	private async determineTargetFile(
		task: ITask,
		cache: Map<string, string>
	): Promise<string | undefined> {
		const defaultProjectId = getSettings().defaultProjectId;

		// Special handling for tasks with default project ID:
		// Check if this task exists in a vault file that isn't yet in the DB
		// This handles the case where files sync via external mechanism before DB updates
		if (task.projectId === defaultProjectId) {
			const fileWithTask = await this.findTaskInUnassociatedFiles(task.id);
			if (fileWithTask) {
				log.debug(`Found task ${task.id} in unassociated file: ${fileWithTask}`);
				return fileWithTask;
			}
		}

		if (cache.has(task.projectId)) {
			return cache.get(task.projectId)!;
		}

		// Prefer the file the list is already mapped to. A list created in a
		// user-chosen folder can live below several folder levels, which the
		// one-level TickTick folder layout cannot reproduce. Deriving the path
		// from the folder rules would create a stray duplicate instead of
		// using the existing file.
		const mappedFile = await this.plugin.fileMetadataService.getFilepathForProjectId(task.projectId);
		if (mappedFile && this.app.vault.getAbstractFileByPath(mappedFile) instanceof TFile) {
			log.debug(`Using existing file for task ${task.id}'s list: ${mappedFile}`);
			cache.set(task.projectId, mappedFile);
			return mappedFile;
		}

		// Use FolderSyncService if available (handles folder structure)
		let targetFile: string | undefined;
		if (this.folderSyncService && getSettings().keepProjectFolders) {
			const projectRecord = await db.projects.get(task.projectId);
			const projectName = projectRecord?.project?.name;
			if (projectName) {
				targetFile = await this.folderSyncService.getFilePathForTask(task, projectName);
				log.debug(`Determined target file for task ${task.id}: ${targetFile}`);
				// Ensure the folder exists
				const folderPath = await this.folderSyncService.getFolderPathForTask(task);
				if (folderPath) {
					log.debug(`Ensuring folder exists: ${folderPath}`);
					await this.folderSyncService.ensureFolderExists(folderPath);
				}
			}
		}

		// Fallback to legacy behavior
		if (!targetFile) {
			targetFile = await this.plugin.fileMetadataService.getFilepathForProjectId(task.projectId);
			if (!targetFile) {
				targetFile = await this.plugin.fileMetadataService.getFilepathForProjectId(defaultProjectId);
			}
		}

		if (targetFile) {
			cache.set(task.projectId, targetFile);
		}

		return targetFile;
	}

	/**
	 * Search for a task in vault files that don't have a project association
	 * This handles multi-device sync scenarios where files arrive before DB is updated
	 */
	private async findTaskInUnassociatedFiles(taskId: string): Promise<string | undefined> {
		const allFiles = await db.files.toArray();
		const unassociatedFiles = allFiles.filter(f => !f.defaultProjectId);

		for (const fileRecord of unassociatedFiles) {
			const file = this.app.vault.getAbstractFileByPath(fileRecord.path);
			if (file instanceof TFile) {
				try {
					const content = await this.app.vault.cachedRead(file);
					// Check if this file contains the task ID in TickTick metadata format
					const pattern = new RegExp(taskIdMarkerSource(taskId), 'i');
					if (pattern.test(content)) {
						return fileRecord.path;
					}
				} catch (error) {
					log.warn(`Error reading file ${fileRecord.path}:`, error);
				}
			}
		}

		return undefined;
	}

	/**
	 * Determine what action is needed for a task
	 */
	private determineActionNeeded(
		lt: LocalTask,
		targetFile: string
	): { action: 'add' | 'move' | 'update' | 'none' } {
		const isNew = !lt.file;
		const hasChanged = lt.updatedAt > (lt.lastVaultSync || 0);
		const fileMoved = lt.file && lt.file !== targetFile;

		if (isNew) {
			return { action: 'add' };
		} else if (fileMoved) {
			return { action: 'move' };
		} else if (hasChanged) {
			return { action: 'update' };
		}

		return { action: 'none' };
	}

	/**
	 * Check if a task matches the sync filter (tag/project)
	 */
	private matchesFilter(task: ITask, syncTag?: string, syncProject?: string, andOr?: number): boolean {
		if (!syncTag && !syncProject) return true;

		const hasTag = syncTag ? (task.tags?.some(t => t.toLowerCase() === syncTag) ?? false) : false;
		const hasProject = syncProject ? task.projectId === syncProject : false;

		if (syncTag && syncProject) {
			return andOr === 1 ? (hasTag && hasProject) : (hasTag || hasProject);
		}
		return hasTag || hasProject;
	}

	/**
	 * Confirm deletions with the user
	 */
	private async confirmDeletions(
		fileGroups: Map<string, { toAdd: ITask[], toUpdate: ITask[], toDelete: ITask[] }>,
		movedTaskIds: Set<string> = new Set()
	): Promise<boolean> {
		const tasksToConfirmDeletionIds: string[] = [];
		for (const group of fileGroups.values()) {
			for (const task of group.toDelete) {
				const id = (task.id || (task as { taskId?: string }).taskId) ?? '';
				if (!movedTaskIds.has(id)) {
					tasksToConfirmDeletionIds.push(id);
				}
			}
		}

		if (tasksToConfirmDeletionIds.length === 0) {
			return true;
		}

		const items = await this.plugin.fileMetadataService.getDeletionItems(tasksToConfirmDeletionIds);
		const modal = new TaskDeletionModal(
			this.app,
			items,
			'tasks deleted from TickTick',
			() => {}
		);
		const confirmed = await modal.showModal();

		if (!confirmed) {
			new Notice('Tasks will not be deleted from vault.', 5000);
		}

		return confirmed;
	}

	/**
	 * Find the line a task currently occupies in a file. Used to carry fields
	 * TickTick doesn't model across a move to another file.
	 */
	private async readTaskLineFromFile(
		filePath: string | undefined,
		taskId: string,
		cache: Map<string, string[]>
	): Promise<string | undefined> {
		if (!filePath || !taskId) {
			return undefined;
		}
		let lines = cache.get(filePath);
		if (!lines) {
			const file = this.app.vault.getAbstractFileByPath(filePath);
			if (!(file instanceof TFile)) {
				return undefined;
			}
			try {
				lines = (await this.app.vault.cachedRead(file)).split('\n');
			} catch (error) {
				log.warn(`Could not read ${filePath} while moving a task:`, error);
				return undefined;
			}
			cache.set(filePath, lines);
		}
		return lines.find(line => /^\s*[-*+] \[[^\]]*\]/.test(line) && line.includes(taskId));
	}

	/**
	 * Process file groups - handle deletions, updates, and additions
	 */
	private async processFileGroups(
		fileGroups: Map<string, { toAdd: ITask[], toUpdate: ITask[], toDelete: ITask[] }>,
		proceedWithDeletions: boolean,
		allTasks: LocalTask[],
		dbUpdates: { localId: string, changes: Partial<LocalTask> }[],
		sourceLines?: Map<string, string>
	): Promise<void> {
		for (const [filePath, group] of fileGroups) {
			const file = this.app.vault.getAbstractFileByPath(filePath);

			// 1. Handle Deletions
			if (proceedWithDeletions && group.toDelete.length > 0) {
				if (file instanceof TFile) {
					await this.plugin.fileOperation?.deleteTasksFromSpecificFile(file, group.toDelete, false);
				}
				for (const task of group.toDelete) {
					const lt = allTasks.find(t => t.taskId === (task.id || (task as { taskId?: string }).taskId));
					if (lt) {
						// Clear the file field (tombstone pattern)
						dbUpdates.push({ localId: lt.localId, changes: { file: "" } });
					}
				}
			}

			// 2. Handle Updates
			if (group.toUpdate.length > 0) {
				await this.plugin.fileOperation?.synchronizeToVault(filePath, group.toUpdate, true, sourceLines);
			}

			// 3. Handle Additions
			if (group.toAdd.length > 0) {
				await this.plugin.fileOperation?.synchronizeToVault(filePath, group.toAdd, false, sourceLines);
			}
		}
	}

	/**
	 * Ensure all projects with DB file mappings have their vault files.
	 * This covers projects that have no tasks yet but still need a file created.
	 */
	private async ensureProjectFilesExist(): Promise<void> {
		const allFileRecords = await db.files.toArray();
		const managedFiles = allFileRecords.filter(f => f.defaultProjectId);

		// Do not recreate files for lists that are archived/deleted/paused.
		const localProjects = await db.projects.toArray();
		const frozenProjectIds = new Set(
			localProjects
				.filter(lp => lp.archived || lp.deleted || lp.syncPaused || lp.userPaused)
				.map(lp => lp.id)
		);

		for (const fileRecord of managedFiles) {
			if (fileRecord.defaultProjectId && frozenProjectIds.has(fileRecord.defaultProjectId)) {
				log.debug(`Skipping archived/deleted/paused list file: ${fileRecord.path}`);
				continue;
			}
			const file = this.app.vault.getAbstractFileByPath(fileRecord.path);
			if (file instanceof TFile) {
				continue;
			}

			log.debug(`Ensuring project file exists: ${fileRecord.path}`);
			try {
				let normalizedPath = fileRecord.path;
				if (normalizedPath.startsWith('/')) {
					normalizedPath = normalizedPath.substring(1);
				}

				const parentPath = normalizedPath.includes('/') ? normalizedPath.substring(0, normalizedPath.lastIndexOf('/')) : '';
				if (parentPath) {
					const parts = parentPath.split('/').filter(Boolean);
					let current = '';
					for (const part of parts) {
						current = current ? `${current}/${part}` : part;
						const folder = this.app.vault.getAbstractFileByPath(current);
						if (!folder) {
							await this.app.vault.createFolder(current);
						} else if (!(folder instanceof TFolder)) {
							log.error(`Path conflict: ${current} exists and is not a folder`);
							return;
						}
					}
				}

				const whoAdded = `${this.plugin.manifest.name} -- ${this.plugin.manifest.version}`;
				await this.app.vault.create(normalizedPath, `== Added by ${whoAdded} == `);
			} catch (error) {
				if ((error as Error).message?.includes('File already exists')) {
					log.debug(`File already exists: ${fileRecord.path}`);
				} else {
					log.error(`Error creating project file ${fileRecord.path}:`, error);
				}
			}
		}
	}
}
