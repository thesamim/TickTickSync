import { Notice } from 'obsidian';
import type TickTickSync from '@/main';
import type { PendingTickTickDeletion } from '@/services/TaskModificationDetector';
import { db } from '@/db/dexie';
import { deleteFileAndClearTasks } from '@/db/files';
import { CleanupDatabaseModal } from '@/modals/CleanupDatabaseModal';
import { FoundDuplicateTasksModal } from '@/modals/FoundDuplicateTasksModal';
import { TaskDeletionModal, type DeletionItem } from '@/modals/TaskDeletionModal';
import { LOCK_TASKS } from '@/services/lockNames';
import { getSettings } from '@/settings';
import { doWithLock } from '@/utils/locks';
import log from '@/utils/logger';

export interface FileTaskSyncDependencies {
	cleanupGhostProjectFileRecords: () => Promise<void>;
	forceUpdates: (filePath: string) => Promise<unknown>;
}

/**
 * File-level sync: duplicate/missing-file checks followed by the two-phase
 * modification-then-deletion pass over task metadata.
 */
export class FileTaskSyncService {
	constructor(
		private readonly plugin: TickTickSync,
		private readonly deps: FileTaskSyncDependencies,
	) {}

	/**
	 * Count the DB task rows attached to a file path (safe with partial mocks).
	 */
	private async countTasksInFile(path: string): Promise<number> {
		try {
			if (!db.tasks?.where) return 0;
			return await db.tasks.where('file').equals(path).count();
		} catch {
			return 0;
		}
	}

	/**
	 * @param bForceUpdate
	 */
	async syncFiles(bForceUpdate: boolean) {
		// Remove ghost records left behind by stale vault caches before the
		// duplicate and missing-file checks see them.
		await this.deps.cleanupGhostProjectFileRecords();
		const filesToSync = await this.plugin.fileTaskQueries.getAllFileMetadata();
		if (!filesToSync) {
			log.warn('No sync files found.');
			return;
		}
		let newFilesToSync = filesToSync;
		//If one project is to be synced, don't look at it's other files.

		if (getSettings().SyncProject) {
			newFilesToSync = Object.fromEntries(Object.entries(filesToSync).filter(([key, value]) =>
				value.defaultProjectId === getSettings().SyncProject));
		}

		//Check for duplicates before we do anything
		try {
			// Build task ID list from metadata for file-level duplicate scan
			const taskList: Record<string, string> = {};
			for (const [, metadata] of Object.entries(newFilesToSync)) {
				if (!metadata.TickTickTasks) continue;
				for (const taskDetail of metadata.TickTickTasks) {
					taskList[taskDetail.taskId] = taskDetail.taskId;
				}
			}

			const [dbResult, fileResult] = await Promise.all([
				this.plugin.fileTaskQueries.findDuplicateFileTasks(newFilesToSync),
				this.plugin.fileOperation?.checkForDuplicates(newFilesToSync, taskList)
			]);

			// Merge both results into the format FoundDuplicateTasksModal expects
			const duplicates: Record<string, string[]> = {};
			const taskIds: Record<string, string> = {};

			if (dbResult?.duplicates) {
				for (const [taskId, files] of Object.entries(dbResult.duplicates)) {
					duplicates[taskId] = files;
					taskIds[taskId] = dbResult.taskIds[taskId];
				}
			}

			if (fileResult?.duplicates) {
				for (const [taskId, files] of Object.entries(fileResult.duplicates)) {
					const fileList = files;
					if (fileList.length > 1) {
						const extraFiles = fileList.slice(1);
						if (duplicates[taskId]) {
							const existing = new Set(duplicates[taskId]);
							for (const f of extraFiles) {
								if (!existing.has(f)) {
									duplicates[taskId].push(f);
								}
							}
						} else {
							duplicates[taskId] = extraFiles;
							taskIds[taskId] = fileList[0];
						}
					}
				}
			}

			const hasDuplicates = Object.keys(duplicates).length > 0;
			if (hasDuplicates) {
				const modal = new FoundDuplicateTasksModal(this.plugin.app, this.plugin, duplicates, taskIds);
				const resolved = await modal.showModal();

				if (!resolved) {
					log.warn('User cancelled duplicate resolution. Sync aborted.');
					new Notice('Sync aborted. Please fix duplicates manually in metadata to prevent data corruption.', 10000);
					return;
				}

				// Re-fetch metadata after deletions if user chose to proceed
				newFilesToSync = await this.plugin.fileTaskQueries.getAllFileMetadata();
				if (!newFilesToSync) return;
			}

		} catch (error) {
			log.error(error);
			new Notice(`Duplicate check failed: ${error instanceof Error ? error.message : String(error)}`, 5000);
			return;
		}


		//let's see if any files got killed while we weren't watching
		//TODO: Files deleted while we weren't looking is not handled right.
		const filesMissingFromVault: string[] = [];
		for (const fileKey in newFilesToSync) {
			const file = this.plugin.app.vault.getAbstractFileByPath(fileKey);
			if (!file) {
				// Ghost records (no project association and no tasks) are left
				// behind by stale vault caches during file moves. Clean those up
				// silently instead of asking the user about them.
				const metadata = newFilesToSync[fileKey];
				const taskCount = await this.countTasksInFile(fileKey);
				if (!metadata?.defaultProjectId && taskCount === 0) {
					log.debug(`Removing stale file record without tasks: ${fileKey}`);
					await deleteFileAndClearTasks(fileKey);
					delete newFilesToSync[fileKey];
					continue;
				}
				filesMissingFromVault.push(fileKey);
			}
		}

		if (filesMissingFromVault.length > 0) {
			const cleanupModal = new CleanupDatabaseModal(this.plugin.app, filesMissingFromVault);
			const shouldCleanup = await cleanupModal.showModal();

			for (const fileKey of filesMissingFromVault) {
				if (shouldCleanup) {
					log.debug('File ', fileKey, ' was deleted before last sync. Cleaning up database.');
					await deleteFileAndClearTasks(fileKey);
				} else {
					log.debug('File ', fileKey, ' was deleted before last sync. Skipped database cleanup.');
				}
				delete newFilesToSync[fileKey];
			}
		}

		//Now do the task checking.
		await doWithLock(LOCK_TASKS, async () => {
			// Phase 1: Process new tasks and modifications for all files first.
			// This detects and handles task moves (updating the DB file field),
			// so deletions in Phase 2 won't see moved tasks as "missing".
			const pendingTickTickDeletions: PendingTickTickDeletion[] = [];
			for (const fileKey in newFilesToSync) {
				if (bForceUpdate) {
					try {
						await this.deps.forceUpdates(fileKey);
					} catch (error) {
						log.error('An error occurred in forceUpdates:', error);
					}
				}

				try {
					await this.plugin.taskModificationDetector.checkFileForNewTasks(fileKey);
				} catch (error) {
					log.error('An error occurred in fullTextNewTaskCheck:', error);
				}

				try {
					await this.plugin.taskModificationDetector.checkFileForModifications(fileKey, pendingTickTickDeletions);
				} catch (error) {
					log.error('An error occurred in fullTextModifiedTaskCheck:', error);
				}
			}

			// Tasks whose ticktick id exists in a vault file but are neither in
			// the local cache nor on TickTick were collected during Phase 1.
			// Present a single confirmation dialog covering all affected files
			// before deleting any of them.
			if (pendingTickTickDeletions.length > 0) {
				const items: DeletionItem[] = pendingTickTickDeletions.map(d => ({
					title: this.plugin.taskParser.stripOBSUrl(d.lineTask.title),
					filePath: d.filepath
				}));
				const modal = new TaskDeletionModal(this.plugin.app, items, 'task(s) not found on TickTick', () => { });
				const confirmed = await modal.showModal();
				if (confirmed) {
					for (const d of pendingTickTickDeletions) {
						try {
							log.info(`Deleting task ${d.lineTask.id} from ${d.filepath}`);
							await this.plugin.fileOperation?.deleteTaskFromSpecificFile(d.file, d.lineTask, false);
						} catch (error) {
							log.error(`Error deleting task ${d.lineTask.id} from ${d.filepath}:`, error);
						}
					}
				} else {
					new Notice('Tasks not found on TickTick will not be deleted.', 5000);
				}
			}

			// Phase 2: Process deletions for all files.
			// Moved tasks already have updated file paths, so they won't be
			// detected as deleted from their old file.
			for (const fileKey in newFilesToSync) {
				try {
					await this.plugin.taskDeletionHandler.checkFileForDeletedTasks(fileKey);
				} catch (error) {
					log.error('An error occurred in deletedTaskCheck:', error);
				}
			}
		});
	}
}
