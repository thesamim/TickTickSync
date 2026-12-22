import type TickTickSync from '@/main';
import type { IProject } from '@/api/types/Project';
import { db } from '@/db/dexie';
import { LOCK_TASKS } from '@/services/lockNames';
import { syncTickTickWithDexie } from '@/sync/sync';
import { doWithLock } from '@/utils/locks';
import log from '@/utils/logger';

export interface ScheduledSyncDependencies {
	saveProjectsToCache: () => Promise<IProject[] | undefined>;
	reorganizeFilesToFolders: () => Promise<number>;
	ensureVaultFilesRegistered: () => Promise<void>;
	syncFiles: () => Promise<void>;
}

/**
 * Top-level scheduled synchronization sequence. It owns the lock, lifecycle
 * ordering, and cache cleanup while delegating concrete work to the other
 * orchestration units.
 */
export class ScheduledSyncService {
	constructor(
		private readonly plugin: TickTickSync,
		private readonly deps: ScheduledSyncDependencies,
	) {}

	async run(fullSync: boolean = false) {
		const startTime = performance.now();
		try {

			log.debug(`TickTick scheduled synchronization task started at ${new Date().toLocaleString()}`);
			// NEW: Use TaskCache
			await this.plugin.taskCache?.fill();

			await doWithLock(LOCK_TASKS, async () => {
				if (this.plugin.tickTickRestAPI) {
					const projects = await this.deps.saveProjectsToCache();
					if (projects) {
						// Handle archived/deleted lists before any folder
						// reorganization so archived files are never dragged out
						// of their archive folder.
						try {
							await this.plugin.listLifecycleService?.handleListLifecycle(projects);
						} catch (e) {
							log.error('Error handling list lifecycle:', e);
						}

						//check to see if we need to move any project files
						const mostRecentModifiedTime = projects.reduce((latest, project) => {
							return new Date(project.modifiedTime) > new Date(latest)
								? project.modifiedTime
								: latest;
						}, projects[0].modifiedTime);
						const mostRecentModifiedTimeDate = new Date(mostRecentModifiedTime);
						log.debug(`Most recent modified time: ${mostRecentModifiedTime}`);
						const meta = await db.meta.get("sync");
						const lastFullSync = meta?.lastFullSync ?? 0;
						const lastDeltaSync = meta?.lastDeltaSync ?? 0;
						const lastSync = lastFullSync > lastDeltaSync ? lastFullSync : lastDeltaSync;
						const lastSyncDate = lastSync ? new Date(lastSync) : null;
						if (lastSyncDate && mostRecentModifiedTimeDate > lastSyncDate) {
							log.debug(`TT Folder move detected. Moving all project files to new location.`);
							await this.deps.reorganizeFilesToFolders();
						}
					}

					// Ensure all vault files are registered in Files metadata
					await this.deps.ensureVaultFilesRegistered();
					await syncTickTickWithDexie(this.plugin.tickTickRestAPI, fullSync);
					//NEW: Use VaultSyncCoordinator
					await this.plugin.vaultSyncCoordinator.syncVaultWithDatabase();
				}
			});
			await this.deps.syncFiles();
		} catch (error) {
			log.error('Error on synchronization: ', error);
		} finally {
			// NEW: Clear TaskCache
			this.plugin.taskCache?.clear();
			// Keep the synchronous file-menu index aligned with the files and
			// lists produced by this sync.
			await this.plugin.listLifecycleService?.refreshFileMenuIndex();
			const endTime = performance.now();
			log.debug(`TickTick scheduled synchronization task completed at ${new Date().toLocaleString()}, took ${(endTime - startTime).toFixed(2)} ms`);
		}
	}
}
