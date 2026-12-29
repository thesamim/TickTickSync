import { TFile } from 'obsidian';
import type TickTickSync from '@/main';
import { db } from '@/db/dexie';
import {
	getAllProjects,
	getLocalProjectById,
	isProjectArchived,
	updateProjectState,
} from '@/db/projects';
import { deleteFileAndClearTasks, getAllFiles, getFile, upsertFile } from '@/db/files';
import { getDefaultFolder, getSettings } from '@/settings';
import type { IProject } from '@/api/types/Project';
import log from '@/utils/logger';

/**
 * Owns registration of vault markdown files in the Dexie files table and
 * cleanup of stale records left behind by renames or stale vault caches.
 */
export class VaultFileRegistrationService {
	constructor(private readonly plugin: TickTickSync) {}

	/**
	 * Remove ghost file records for a project when the same project already has
	 * a real file on disk. Leftover records make the plugin restore files to
	 * the wrong place or recreate empty duplicates.
	 */
	async cleanupGhostProjectFileRecords(): Promise<void> {
		const files = await getAllFiles();
		const byProject = new Map<string, typeof files>();
		for (const fileRecord of files) {
			if (!fileRecord.defaultProjectId) continue;
			const list = byProject.get(fileRecord.defaultProjectId) ?? [];
			list.push(fileRecord);
			byProject.set(fileRecord.defaultProjectId, list);
		}

		for (const [projectId, records] of byProject) {
			const existing = records.filter(r => this.plugin.app.vault.getAbstractFileByPath(r.path) instanceof TFile);
			// If none of the records exist, leave things alone (the project file
			// may legitimately be missing and gets recreated elsewhere).
			if (existing.length === 0) continue;

			for (const record of records) {
				if (existing.includes(record)) continue;
				const keepPath = existing[0].path;
				const tasks = await this.getTasksInFile(record.path);
				for (const lt of tasks) {
					await db.tasks.update(lt.localId, { file: keepPath, updatedAt: Date.now() });
				}
				if (tasks.length > 0) {
					log.debug(`Re-pointed ${tasks.length} task(s) from ghost file ${record.path} to ${keepPath}`);
				}
				log.debug(`Removing ghost file record for project ${projectId}: ${record.path}`);
				await deleteFileAndClearTasks(record.path);
			}
		}
	}

	/**
	 * Load the DB task rows attached to a file path (safe with partial mocks).
	 */
	private async getTasksInFile(path: string): Promise<Array<{ localId: string }>> {
		try {
			if (!db.tasks?.where) return [];
			return await db.tasks.where('file').equals(path).toArray();
		} catch {
			return [];
		}
	}

	async ensureVaultFilesRegistered(): Promise<void> {
		await this.cleanupGhostProjectFileRecords();
		const vault = this.plugin.app.vault;
		const markdownFiles = vault.getMarkdownFiles();
		// Use all projects (including archived/paused/deleted ones) so a file
		// that arrives in the archive folder through Obsidian Sync or a manual
		// move can still be recognised as the matching list.
		const allProjects = await getAllProjects();

		for (const file of markdownFiles) {
			const dbFile = await getFile(file.path);
			if (!dbFile) {
				await this.registerNewVaultFile(file, allProjects);
			} else if (!dbFile.defaultProjectId && this.isInsideArchivedListsFolder(file.path)) {
				const matchingProject = allProjects.find(p => p.name === file.basename);
				if (matchingProject) {
					await this.registerArchivedListFile(file, matchingProject);
				}
			}
		}
	}

	/**
	 * Associate an already-archived list file with its project and pause it.
	 */
	private async registerArchivedListFile(file: TFile, project: IProject): Promise<void> {
		log.debug(`Registering archived list file: ${file.path} -> ${project.name}`);
		await upsertFile(file.path, project.id);
		const lp = await getLocalProjectById(project.id);
		if (lp && !lp.syncPaused) {
			await updateProjectState(project.id, {
				archived: isProjectArchived(project),
				syncPaused: true,
			});
		}
	}

	/**
	 * True when the path lives inside the configured archived-lists folder.
	 */
	private isInsideArchivedListsFolder(path: string): boolean {
		const folder = (getSettings().archivedListsFolder || 'Archived')
			.replace(/\\/g, '/')
			.replace(/^\/+|\/+$/g, '')
			.toLowerCase();
		if (!folder) return false;
		return path.toLowerCase().startsWith(`${folder}/`);
	}

	/**
	 * Register a new (previously unseen) vault file in the database.
	 * When keepProjectFolders is on and the file's basename matches a project but its
	 * location differs from the expected one, asks the user how to resolve the conflict
	 * (move/merge, delete one of the files, or skip) instead of auto-associating the file
	 * at the wrong location.
	 * @param file - The new vault file
	 * @param allProjects - All known projects
	 */
	async registerNewVaultFile(file: TFile, allProjects: IProject[]): Promise<void> {
		// The vault's markdown file cache can be briefly stale right after a
		// rename/move. Registering those ghost paths creates phantom file
		// records that later trigger bogus cleanup/duplicate prompts.
		const adapter = this.plugin.app.vault.adapter;
		if (adapter?.exists && !(await adapter.exists(file.path))) {
			log.debug(`Skipping stale vault cache entry: ${file.path}`);
			return;
		}

		// Look up file name in projects cache to auto-associate
		const fileName = file.basename;
		const matchingProject = allProjects.find(p => p.name === fileName);

		// A matching file that sits in the archived-lists folder was archived
		// outside this device (Obsidian Sync / manual move). Associate it and
		// pause it instead of treating it as a misplaced new file.
		if (matchingProject && this.isInsideArchivedListsFolder(file.path)) {
			await this.registerArchivedListFile(file, matchingProject);
			return;
		}

		if (matchingProject && getSettings().keepProjectFolders && this.plugin.folderSyncService) {
			const basePath = getDefaultFolder();
			const expectedFolderPath = await this.plugin.folderSyncService.getFolderPathForProject(matchingProject.id);
			const fileFolder = file.path.includes('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : '';

			// If group lookup failed (expected == base path) and file is in a subfolder,
			// we can't determine the correct location — fall back to plain auto-association
			// (mirrors the guard used in checkDataBase).
			const canDetermineGroup = !(expectedFolderPath === basePath && fileFolder !== basePath);

			if (canDetermineGroup) {
				const expectedPath = await this.plugin.folderSyncService.getFilePathForProject(matchingProject.id, matchingProject.name);
				if (expectedPath !== file.path) {
					log.debug(`Found new file ${file.path} matching project "${matchingProject.name}" but expected at ${expectedPath}. Presenting location conflict.`);
					await this.plugin.folderSyncService.resolveFileLocationConflict(file.path, expectedPath, matchingProject);
					return;
				}
			}
		}

		if (matchingProject) {
			log.debug(`Auto-associating file with project: ${file.path} -> ${matchingProject.name}`);
			await upsertFile(file.path, matchingProject.id);
		} else {
			log.debug(`Registering file without project association: ${file.path}`);
			await upsertFile(file.path);
		}
	}
}
