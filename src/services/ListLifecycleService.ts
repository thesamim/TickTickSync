import { App, Notice, TFile, type Menu } from 'obsidian';
import type TickTickSync from '@/main';
import type { IProject, IProjectBatchResult } from '@/api/types/Project';
import type { IProjectGroup, IProjectGroupCreateResult } from '@/api/types/ProjectGroup';
import { TickTickApiError } from '@/api/errors';
import type { ITask } from '@/api/types/Task';
import { getDefaultFolder, getSettings } from '@/settings';
import log from '@/utils/logger';
import { db } from '@/db/dexie';
import {
	getAllLocalProjects,
	getLocalProjectById,
	updateCachedProjectLifecycle,
	updateProjectState,
	deleteProject,
	upsertProjectGroups,
} from '@/db/projects';
import { getAllFiles, deleteFile, upsertFile } from '@/db/files';
import { ListLifecycleModal, type ListLifecycleAction, type ListLifecycleItem } from '@/modals/ListLifecycleModal';
import { ConfirmListActionModal } from '@/modals/ConfirmListActionModal';
import { FileMetadataService } from '@/repositories/FileMetadataService';
import { FolderSyncService } from '@/services/FolderSyncService';

/**
 * A list shown in the pause/resume picker.
 */
export interface PausableList {
	id: string;
	name: string;
	paused: boolean;
}

/**
 * A list shown in the archive / restore / delete pickers.
 */
export interface ActionableList {
	id: string;
	name: string;
	archived: boolean;
}

/**
 * A file-menu entry resolved synchronously from the in-memory index. The
 * file explorer menu is built synchronously by Obsidian, so menu items cannot
 * be added after awaiting a database lookup.
 */
interface FileMenuEntry {
	id: string;
	name: string;
	archived: boolean;
}

/**
 * Detects archived/deleted lists and applies user-chosen actions.
 * - archived: project.closed is truthy
 * - deleted:  project no longer returned by /projects
 */
export class ListLifecycleService {
	private app: App;
	private plugin: TickTickSync;
	private folderSyncService?: FolderSyncService;
	private fileMenuIndex: Map<string, FileMenuEntry> | null = null;
	private fileMenuNameIndex: Map<string, FileMenuEntry> | null = null;

	constructor(app: App, plugin: TickTickSync, folderSyncService?: FolderSyncService) {
		this.app = app;
		this.plugin = plugin;
		this.folderSyncService = folderSyncService;
	}

	setFolderSyncService(service: FolderSyncService): void {
		this.folderSyncService = service;
	}

	/**
	 * Lists the user can pause/resume: active (not archived or deleted) lists,
	 * including the ones already paused through the plugin.
	 */
	async getPausableLists(): Promise<PausableList[]> {
		const localProjects = await getAllLocalProjects();
		return localProjects
			.filter(lp => !lp.deleted && !lp.archived && !this.isClosed(lp.project))
			.map(lp => ({
				id: lp.id,
				name: lp.project?.name || lp.id,
				// A list can also be paused by the lifecycle handling (e.g. a
				// file that was found in the archived-lists folder). Show it as
				// paused so the toggle resumes it for real.
				paused: !!(lp.userPaused || lp.syncPaused),
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/**
	 * Pause or resume a list from the plugin. Paused lists are left completely
	 * alone (no pull, push, move or folder reorganization) and their files stay
	 * where they are until the list is resumed.
	 */
	async setListPaused(projectId: string, paused: boolean): Promise<void> {
		const lp = await getLocalProjectById(projectId);
		if (!lp) return;

		if (paused && (lp.deleted || lp.archived || this.isClosed(lp.project))) {
			new Notice('Archived and deleted lists are already excluded from syncing.');
			return;
		}

		// Resuming clears both pause flags: the user explicitly wants this list
		// back, so lifecycle bookkeeping must not keep it frozen.
		await updateProjectState(
			projectId,
			paused ? { userPaused: true } : { userPaused: false, syncPaused: false }
		);
		const name = lp.project?.name || projectId;
		log.debug(`${paused ? 'Paused' : 'Resumed'} list ${name} (${projectId})`);
		new Notice(paused ? `Paused list "${name}"` : `Resumed list "${name}"`);
	}

	/**
	 * Lists the user can archive, restore or delete, with their archive state.
	 * The Inbox and lists already removed locally are never offered.
	 */
	async getActionableLists(): Promise<ActionableList[]> {
		const localProjects = await getAllLocalProjects();
		return localProjects
			.filter(lp => !lp.deleted && !this.isInboxProject(lp.id))
			.map(lp => ({
				id: lp.id,
				name: lp.project?.name || lp.id,
				archived: !!(lp.archived || this.isClosed(lp.project)),
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/**
	 * Rebuild the in-memory file -> list index used by the file explorer menu.
	 * Kept separate from the DB lookups because the menu must be populated
	 * synchronously while Obsidian is still building it.
	 */
	async refreshFileMenuIndex(): Promise<void> {
		try {
			const [files, projects] = await Promise.all([getAllFiles(), getAllLocalProjects()]);
			const byId = new Map<string, (typeof projects)[number]>();
			const nameIndex = new Map<string, FileMenuEntry>();

			for (const lp of projects) {
				if (!lp || lp.deleted || this.isInboxProject(lp.id)) continue;
				byId.set(lp.id, lp);
				const entry = this.toFileMenuEntry(lp);
				nameIndex.set(this.sanitizeListName(entry.name), entry);
			}

			const index = new Map<string, FileMenuEntry>();
			for (const file of files) {
				const projectId = file.defaultProjectId;
				if (!projectId || !file.path) continue;
				const lp = byId.get(projectId);
				if (!lp) continue;
				index.set(file.path, this.toFileMenuEntry(lp));
			}

			// Files that are not registered in the files table may still hold
			// tasks for a list. Use those tasks as a secondary source, but only
			// when they point at a single list so the menu action is unambiguous.
			try {
				const taskRows = await db.tasks.toArray();
				const countsByFile = new Map<string, Map<string, number>>();
				for (const row of taskRows) {
					if (!row?.file || row.deleted) continue;
					const projectId = row.task?.projectId;
					if (!projectId || !byId.has(projectId)) continue;
					const counts = countsByFile.get(row.file) ?? new Map<string, number>();
					counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
					countsByFile.set(row.file, counts);
				}
				for (const [path, counts] of countsByFile) {
					if (index.has(path)) continue;
					const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
					if (ranked.length === 0) continue;
					const [projectId, count] = ranked[0];
					const tied = ranked.length > 1 && ranked[1][1] === count;
					const lp = byId.get(projectId);
					if (!tied && lp) {
						index.set(path, this.toFileMenuEntry(lp));
					}
				}
			} catch (error) {
				log.debug('Could not derive file menu entries from tasks:', error);
			}

			this.fileMenuIndex = index;
			this.fileMenuNameIndex = nameIndex;
		} catch (error) {
			log.error('Failed to build the TickTick file menu index:', error);
			this.fileMenuIndex = new Map();
			this.fileMenuNameIndex = new Map();
		}
	}

	private toFileMenuEntry(lp: { id: string; project?: IProject; archived?: boolean }): FileMenuEntry {
		return {
			id: lp.id,
			name: lp.project?.name || lp.id,
			archived: !!(lp.archived || (lp.project ? this.isClosed(lp.project) : false)),
		};
	}

	private sanitizeListName(name: string): string {
		return name.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
	}

	/**
	 * Create a list in TickTick, then refresh the local project/file cache so
	 * its vault file appears immediately.
	 *
	 * @param targetFolder Vault folder for the new file. Omit it to use the
	 * plugin's normal placement (tasks folder / project-group folder). An empty
	 * string places the file in the vault root.
	 */
	async createList(name: string, targetFolder?: string): Promise<boolean> {
		const trimmed = name.trim();
		if (!trimmed) {
			new Notice('Enter a list name.');
			return false;
		}
		if (!this.plugin.checkModuleClass()) return false;

		const existing = await getAllLocalProjects();
		const duplicate = existing.find(
			lp => !lp.deleted && lp.project?.name?.toLowerCase() === trimmed.toLowerCase()
		);
		if (duplicate) {
			new Notice(`A list named "${trimmed}" already exists.`);
			return false;
		}

		const minSortOrder = existing.reduce((min, lp) => {
			if (lp.deleted) return min;
			const value = lp.project?.sortOrder;
			return typeof value === 'number' ? Math.min(min, value) : min;
		}, 0);
		// TickTick orders lists in 2^40 steps. Place the new list before the
		// current first list, matching how the web client creates a project.
		const sortOrder = minSortOrder - 2 ** 40;
		if (targetFolder !== undefined) {
			const folder = this.normalizeFolderPath(targetFolder);
			// TickTick has a single folder level. When the chosen folder is
			// deeper than one level, only its last name can be represented
			// there, so make that explicit before anything is created.
			if (folder && this.getFolderDepthBelowTasksRoot(folder) > 1) {
				const groupName = this.getProjectGroupNameForFolder(folder) ?? folder;
				const modal = new ConfirmListActionModal(
					this.app,
					'TickTick folders are one level deep',
					`TickTick only supports one level of folders.\nThe list will be created in the TickTick folder "${groupName}".\nThe other folders in "${folder}" will exist only in your vault.\n\nCreate the list anyway?`,
					'Create list'
				);
				if (!await modal.showModal()) return false;
			}
			// The chosen folder may not exist locally yet and the file is moved
			// there after the project cache refresh. Create the whole chain
			// first so the move cannot fail on a missing parent folder.
			await this.ensureFolderExists(folder);
		}
		// The chosen vault folder decides the TickTick folder: the list is
		// created inside the TickTick folder named after the folder's last
		// segment. That folder is created first when it does not exist yet (the
		// web client also creates the folder before creating the list in it).
		let groupId: string | undefined;
		try {
			groupId = await this.ensureProjectGroupForFolder(targetFolder);
		} catch (error) {
			const groupName = this.getProjectGroupNameForFolder(targetFolder) ?? 'folder';
			log.error(`Could not create the TickTick folder for ${groupName}:`, error);
			await this.showCreateListError(error, groupName, 'folder');
			return false;
		}
		let created: { id: string; name?: string } | null | undefined;
		try {
			created = await this.plugin.tickTickRestAPI?.createProject(trimmed, sortOrder, groupId);
		} catch (error) {
			log.error('Could not create the TickTick list:', error);
			await this.showCreateListError(error, trimmed);
			return false;
		}
		if (!created?.id) {
			await this.showCreateListError(new Error('TickTick did not return the new list.'), trimmed);
			return false;
		}

		// Refresh projects and file mappings so the new list gets a file in the
		// vault before the next scheduled sync.
		await this.plugin.saveProjectsToCache();

		let filePath: string | undefined;
		if (targetFolder !== undefined) {
			filePath = await this.placeNewListFile(created.id, created.name || trimmed, targetFolder);
		}

		await this.refreshFileMenuIndex();

		try {
			if (!filePath) {
				filePath = await this.plugin.fileMetadataService?.getFilepathForProjectId?.(created.id);
			}
			const file = filePath ? this.app.vault.getAbstractFileByPath(filePath) : null;
			if (file instanceof TFile) {
				await this.app.workspace.getLeaf(false).openFile(file);
			}
		} catch (error) {
			log.debug(`Could not open the new list file for ${created.id}:`, error);
		}

		new Notice(`Created list "${created.name || trimmed}".`);
		return true;
	}

	/**
	 * Move the file created for a brand-new list into the folder the user
	 * picked. The normal project sync creates it at the configured location
	 * first, so moving afterwards keeps all of the existing cache/mapping code
	 * in charge of creating and indexing the file.
	 *
	 * The file is marked user-managed so later folder reorganizations do not
	 * drag it back to the plugin's default location.
	 */
	private async placeNewListFile(
		projectId: string,
		projectName: string,
		targetFolder: string
	): Promise<string | undefined> {
		let currentPath: string | undefined;
		try {
			currentPath = await this.plugin.fileMetadataService?.getFilepathForProjectId?.(projectId);
		} catch (error) {
			log.debug(`Could not resolve the new list file for ${projectId}:`, error);
		}

		const sourceName = currentPath?.split('/').pop()
			|| `${this.sanitizeListName(projectName)}.md`;
		const folder = this.normalizeFolderPath(targetFolder);
		const targetPath = folder ? `${folder}/${sourceName}` : sourceName;

		if (!currentPath) {
			// Nothing was created to move. Keep the caller's normal lookup as
			// the fallback and do not invent a database record here.
			return undefined;
		}

		if (currentPath.toLowerCase() === targetPath.toLowerCase()) {
			return currentPath;
		}

		const file = this.app.vault.getAbstractFileByPath(currentPath);
		if (!(file instanceof TFile)) {
			log.warn(`New list file ${currentPath} is missing; cannot move it to ${targetPath}`);
			return currentPath;
		}

		if (this.app.vault.getAbstractFileByPath(targetPath)) {
			log.warn(`Cannot place new list file in ${targetPath}: a file with that name already exists`);
			new Notice(`Could not create the list file in ${folder || 'the vault root'}: ${sourceName} already exists there.`);
			return currentPath;
		}

		await this.ensureFolderExists(folder);

		try {
			await this.app.fileManager.renameFile(file, targetPath);
			const fms = this.plugin.fileMetadataService as FileMetadataService | undefined;
			await fms?.updateFilePath?.(currentPath, targetPath);
			await this.markFileUserManaged(targetPath);
			log.debug(`Created list ${projectId} in ${folder || 'the vault root'}: ${targetPath}`);
			return targetPath;
		} catch (error) {
			log.error(`Could not move new list file ${currentPath} to ${targetPath}:`, error);
			new Notice(`Could not move the new list file to ${folder || 'the vault root'}.`);
			return currentPath;
		}
	}

	private normalizeFolderPath(folder: string): string {
		let normalized = folder.replace(/\\/g, '/').trim();
		while (normalized.startsWith('/')) normalized = normalized.substring(1);
		while (normalized.endsWith('/')) normalized = normalized.substring(0, normalized.length - 1);
		return normalized;
	}

	/**
	 * Resolve the TickTick folder for a vault folder, creating it when the
	 * folder does not exist in TickTick yet.
	 *
	 * @returns the TickTick folder id, or undefined when the folder cannot map
	 * to a TickTick folder (the tasks root itself or the vault root).
	 */
	private async ensureProjectGroupForFolder(targetFolder?: string): Promise<string | undefined> {
		const groupName = this.getProjectGroupNameForFolder(targetFolder);
		if (!groupName) return undefined;

		const existing = await this.resolveProjectGroupIdForFolder(targetFolder);
		if (existing) return existing;

		const created = await this.createProjectGroup(groupName);
		return created.id;
	}

	/**
	 * The TickTick folder a vault folder maps to. TickTick folders are flat, so
	 * the last folder name in the path is the only level TickTick can
	 * represent: `Tasks/Work/Sub` maps to `Sub` and `this/is/deep` maps to
	 * `deep`.
	 *
	 * The tasks root itself is the plugin's container for list files, not a
	 * folder, and an empty path is the vault root.
	 */
	private getProjectGroupNameForFolder(targetFolder?: string): string | undefined {
		if (targetFolder === undefined) return undefined;

		const folder = this.normalizeFolderPath(targetFolder);
		if (!folder) return undefined;

		if (this.getFolderRelativeToTasksRoot(folder) === '') return undefined;

		const segments = folder.split('/').filter(Boolean);
		const deepest = segments.length > 0 ? segments[segments.length - 1] : '';
		return deepest ? this.sanitizeListName(deepest) : undefined;
	}

	/**
	 * How many folder levels below the tasks root the chosen folder has. A
	 * folder outside the tasks root is measured from the vault root, because it
	 * cannot be expressed in the plugin's single-level layout at all.
	 */
	private getFolderDepthBelowTasksRoot(folder: string): number {
		const relative = this.getFolderRelativeToTasksRoot(folder);
		const path = relative === undefined ? folder : relative;
		return path ? path.split('/').filter(Boolean).length : 0;
	}

	/**
	 * Map a vault folder to an existing TickTick project group.
	 */
	private async resolveProjectGroupIdForFolder(targetFolder?: string): Promise<string | undefined> {
		const groupName = this.getProjectGroupNameForFolder(targetFolder);
		if (!groupName) return undefined;

		if (!this.folderSyncService) return undefined;

		try {
			return await this.folderSyncService.getProjectGroupIdFromFolder(groupName);
		} catch (error) {
			log.debug(`Could not resolve a TickTick group for folder ${groupName}:`, error);
			return undefined;
		}
	}

	/**
	 * Create the TickTick folder that matches a vault folder, using the same
	 * batch/projectGroup call the web client makes. The new folder is cached
	 * immediately so the file created when the project cache refreshes lands in
	 * it even if the folder list refresh is momentarily behind.
	 */
	private async createProjectGroup(name: string): Promise<IProjectGroupCreateResult> {
		let groups: IProjectGroup[] = [];
		try {
			groups = await this.plugin.projectGroupRepository?.getAllProjectGroups?.() ?? [];
		} catch (error) {
			log.debug('Could not read TickTick folders while creating one:', error);
		}

		const minSortOrder = groups.reduce((min, group) => {
			return typeof group.sortOrder === 'number' ? Math.min(min, group.sortOrder) : min;
		}, 0);
		// TickTick spaces folders and lists in 2^40 steps; put the new folder
		// first, matching how createList() places a new list.
		const sortOrder = minSortOrder - 2 ** 40;

		const created = await this.plugin.tickTickRestAPI?.createProjectGroup(name, sortOrder);
		if (!created?.id) {
			throw new Error('TickTick did not return the new folder.');
		}

		try {
			const record = {
				id: created.id,
				etag: created.etag ?? '',
				name,
				showAll: true,
				sortOrder,
				viewMode: '',
				deleted: 0,
				userId: groups[0]?.userId ?? 0,
				sortType: '',
				teamId: null,
				timeline: null,
			} as unknown as IProjectGroup;
			await upsertProjectGroups([record]);
		} catch (error) {
			log.debug(`Could not cache the new TickTick folder ${name}:`, error);
		}

		return created;
	}

	/**
	 * @returns the folder relative to the configured tasks root, or undefined
	 * when the folder is outside it.
	 */
	private getFolderRelativeToTasksRoot(folder: string): string | undefined {
		const base = this.normalizeFolderPath(getDefaultFolder());
		if (!base) return folder;

		const lowerFolder = folder.toLowerCase();
		const lowerBase = base.toLowerCase();
		if (lowerFolder === lowerBase) return '';
		if (lowerFolder.startsWith(`${lowerBase}/`)) {
			return folder.substring(base.length + 1);
		}
		return undefined;
	}

	private async markFileUserManaged(path: string): Promise<void> {
		try {
			await db.files.update(path, { managedByPlugin: false });
		} catch (error) {
			log.debug(`Could not mark ${path} as user-managed:`, error);
		}
	}

	/**
	 * Explain a failed create in a modal. The list limit is a hard quota on
	 * TickTick's side (`exceed_quota`), so it gets its own wording; any other
	 * failure still shows the server's message instead of a generic notice.
	 *
	 * @param kind the thing that failed: the list itself or the TickTick folder
	 * that had to be created for it.
	 */
	private async showCreateListError(
		error: unknown,
		name: string,
		kind: 'list' | 'folder' = 'list'
	): Promise<void> {
		const apiError = error instanceof TickTickApiError ? error : undefined;
		const message = error instanceof Error ? error.message : String(error);
		const quotaReached = apiError?.code === 'exceed_quota' || /exceed_quota/i.test(message);
		const { ErrorModal } = await import('@/modals/ErrorModal');
		const noun = kind === 'folder' ? 'folder' : 'list';

		if (quotaReached) {
			new ErrorModal(this.app, {
				title: kind === 'folder' ? 'TickTick folder limit reached' : 'TickTick list limit reached',
				summary: `TickTick did not create ${noun} "${name}" because this account has reached its ${noun} limit.`,
				detail: 'Archive or delete one you no longer need, then try again.',
				errorCode: apiError?.code ?? 'exceed_quota',
				errorId: apiError?.errorId,
				statusCode: apiError?.statusCode,
			}).open();
			return;
		}

		new ErrorModal(this.app, {
			title: `Could not create the TickTick ${noun}`,
			summary: `TickTick did not create ${noun} "${name}".`,
			detail: message,
			errorCode: apiError?.code,
			errorId: apiError?.errorId,
			statusCode: apiError?.statusCode,
		}).open();
	}

	/**
	 * Add archive/restore/delete entries for the list a vault file belongs to.
	 * Synchronous by design: Obsidian has already rendered the menu by the time
	 * any awaited database lookup would resolve.
	 *
	 * @returns true when entries were added for a known list file.
	 */
	addFileMenuItems(menu: Menu, file: TFile): boolean {
		if (!getSettings().token) return false;

		log.debug("We got: ", menu, file)

		const basename = file.basename || file.name?.replace(/\.[^.]+$/, '') || '';
		const entry = this.fileMenuIndex?.get(file.path)
			?? (basename ? this.fileMenuNameIndex?.get(this.sanitizeListName(basename)) : undefined);
		if (!entry || this.isInboxProject(entry.id)) return false;

		menu.addSeparator();
		if (entry.archived) {
			menu.addItem(item => item
				.setTitle(`Restore TickTick list "${entry.name}"`)
				.setIcon('rotate-ccw')
				.onClick(() => { void this.restoreList(entry.id); }));
		} else {
			menu.addItem(item => item
				.setTitle(`Archive TickTick list "${entry.name}"`)
				.setIcon('archive')
				.onClick(() => { void this.archiveList(entry.id); }));
		}
		menu.addItem(item => item
			.setTitle(`Delete TickTick list "${entry.name}"`)
			.setIcon('trash-2')
			.setWarning(true)
			.onClick(() => { void this.requestDeleteList(entry.id); }));
		return true;
	}

	/**
	 * Archive a list in TickTick and move its file into the archived-lists
	 * folder. The list is frozen locally so the next sync does not prompt the
	 * user about an archive they just requested.
	 */
	async archiveList(projectId: string): Promise<boolean> {
		const lp = await getLocalProjectById(projectId);
		if (!lp || lp.deleted) {
			new Notice('That list is no longer available.');
			return false;
		}
		const name = lp.project?.name || projectId;
		if (this.isInboxProject(projectId)) {
			new Notice('The inbox cannot be archived.');
			return false;
		}
		if (lp.archived || this.isClosed(lp.project)) {
			new Notice(`List "${name}" is already archived.`);
			return false;
		}
		if (!this.plugin.checkModuleClass()) return false;

		const project = await this.resolveProjectForMutation(projectId, lp.project);
		if (!project) return false;

		const result = await this.plugin.tickTickRestAPI?.archiveProject(project);
		if (!this.lifecycleSucceeded(result, projectId, 'archive', name)) return false;

		const files = await getAllFiles();
		const filePath = this.buildProjectFilePathMap(files).get(projectId);
		await updateCachedProjectLifecycle(projectId, {
			closed: true,
			etag: result?.id2etag?.[projectId] ?? project.etag,
		});
		await updateProjectState(projectId, {
			archived: true,
			syncPaused: true,
			archivedFromPath: filePath,
			restoreSkipped: false,
		});
		await this.ensureArchivedLocation(projectId);
		await this.refreshFileMenuIndex();

		new Notice(`Archived list "${name}".`);
		return true;
	}

	/**
	 * Restore an archived list in TickTick and move its file back to the
	 * location it had before it was archived.
	 */
	async restoreList(projectId: string): Promise<boolean> {
		const lp = await getLocalProjectById(projectId);
		if (!lp || lp.deleted) {
			new Notice('That list is no longer available.');
			return false;
		}
		const name = lp.project?.name || projectId;
		if (this.isInboxProject(projectId)) {
			new Notice('The inbox cannot be restored.');
			return false;
		}
		if (!lp.archived && !this.isClosed(lp.project)) {
			new Notice(`List "${name}" is not archived.`);
			return false;
		}
		if (!this.plugin.checkModuleClass()) return false;

		const project = await this.resolveProjectForMutation(projectId, lp.project);
		if (!project) return false;

		const result = await this.plugin.tickTickRestAPI?.restoreProject({ ...project, closed: false });
		if (!this.lifecycleSucceeded(result, projectId, 'restore', name)) return false;

		await updateCachedProjectLifecycle(projectId, {
			closed: false,
			etag: result?.id2etag?.[projectId] ?? project.etag,
		});

		const restored = await this.restoreArchivedFile(projectId, lp.archivedFromPath, true);
		if (restored) {
			await updateProjectState(projectId, {
				archived: false,
				deleted: false,
				syncPaused: false,
				userPaused: false,
				archivedFromPath: undefined,
				restoreSkipped: false,
			});
			new Notice(`Restored list "${name}".`);
		} else {
			// TickTick is active again but the file still lives in the archive
			// folder. Keep the list frozen so folder jobs do not move a second
			// copy around; the next sync retries the restore automatically.
			await updateProjectState(projectId, {
				archived: true,
				deleted: false,
				syncPaused: true,
				userPaused: false,
				archivedFromPath: lp.archivedFromPath,
				restoreSkipped: true,
			});
			new Notice(
				`Restored list "${name}" in TickTick, but its file could not be moved back. It will retry on the next sync.`,
				8000
			);
		}
		await this.refreshFileMenuIndex();
		return true;
	}

	/**
	 * Ask for confirmation, then delete the list in TickTick and remove its
	 * file/tasks from the vault.
	 */
	async requestDeleteList(projectId: string): Promise<boolean> {
		const lp = await getLocalProjectById(projectId);
		if (!lp || lp.deleted) {
			new Notice('That list is no longer available.');
			return false;
		}
		const name = lp.project?.name || projectId;
		if (this.isInboxProject(projectId)) {
			new Notice('The inbox cannot be deleted.');
			return false;
		}

		const modal = new ConfirmListActionModal(
			this.app,
			'Delete list',
			`Delete the TickTick list "${name}"?\n\nThis removes the list and its tasks from TickTick and deletes its file from the vault. List deletion cannot be undone. Deleted tasks can be recovered from the TickTick Trash folder, but will go into the Inbox.`,
			'Delete list',
			true
		);
		if (!await modal.showModal()) return false;

		return this.deleteList(projectId);
	}

	/**
	 * Delete a list in TickTick and clean up its local file, project record and
	 * task records. Prefer requestDeleteList() when the user has not confirmed.
	 */
	async deleteList(projectId: string): Promise<boolean> {
		const lp = await getLocalProjectById(projectId);
		if (!lp || lp.deleted) {
			new Notice('That list is no longer available.');
			return false;
		}
		const name = lp.project?.name || projectId;
		if (this.isInboxProject(projectId)) {
			new Notice('The inbox cannot be deleted.');
			return false;
		}
		if (!this.plugin.checkModuleClass()) return false;

		const result = await this.plugin.tickTickRestAPI?.deleteProject(projectId);
		if (!this.lifecycleSucceeded(result, projectId, 'delete', name)) return false;

		const files = await getAllFiles();
		const filePath = this.buildProjectFilePathMap(files).get(projectId);
		await this.applyAction(projectId, { type: 'trash' }, filePath);
		await this.refreshFileMenuIndex();
		return true;
	}

	private isInboxProject(projectId: string): boolean {
		const inboxId = getSettings().inboxID;
		return !!inboxId && projectId === inboxId;
	}

	/**
	 * Fetch the current project profile so archive/restore uses a fresh etag.
	 * Falls back to the cached project when the request fails or the list is
	 * not returned (for example an archived list in an older API response).
	 */
	private async resolveProjectForMutation(projectId: string, cached?: IProject): Promise<IProject | null> {
		let project: IProject | undefined;
		try {
			const projects = await this.plugin.tickTickRestAPI?.GetAllProjects();
			project = projects?.find(p => p.id === projectId);
		} catch (e) {
			log.warn(`Could not refresh list ${projectId} before the lifecycle action:`, e);
		}

		const fallback = cached ?? (await getLocalProjectById(projectId))?.project;
		if (!project) {
			project = fallback;
		}
		if (!project) {
			new Notice('Could not find that list in TickTick. Refresh and try again.');
			return null;
		}
		if (!project.etag && fallback?.etag) {
			project = { ...project, etag: fallback.etag };
		}
		if (!project.etag) {
			new Notice('Could not determine the list version from TickTick. Sync, then try again.');
			return null;
		}
		return project;
	}

	private lifecycleSucceeded(
		result: IProjectBatchResult | null | undefined,
		projectId: string,
		action: 'archive' | 'restore' | 'delete',
		name: string
	): boolean {
		if (!result) {
			new Notice(`Could not ${action} list "${name}". Check the developer console for details.`, 8000);
			return false;
		}
		const errors = result.id2error ?? {};
		const errorKeys = Object.keys(errors);
		const error = errors[projectId] ?? (errorKeys.length > 0 ? errors[errorKeys[0]] : undefined);
		if (error !== undefined && error !== null) {
			const detail = typeof error === 'string' ? error : JSON.stringify(error);
			new Notice(`Could not ${action} list "${name}": ${detail}`, 8000);
			return false;
		}
		return true;
	}

	private isClosed(p: IProject): boolean {
		const closed: unknown = p.closed;
		if (closed === true || closed === 1) return true;
		if (typeof closed === 'string') {
			const c = closed.toLowerCase();
			return c === 'true' || c === '1';
		}
		return false;
	}

	async handleListLifecycle(remoteProjects: IProject[]): Promise<void> {
		const settings = getSettings();
		const localProjects = await getAllLocalProjects();
		const files = await getAllFiles();
		const archivedPathByProjectId = this.buildArchivedFilePathMap(files);

		// Nothing to do (and nothing to touch in the DB) unless the user opted in
		// or a list was previously handled and may need to be restored. A file
		// sitting in the archived folder for an active list also needs attention.
		const hasHandledLists = localProjects.some(lp => lp.archived || lp.deleted || lp.syncPaused);
		if (!settings.handleArchivedLists && !settings.handleDeletedLists && !hasHandledLists && archivedPathByProjectId.size === 0) return;

		const remoteById = new Map(remoteProjects.map(p => [p.id, p]));
		const pathByProjectId = this.buildProjectFilePathMap(files);

		const archived: ListLifecycleItem[] = [];
		const deleted: ListLifecycleItem[] = [];
		const restored: string[] = [];

		for (const lp of localProjects) {
			// A list paused from the plugin stays paused, and its file stays
			// where it is, until the user resumes it explicitly.
			if (lp.userPaused) continue;

			const remote = remoteById.get(lp.id);
			const proj = lp.project;
			const filePath = pathByProjectId.get(lp.id);
			const isActive = !!remote && !remote.deleted && !this.isClosed(remote);

			// Self-heal: a list the user chose to move into the archived folder
			// must stay there until it is unarchived/restored. Folder layout
			// jobs from older versions could have dragged it back.
			if (!isActive && lp.syncPaused && lp.archivedFromPath) {
				await this.ensureArchivedLocation(lp.id);
			}

			// If a project came back marked as deleted, treat as deleted
			if (remote && remote.deleted === true) {
				if (settings.handleDeletedLists && !lp.syncPaused) {
					deleted.push({ project: proj, filePath, reason: 'deleted' });
				}
				await updateProjectState(lp.id, { deleted: true });
				continue;
			}

			if (remote && this.isClosed(remote)) {
				// Only prompt once per archive event: syncPaused records that the
				// user has already chosen what to do.
				if (settings.handleArchivedLists && !lp.syncPaused) {
					archived.push({ project: proj, filePath, reason: 'archived' });
				}
				await updateProjectState(lp.id, { archived: true, restoreSkipped: false });
				continue;
			}

			if (remote && !this.isClosed(remote)) {
				// List is active again. If it had been archived or paused, resume
				// syncing it and put its file back where it came from.
				const wasPaused = lp.syncPaused || lp.deleted;
				const archivedPath = archivedPathByProjectId.get(lp.id);

				if (lp.archived || wasPaused || archivedPath || lp.restoreSkipped) {
					// When the user already skipped a conflict, try the move
					// silently so it still happens once the target is gone.
					const restoreDone = await this.restoreArchivedFile(lp.id, lp.archivedFromPath, !lp.restoreSkipped);
					if (!restoreDone) {
						// The file could not be moved (e.g. the user skipped the
						// conflict). Keep the list frozen so neither folder
						// reorganization nor task sync drags the file out.
						if (!lp.restoreSkipped) {
							await updateProjectState(lp.id, { restoreSkipped: true });
						}
						continue;
					}
					await updateProjectState(lp.id, {
						archived: false,
						deleted: false,
						syncPaused: false,
						archivedFromPath: undefined,
						restoreSkipped: false,
					});
					if (wasPaused) restored.push(proj.name);
				}
				continue;
			}

			// missing from remote entirely
			if (!lp.syncPaused && settings.handleDeletedLists) {
				deleted.push({ project: proj, filePath, reason: 'deleted' });
			}
			await updateProjectState(lp.id, { deleted: true });
		}

		if (restored.length > 0) {
			new Notice(
				`Resumed syncing ${restored.length === 1 ? `list "${restored[0]}"` : `${restored.length} lists`} that ${restored.length === 1 ? 'was' : 'were'} unarchived in TickTick.`,
				5000
			);
		}

		const allItems = [...archived, ...deleted];
		if (allItems.length === 0) return;

		const modal = new ListLifecycleModal(this.app, allItems);
		const actions = await modal.showModal();
		// Empty map means the user cancelled: do not touch anything.
		for (const [projectId, action] of actions) {
			await this.applyAction(projectId, action, pathByProjectId.get(projectId));
		}
	}

	private getArchivedFolder(): string {
		return (getSettings().archivedListsFolder || 'Archived')
			.replace(/\\/g, '/')
			.replace(/^\/+|\/+$/g, '');
	}

	private isInsideArchivedFolder(path: string): boolean {
		const folder = this.getArchivedFolder().toLowerCase();
		if (!folder) return false;
		const lower = path.toLowerCase();
		return lower === folder || lower.startsWith(`${folder}/`);
	}

	/**
	 * Build projectId -> file path, preferring records whose file really exists.
	 * Duplicate/ghost records for the same project must not win.
	 */
	private buildProjectFilePathMap(files: Awaited<ReturnType<typeof getAllFiles>>): Map<string, string> {
		const map = new Map<string, string>();
		for (const f of files) {
			if (!f.defaultProjectId) continue;
			const exists = this.app.vault.getAbstractFileByPath(f.path) instanceof TFile;
			if (exists) {
				map.set(f.defaultProjectId, f.path);
			} else if (!map.has(f.defaultProjectId)) {
				map.set(f.defaultProjectId, f.path);
			}
		}
		return map;
	}

	/**
	 * Build projectId -> existing file path for files that live in the
	 * archived-lists folder.
	 */
	private buildArchivedFilePathMap(files: Awaited<ReturnType<typeof getAllFiles>>): Map<string, string> {
		const map = new Map<string, string>();
		for (const f of files) {
			if (!f.defaultProjectId) continue;
			if (!this.isInsideArchivedFolder(f.path)) continue;
			if (!(this.app.vault.getAbstractFileByPath(f.path) instanceof TFile)) continue;
			if (!map.has(f.defaultProjectId)) {
				map.set(f.defaultProjectId, f.path);
			}
		}
		return map;
	}

	/**
	 * Remove duplicate file records for a project that point at files which no
	 * longer exist. These ghosts are what make restore pick the wrong original
	 * location. Any tasks still attached to a ghost path are re-pointed at the
	 * surviving file first, so no tasks are lost.
	 */
	private async cleanupStaleProjectFileRecords(projectId: string, keepPath: string): Promise<void> {
		const files = await getAllFiles();
		for (const record of files) {
			if (record.defaultProjectId !== projectId) continue;
			if (record.path === keepPath) continue;
			if (this.app.vault.getAbstractFileByPath(record.path) instanceof TFile) continue;

			if (keepPath) {
				const tasks = await db.tasks.where('file').equals(record.path).toArray();
				for (const lt of tasks) {
					await db.tasks.update(lt.localId, { file: keepPath, updatedAt: Date.now() });
				}
				if (tasks.length > 0) {
					log.debug(`Re-pointed ${tasks.length} task(s) from ${record.path} to ${keepPath}`);
				}
			}

			log.debug(`Removing stale file record for project ${projectId}: ${record.path}`);
			await deleteFile(record.path);
		}
	}

	/**
	 * Keep the file of an archived/deleted list inside the archived-lists folder.
	 */
	private async ensureArchivedLocation(projectId: string): Promise<void> {
		const files = await getAllFiles();
		// Pick a record whose file actually exists; ghost records may come first.
		const records = files.filter(f => f.defaultProjectId === projectId);
		const existing = records.filter(f => this.app.vault.getAbstractFileByPath(f.path) instanceof TFile);

		// The file is already archived (possibly in a subfolder). Keep it there
		// and drop any ghost records instead of moving a duplicate around.
		const archivedRecord = existing.find(f => this.isInsideArchivedFolder(f.path));
		if (archivedRecord) {
			await this.cleanupStaleProjectFileRecords(projectId, archivedRecord.path);
			return;
		}

		const current = existing[0];
		if (!current) return;

		const folder = this.getArchivedFolder();
		if (!folder) return;

		const filename = current.path.split('/').pop() || '';
		if (!filename) return;

		const targetPath = `${folder}/${filename}`;
		if (current.path.toLowerCase() === targetPath.toLowerCase()) return;

		const file = this.app.vault.getAbstractFileByPath(current.path);
		if (!(file instanceof TFile)) return;
		if (this.app.vault.getAbstractFileByPath(targetPath)) {
			log.warn(`Cannot archive list file ${current.path}: ${targetPath} already exists`);
			return;
		}

		await this.ensureFolderExists(folder);
		try {
			await this.app.fileManager.renameFile(file, targetPath);
			const fms = this.plugin.fileMetadataService as FileMetadataService | undefined;
			await fms?.updateFilePath?.(current.path, targetPath);
			await this.cleanupStaleProjectFileRecords(projectId, targetPath);
			log.debug(`Moved archived list file ${current.path} back to ${targetPath}`);
		} catch (e) {
			log.error('Failed to move archived list file back to archived folder:', e);
		}
	}

	/**
	 * Move a list file back to the location it had before it was archived.
	 * Returns false when the file is still in the archive folder because the
	 * user skipped a conflict or the move failed; in that case the lifecycle
	 * flags must stay set so the file is not dragged out by folder jobs.
	 */
	private async restoreArchivedFile(projectId: string, fromPath?: string, promptOnConflict = true): Promise<boolean> {
		const files = await getAllFiles();
		const records = files.filter(f => f.defaultProjectId === projectId);
		if (records.length === 0) return true;

		// The file currently being synced/archived is the one that exists on disk
		// (prefer one inside the archived folder when several exist).
		const existing = records.filter(f => this.app.vault.getAbstractFileByPath(f.path) instanceof TFile);
		const current = existing.find(f => this.isInsideArchivedFolder(f.path)) ?? existing[0];
		if (!current) return true;

		// Nothing to restore: the surviving file is already outside the archive.
		if (!this.isInsideArchivedFolder(current.path)) {
			await this.cleanupStaleProjectFileRecords(projectId, current.path);
			return true;
		}

		// Determine the best restore target. When project folders are enabled
		// the folder layout is authoritative; otherwise fall back to a real
		// existing record, the recorded archive location, then any leftover
		// record. Ghost records must never win over the expected path.
		const otherRecords = records.filter(f => f.path !== current.path);
		const localProject = await getLocalProjectById(projectId);
		const project = localProject?.project;
		const projectName = project?.name || '';
		let expectedPath: string | undefined;
		// A file the user placed in a specific folder is user-managed. Restore
		// it to the location it was archived from instead of the folder layout
		// the plugin would normally impose.
		const userManaged = current.managedByPlugin === false;
		if (this.folderSyncService && projectName && getSettings().keepProjectFolders && !userManaged) {
			expectedPath = await this.folderSyncService.getFilePathForProject(projectId, projectName);
		}

		const existingOther = otherRecords.find(f => this.app.vault.getAbstractFileByPath(f.path) instanceof TFile);
		let targetPath: string | undefined;
		if (expectedPath) {
			// With project folders enabled the current folder layout is
			// authoritative and must win over a stale record or archivedFromPath
			// left behind by an earlier bad restore.
			targetPath = otherRecords.find(f => f.path.toLowerCase() === expectedPath.toLowerCase())?.path ?? expectedPath;
		}
		if (!targetPath) {
			targetPath = existingOther?.path;
		}
		if (!targetPath && fromPath && !this.isInsideArchivedFolder(fromPath)) {
			targetPath = fromPath;
		}
		if (!targetPath && otherRecords.length === 1) {
			targetPath = otherRecords[0].path;
		}
		if (!targetPath) {
			targetPath = fromPath;
		}
		if (!targetPath || targetPath.toLowerCase() === current.path.toLowerCase()) return true;
		log.debug(`Restore target for project ${projectId}: ${targetPath} (archive path ${current.path})`);

		const file = this.app.vault.getAbstractFileByPath(current.path);
		if (!(file instanceof TFile)) return true;

		// A file already exists at the target. Ask the user how to resolve the
		// conflict instead of silently leaving the archived file behind.
		if (this.app.vault.getAbstractFileByPath(targetPath)) {
			if (!promptOnConflict) {
				log.debug(`Skipping restore of ${current.path}: ${targetPath} still exists`);
				return false;
			}

			if (!this.folderSyncService || !project) {
				log.warn(`Cannot restore archived list file ${current.path}: ${targetPath} already exists`);
				new Notice(`Could not restore ${current.path}: ${targetPath} already exists.`);
				return false;
			}

			log.debug(`Restore conflict for ${projectId}: ${targetPath} already exists; asking user`);
			const action = await this.folderSyncService.resolveFileLocationConflict(current.path, targetPath, project);
			if (action === 'skip') {
				// Keep the archived file associated with its list so it can be
				// recognized on the next attempt.
				await upsertFile(current.path, projectId);
				log.debug(`User skipped restoring archived list file ${current.path}`);
				return false;
			}

			await this.cleanupStaleProjectFileRecords(projectId, targetPath);
			log.debug(`Restored archived list file ${current.path} to ${targetPath} (conflict action: ${action})`);
			return true;
		}

		const parentPath = targetPath.includes('/') ? targetPath.substring(0, targetPath.lastIndexOf('/')) : '';
		await this.ensureFolderExists(parentPath);

		try {
			await this.app.fileManager.renameFile(file, targetPath);
			const fms = this.plugin.fileMetadataService as FileMetadataService | undefined;
			await fms?.updateFilePath?.(current.path, targetPath);
			await this.cleanupStaleProjectFileRecords(projectId, targetPath);
			log.debug(`Restored archived list file ${current.path} to ${targetPath}`);
			return true;
		} catch (e) {
			log.error('Failed to restore archived list file:', e);
			return false;
		}
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		if (!folderPath) return;
		let normalized = folderPath.replace(/\\/g, '/');
		while (normalized.startsWith('/')) normalized = normalized.substring(1);
		while (normalized.endsWith('/')) normalized = normalized.substring(0, normalized.length - 1);
		if (!normalized) return;

		const parts = normalized.split('/').filter(Boolean);
		let current = '';
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(current);
			if (!existing) {
				try {
					await this.app.vault.createFolder(current);
				} catch (e) {
					log.debug(`Could not create folder ${current}:`, e);
				}
			}
		}
	}

	/**
	 * Remove the markdown lines of the given task records from whichever vault
	 * files they are currently attached to.
	 */
	private async removeTaskLines(tasks: Array<{ file?: string; task: ITask }>): Promise<void> {
		if (tasks.length === 0) return;
		const fileOperation = this.plugin.fileOperation;
		if (!fileOperation?.deleteTasksFromSpecificFile) return;

		const byFile = new Map<string, ITask[]>();
		for (const lt of tasks) {
			if (!lt.file) continue;
			const list = byFile.get(lt.file) ?? [];
			list.push(lt.task);
			byFile.set(lt.file, list);
		}

		for (const [path, fileTasks] of byFile) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) continue;
			try {
				await fileOperation.deleteTasksFromSpecificFile(file, fileTasks, false);
				log.debug(`Removed ${fileTasks.length} task line(s) from ${path}`);
			} catch (e) {
				log.error(`Failed to remove task lines from ${path}:`, e);
			}
		}
	}

	private async applyAction(projectId: string, action: ListLifecycleAction, filePath?: string): Promise<void> {
		const fms = this.plugin.fileMetadataService as FileMetadataService | undefined;

		switch (action.type) {
			case 'keep': {
				// Keep file, stop syncing tasks from this list
				await updateProjectState(projectId, { syncPaused: true });
				new Notice(`Stopped syncing list ${projectId}`);
				break;
			}
			case 'stop': {
				await updateProjectState(projectId, { syncPaused: true });
				new Notice(`Paused sync for list ${projectId}`);
				break;
			}
			case 'move': {
				if (!filePath) break;
				const file = this.app.vault.getAbstractFileByPath(filePath);
				if (!(file instanceof TFile)) break;
				const folder = action.folder || getSettings().archivedListsFolder || 'Archived';
				await this.ensureFolderExists(folder);
				const targetPath = folder.endsWith('/') ? `${folder}${file.name}` : `${folder}/${file.name}`;
				try {
					await this.app.fileManager.renameFile(file, targetPath);
					await fms?.updateFilePath?.(filePath, targetPath);
					await this.cleanupStaleProjectFileRecords(projectId, targetPath);
					await updateProjectState(projectId, {
						syncPaused: true,
						archived: true,
						archivedFromPath: filePath,
					});
					new Notice(`Moved ${file.name} to ${folder}`);
				} catch (e) {
					log.error('Failed to move archived list file:', e);
				}
				break;
			}
			case 'trash': {
				if (filePath) {
					const file = this.app.vault.getAbstractFileByPath(filePath);
					if (file instanceof TFile) {
						try {
							await this.app.fileManager.trashFile(file);
						} catch (e) {
							log.error('Failed to trash list file:', e);
						}
					}
					// clear task associations
					if (fms?.deleteFileMetadata) {
						await fms.deleteFileMetadata(filePath);
					} else {
						await deleteFile(filePath);
					}
				}
				// remove project from cache and clean DB entries
				await deleteProject(projectId);
				await this.cleanupStaleProjectFileRecords(projectId, '');
				// Remove tasks belonging to this project (mark deleted).
				// `task.projectId` is not an indexed key path, so `where()` throws
				// a Dexie SchemaError; filter in memory instead.
				try {
					const tasks = await db.tasks.toArray();
					const projectTasks = tasks.filter(lt => lt.task?.projectId === projectId);
					// Lines may already have been re-homed to another file by an
					// earlier, failed cleanup. Remove them from wherever they are.
					await this.removeTaskLines(projectTasks.filter(lt => !!lt.file && lt.file !== filePath));
					for (const lt of projectTasks) {
						await db.tasks.update(lt.localId, { deleted: true, updatedAt: Date.now(), file: '' });
					}
					if (projectTasks.length > 0) {
						log.debug(`Marked ${projectTasks.length} task(s) from deleted list ${projectId} as deleted`);
					}
				} catch (e) {
					log.error('Error cleaning tasks for deleted list:', e);
				}
				new Notice('Deleted list removed from vault and database');
				break;
			}
		}
	}
}
