import type TickTickSync from '@/main';
import type { Tick } from '@/api';
import type { IProject } from '@/api/types/Project';
import { db, initDB } from '@/db/dexie';
import { getAllProjects } from '@/db/projects';
import { loadTasksFromCache } from '@/db/tasks';
import log from '@/utils/logger';

/**
 * Reads TickTick projects/tags and keeps the local Dexie project cache in sync.
 */
export class ProjectCacheService {
	constructor(
		private readonly plugin: TickTickSync,
		private readonly getApi: () => Tick | undefined,
	) {}

	async saveProjectsToCache(): Promise<IProject[] | undefined> {
		await initDB();
		let projects = await this.getApi()?.getProjects();
		// If the request failed, do not wipe the cache or trigger destructive
		// lifecycle actions.
		if (projects === null) {
			return undefined;
		}
		if (projects === undefined) {
			projects = [];
		}
		if (projects) {
			// Also get project groups
			const groups = await this.getApi()?.getProjectGroups();
			if (groups && groups.length > 0) {
				await db.projectGroups.clear();
				await db.projectGroups.bulkPut(groups.map(g => ({ id: g.id, group: g })));
			}
			// Also fetch tags and cache them
			const tags = await this.getApi()?.getTags();
			if (tags) {
				await this.plugin.tagService.saveTags(tags);
			}
			if (!await this.plugin.projectSyncService.saveProjectsToCache(projects)) {
				projects = undefined;
			}
		}
		return projects;
	}

	async getProjects() {
		const { getSyncableProjects } = await import('@/db/projects');
		try {
			return await getSyncableProjects();
		} catch {
			return await getAllProjects();
		}
	}

	async getTasks(filter: string) {
		log.debug('getTasks', filter);
		return await loadTasksFromCache();
	}
}
