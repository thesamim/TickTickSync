import TickTickSync from '@/main';
import { Tick } from '@/api';
import { getDefaultFolder, getSettings, updateSettings } from '@/settings';
import { doWithLock } from '@/utils/locks';
import { SyncMan } from '@/services/syncModule';
import { Editor, type MarkdownFileInfo, type MarkdownView, Notice, TFile } from 'obsidian';
import { FileOperation } from '@/fileOperation';
import { NewFileMap } from '@/services/NewFileMap';
//Logging
import log from '@/utils/logger';
import { FoundDuplicateTasksModal } from '@/modals/FoundDuplicateTasksModal';
import { CleanupDatabaseModal } from '@/modals/CleanupDatabaseModal';
import { TaskDeletionModal, type DeletionItem } from '@/modals/TaskDeletionModal';
import { OrphanTaskModal, type OrphanItem } from '@/modals/OrphanTaskModal';
import type { PendingTickTickDeletion } from '@/services/TaskModificationDetector';
import type { ITask } from '@/api/types/Task';
import { getTick } from '@/api/tick_singleton_factory'
import { syncTickTickWithDexie } from '@/sync/sync';
import { db, initDB } from "@/db/dexie";
import { getAllProjects, getProjectById, upsertProjects, getLocalProjectById, updateProjectState, isProjectArchived } from '@/db/projects';
import { loadTasksFromCache } from "@/db/tasks";
import { getAllFiles, getFile, upsertFile } from "@/db/files";
import type { IProject } from '@/api/types/Project';

const LOCK_TASKS = 'LOCK_TASKS';


//TODO: encapsulate all api and cache
export class TickTickService {
	initialized: boolean = false;
	plugin: TickTickSync;
	tickTickSync!: SyncMan;
	api?: Tick;
	fileOperation?: FileOperation;

	constructor(plugin: TickTickSync) {
		this.plugin = plugin;
	}

	initialize(): boolean {
		try {
			const token = getSettings().token;
			if (!token) {
				log.debug('Please login from settings.');
				return false;
			}
			if (getSettings().inboxID.length === 0) {
				log.warn('Something is wrong with your inbox ID.');
				//TODO re login or ask user?
			}

			this.api = getTick({
				baseUrl: getSettings().baseURL,
				token: token,
				checkPoint: getSettings().checkPoint
			});
			//initialize file operation
			this.fileOperation = new FileOperation(this.plugin.app, this.plugin);
			this.tickTickSync = new SyncMan(this.plugin.app, this.plugin);
			this.initialized = true;
			return true;
		} catch (error) {
			log.error('Error on initialization: ', error);
		}
		return false;
	}

	backup() {
		void this.tickTickSync?.backupTickTickAllResources();
	}

	//MB can be static
	async login(baseUrl: string, username: string, password: string):
		Promise<{ inboxId: string; token: string } | null> {
		try {
			const api = getTick({
				username: username,
				password: password,
				baseUrl: baseUrl,
				token: '',
				checkPoint: 0
			});
			//try login
			const result = await api.login();
			let error: { operation: string, statusCode: string, errorMessage: string };
			if (!result) {
				error = api.lastError as { operation: string; statusCode: string; errorMessage: string; };
				const errorString = 'Login Failed. ' + JSON.stringify(error.errorMessage, null, 4);
				new Notice(errorString, 5000);
				log.error("Login Fail!: ", errorString);
				throw new Error(error.errorMessage);
			}
			const defaultProjectId = getSettings().defaultProjectId;
			const defaultProjectName = getSettings().defaultProjectName;
			if (!defaultProjectId || defaultProjectId == '' || (defaultProjectName == "Inbox" && (defaultProjectId != result.inboxId))) {
				//no default project id or blank default project id or (default project is inbox, but the ID is different.
				updateSettings({defaultProjectId: result.inboxId});
			}
			//reset the checkpoint so next time they get ALL the tasks.
			updateSettings({checkPoint: 0});
			await this.plugin.saveSettings();
			return result;
		} catch (error) {
			log.error('Error on login: ', error);
		}
		return null;
	}

	async synchronization(fullSync: boolean = false) {
		const startTime = performance.now();
		try {

			log.debug(`TickTick scheduled synchronization task started at ${new Date().toLocaleString()}`);
			// NEW: Use TaskCache
			await this.plugin.taskCache?.fill();

			await doWithLock(LOCK_TASKS, async () => {
				if (this.plugin.tickTickRestAPI) {
					const projects = await this.saveProjectsToCache();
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
							log.debug(`TT Folder move detected. Moving all project files to new location.`)
							await this.reorganizeFilesToFolders();
						}
					}

					// Ensure all vault files are registered in Files metadata
					await this.ensureVaultFilesRegistered();
					await syncTickTickWithDexie(this.plugin.tickTickRestAPI, fullSync);
					//NEW: Use VaultSyncCoordinator
					await this.plugin.vaultSyncCoordinator.syncVaultWithDatabase();
				}
			});
			await this.syncFiles(false);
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

	/**
	 * Remove ghost file records for a project when the same project already has
	 * a real file on disk. Leftover records make the plugin restore files to
	 * the wrong place or recreate empty duplicates.
	 */
	private async cleanupGhostProjectFileRecords(): Promise<void> {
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
				await this.plugin.fileMetadataService?.deleteFileMetadata(record.path);
			}
		}
	}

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
	private async registerNewVaultFile(file: TFile, allProjects: IProject[]): Promise<void> {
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

	async saveProjectsToCache(): Promise<IProject[] | undefined> {
		await initDB();
		let projects = await this.api?.getProjects();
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
			const groups = await this.api?.getProjectGroups();
			if (groups && groups.length > 0) {
				await db.projectGroups.clear();
				await db.projectGroups.bulkPut(groups.map(g => ({ id: g.id, group: g })));
			}
			// Also fetch tags and cache them
			const tags = await this.api?.getTags();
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

	async deletedTaskCheck(filePath: string | null) {
		return await doWithLock(LOCK_TASKS, async () => {
			//NEW: Use TaskDeletionHandler
			await this.plugin.taskDeletionHandler.checkFileForDeletedTasks(filePath);
		});
	}

	async deletedFileCheck(filePath: string): Promise<boolean> {
		//NEW: Use FileTaskQueries
		const hasTasks = await this.plugin.fileTaskQueries.fileHasTasks(filePath);
		if (!hasTasks) {
			return false;
		}

		await doWithLock(LOCK_TASKS, async () => {
			//NEW: Use TaskDeletionHandler
			await this.plugin.taskDeletionHandler.handleFileDeleted(filePath);
		});
		return true;
	}

	async renamedFileCheck(filePath: string, oldPath: string): Promise<boolean> {
		//NEW: Use FileTaskQueries
		const hasTasks = await this.plugin.fileTaskQueries.fileHasTasks(oldPath);
		const hasDefaultProjectId = await this.plugin.fileTaskQueries.filepathHasDefaultProjectID(oldPath);

		// Only process rename if file has tasks OR has a default project ID
		if (!hasTasks && !hasDefaultProjectId) {
			return false;
		}

		await doWithLock(LOCK_TASKS, async () => {
			// Check if file was moved between folders (project groups), or got renamed.
			const groupChange = await this.plugin.folderSyncService?.detectProjectGroupChange(oldPath, filePath);

			if (groupChange?.changed) {
				log.info(`File moved or renamed, updating tasks`);
				//TODO: IS this the right place to do this?
				if (groupChange.newGroupId) {
					log.debug("group move ", groupChange)
					const project = await getProjectById(groupChange.newProjectId!);
					if (!project) {
						log.error("No project found for ID: ", groupChange.newProjectId)
						return false;
					}
					if (project) {
						project.groupId = groupChange.newGroupId
						project.name = groupChange.newProjectName ?? ''
						await this.plugin.tickTickRestAPI?.updateProject(project)
						const aProjects: IProject[] = [];
						aProjects.push(project);
						await upsertProjects(aProjects)
					}
				}

				// Get all tasks in this file
				const tasks = await this.plugin.fileTaskQueries.getTasksInFile(oldPath);

				// Move each task to the new project
				for (const currentTask of tasks) {
					try {
						const task = await this.plugin.taskRepository.loadTaskById(currentTask.taskId);
						const newProjectId = groupChange.newProjectId;
						if (task && newProjectId && task.projectId !== newProjectId) {
							// Update project in TickTick
							await this.plugin.tickTickRestAPI?.moveTaskProject(
								task,
								task.projectId,
								newProjectId
							);

							// Update local cache
							task.projectId = newProjectId;
							await this.plugin.taskRepository.upsertTask(task, filePath, Date.now());

							log.debug(`Moved task ${task.id} to project ${groupChange.newProjectId}`);
						}
					} catch (error) {
						log.error(`Error moving task ${currentTask.taskId} to new project:`, error);
					}
				}

				new Notice(`File moved to different project group. ${tasks.length} task(s) updated.`);
			}

			//NEW: Use TaskOperationsService
			await this.plugin.taskOperationsService.updateTaskContentForFile(filePath);
			await this.plugin.fileMetadataService.updateFilePath(oldPath, filePath);
		});
		return true;
	}

	async fullTextNewTaskCheck(filepath: string) {
		await doWithLock(LOCK_TASKS, async () => {
			//NEW: Use TaskModificationDetector
			await this.plugin.taskModificationDetector.checkFileForNewTasks(filepath);
		});
	}

	async lineNewContentTaskCheck(editor: Editor, info: MarkdownView | MarkdownFileInfo) {
		return await doWithLock(LOCK_TASKS, async () => {
			//NEW: Use TaskModificationDetector
			await this.plugin.taskModificationDetector.checkLineForNewTask(editor, info);
		});
	}

	async lineModifiedTaskCheck(filepath: string, lastLineText: string, lastLine: number): Promise<boolean> {
		return await doWithLock(LOCK_TASKS, async () => {
			const file = this.plugin.app.vault.getAbstractFileByPath(filepath);
			if (!(file instanceof TFile)) { return false; }
			const fileMap = new NewFileMap(this.plugin.app, this.plugin, file);
			await fileMap.init();
			//NEW: Use TaskModificationDetector
			return await this.plugin.taskModificationDetector.checkLineForModifications(filepath, lastLineText, lastLine, fileMap);
		});
	}


	/*
	 * called only from settings tab
	 */

	async checkDataBase() {
		const vault = this.plugin.app.vault;
		const markdownFiles = vault.getMarkdownFiles();
		const allProjects = await this.getProjects();
		await this.cleanupGhostProjectFileRecords();
		const dbFiles = await getAllFiles();

		log.debug(`Checking database for ${markdownFiles.length} markdown files and ${dbFiles.length} DB entries.`);

		const tasksToDelete: { filepath: string, taskId: string, title: string }[] = [];
		const tasksToResolve: { filepath: string, taskId: string, title: string, projectId: string, task: ITask, inFile: boolean }[] = [];
		const deletedFiles: string[] = [];
		const allLocalIds = new Set<string>();

		await doWithLock(LOCK_TASKS, async () => {
			// 0. Fetch fresh project groups and verify file locations against projects/groups
			{
				const freshGroups = await this.api?.getProjectGroups();
				if (freshGroups && freshGroups.length > 0) {
					await db.projectGroups.clear();
					await db.projectGroups.bulkPut(freshGroups.map(g => ({ id: g.id, group: g })));
					log.debug(`Cached ${freshGroups.length} project groups from API`);
				}
			}
			if (getSettings().keepProjectFolders && this.plugin.folderSyncService) {
				const basePath = getDefaultFolder();
				// Never drag archived/deleted/paused list files out of the
				// archive folder during a database check.
				const localProjectRecords = await db.projects.toArray();
				const frozenProjectIds = new Set(
					localProjectRecords
						.filter(lp => lp.archived || lp.deleted || lp.syncPaused || lp.userPaused)
						.map(lp => lp.id)
				);
				let movedCount = 0;
				for (const file of markdownFiles) {
					const dbFile = await getFile(file.path);
					if (!dbFile?.defaultProjectId) continue;
					if (dbFile.managedByPlugin === false) continue;
					if (frozenProjectIds.has(dbFile.defaultProjectId)) continue;

					const project = allProjects.find(p => p.id === dbFile.defaultProjectId);
					if (!project) continue;

					const expectedFolderPath = await this.plugin.folderSyncService.getFolderPathForProject(project.id);
					const expectedPath = await this.plugin.folderSyncService.getFilePathForProject(project.id, project.name);

					// If group lookup failed (expected == base path) and file is in a subfolder,
					// we can't determine the correct location — skip to avoid pulling files to root
					const fileFolder = file.path.contains('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : '';
					if (expectedFolderPath === basePath && fileFolder !== basePath) {
						log.debug(`[checkDB] Skipping ${file.path}: cannot determine project group for ${project.id}`);
						continue;
					}

					if (file.path !== expectedPath) {
						log.debug(`[checkDB] Moving file ${file.path} to ${expectedPath}`);
						const result = await this.plugin.folderSyncService.moveFileToProjectFolder(
							file.path, expectedFolderPath, file.name
						);
						if (result) movedCount++;
					}
				}
				if (movedCount > 0) {
					log.info(`[checkDB] Reorganized ${movedCount} file(s) to match project group structure`);
				}
			}

			// 1. Handle files that were moved/renamed (have tasks but wrong path in DB)
			for (const dbFile of dbFiles) {
				const vaultFile = vault.getAbstractFileByPath(dbFile.path);
				if (!vaultFile || !(vaultFile instanceof TFile)) {
					const metadata = await this.plugin.fileMetadataService.getFileMetadata(dbFile.path);
					if (metadata && metadata.TickTickTasks && metadata.TickTickTasks.length > 0) {
						const task1 = metadata.TickTickTasks[0];
						const searchResult = await this.fileOperation?.searchFilepathsByTaskidInVault(task1.taskId);
						if (searchResult) {
							log.debug(`File ${dbFile.path} moved to ${searchResult}. Updating DB.`);
							await this.plugin.fileMetadataService.updateFilePath(dbFile.path, searchResult);
							continue;
						}
					}
					log.debug(`Found DB entry for non-existent file: ${dbFile.path}`);
					deletedFiles.push(dbFile.path);
				}
			}

			// 2. Ensure all vault files are in DB and match with projects if possible
			for (const file of markdownFiles) {
				const dbFile = await getFile(file.path);
				if (!dbFile) {
					await this.registerNewVaultFile(file, allProjects);
				} else if (dbFile.managedByPlugin === false) {
					// The user explicitly placed this file in a folder, so its
					// project mapping is authoritative. The basename may not
					// match the list name exactly (sanitized characters), and
					// re-deriving it here would clear the mapping.
					log.debug(`[checkDB] Skipping ${file.path}: user-managed file keeps its project mapping`);
				} else {
					const fileName = file.basename;
					const matchingProject = allProjects.find(p => p.name === fileName);
					if (matchingProject?.id != dbFile.defaultProjectId) {
						log.debug(`Project mismatch  DB entry: ${file.path} -> ${matchingProject?.id} vs ${dbFile.defaultProjectId}`);
						await upsertFile(file.path, matchingProject?.id);
					}
				}
			}

			// 3. Consistency check for tasks and missed tasks
			const metadatas = await this.plugin.fileMetadataService?.getAllFileMetadata();
			if (!metadatas) return;

			for (const filepath in metadatas) {
				const value = metadatas[filepath];
				const obsidianURL = this.plugin.taskParser.getObsidianUrlFromFilepath(filepath);

				const file = vault.getAbstractFileByPath(filepath);
				if (!(file instanceof TFile)) {
					log.debug(`[checkDB] SKIP file ${filepath} — not a valid TFile`);
					continue;
				}

			const fileMap = new NewFileMap(this.plugin.app, this.plugin, file);
				await fileMap.init();
				
				// We check tasks actually in the file and tasks the DB thinks are in the file
				const dbTaskIds = value.TickTickTasks.map(t => t.taskId);
				const physicalTaskIds = fileMap.getTasks();
				log.debug(`[checkDB] File ${filepath}: dbTaskIds=${dbTaskIds.length}, physicalTaskIds=${physicalTaskIds.length}, allTaskIds=${Array.from(new Set([...dbTaskIds, ...physicalTaskIds])).length}`);
				//NEW: Use FileTaskQueries for duplicate detection
				const duplicates = await this.plugin.fileTaskQueries.findDuplicateTasks() as unknown as Array<{ taskId: string }>;
				if (duplicates.length > 0) {
					log.warn(`Found ${duplicates.length} duplicate tasks in ${filepath}:`, duplicates.map(d => d.taskId));
				}
				const allTaskIds = Array.from(new Set([...dbTaskIds, ...physicalTaskIds]));
				for (const id of allTaskIds) allLocalIds.add(id);

				// Track whether any task in this file needs an Obsidian URL update
				let needsUrlUpdate = false;

			for (const taskId of allTaskIds) {
				log.debug(`[checkDB] Processing task ${taskId} in file ${filepath} (inDB=${dbTaskIds.includes(taskId)}, inFile=${physicalTaskIds.includes(taskId)})`);

				// Skip tasks without #ticktick tag
				if (!dbTaskIds.includes(taskId) && physicalTaskIds.includes(taskId)) {
					const taskLine = fileMap.getTaskRecord(taskId).task;
					if (!this.plugin.taskParser?.hasTickTickTag(taskLine)) {
						log.debug(`[checkDB] SKIP task ${taskId} — no #ticktick tag on line: "${taskLine}"`);
						continue;
					}
				}

				const localTask = await this.plugin.taskRepository.loadLocalTaskById(taskId);
				let taskObject = localTask?.task;

				log.debug(`[checkDB] task ${taskId}: localTask exists=${!!localTask}, taskObject exists=${!!taskObject}, localTask.deleted=${localTask?.deleted}, taskObject.deleted=${taskObject?.deleted}`);

				const inFile = physicalTaskIds.includes(taskId);

				// If the task is locally deleted, data is missing, or absent from the file, verify with TickTick
				if (!taskObject || localTask?.deleted === true || taskObject?.deleted === 1 || !inFile) {
					log.debug(`[checkDB] ENTER TickTick check for ${taskId}: reason=!taskObj=${!taskObject}, localDel=${localTask?.deleted === true}, objDel=${taskObject?.deleted === 1}, inFile=${inFile}`);
					try {
						const tickTickTask = await this.plugin.tickTickRestAPI?.getTaskById(taskId);
						if (tickTickTask && tickTickTask.deleted !== 1) {
							// getTaskById may not return parentId; supplement from local DB if needed
							if (!tickTickTask.parentId && taskObject?.parentId) {
								tickTickTask.parentId = taskObject.parentId;
							}
							// Task is alive on TickTick — treat as orphan and let user decide
							log.debug(`[checkDB] ORPHAN task ${taskId} — alive on TickTick (title="${tickTickTask.title}", projectId=${tickTickTask.projectId}), adding to resolve list`);
							tasksToResolve.push({
								filepath,
								taskId: taskId,
								title: tickTickTask.title || taskId,
								projectId: tickTickTask.projectId,
								task: tickTickTask,
								inFile
							});
							continue;
						} else if (tickTickTask && tickTickTask.deleted === 1) {
							// Deleted on TickTick too
							log.debug(`[checkDB] DELETE task ${taskId} — also deleted in TickTick (title="${tickTickTask.title}")`);
							tasksToDelete.push({ filepath, taskId: taskId, title: tickTickTask.title || taskId });
							continue;
						}
						// tickTickTask was null/undefined — can't confirm with API
						log.debug(`[checkDB] NULL/UNDEFINED from TickTick API for ${taskId} — falling through to local-state check`);
					} catch (error) {
						if (error instanceof Error && error.message?.includes('404')) {
							log.debug(`[checkDB] DELETE task ${taskId} — 404 from TickTick API (task not found)`);
							tasksToDelete.push({ filepath, taskId: taskId, title: taskId });
							continue;
						}
						log.error(`[checkDB] Error loading task ${taskId} from API:`, error);
						continue;
					}
					// If locally marked as deleted, proceed with deletion
					if (localTask?.deleted === true || taskObject?.deleted === 1) {
						log.debug(`[checkDB] DELETE task ${taskId} — API returned null, but locally marked as deleted`);
						tasksToDelete.push({ filepath, taskId: taskId, title: taskObject?.title || taskId });
						continue;
					}
					// Otherwise silently skip (can't verify status with TickTick)
					log.debug(`[checkDB] SKIP task ${taskId} — API returned null, not locally marked as deleted`);
					continue;
				}

					if (localTask && (!localTask.lastVaultSync || localTask.lastVaultSync < localTask.updatedAt || !localTask.file)) {
						log.debug(`Cleaning up sync timestamps for task ${taskId} in ${filepath}`);
						await this.plugin.taskRepository.upsertTask(localTask.task, filepath, Date.now());
					}

					// Check if Obsidian URL needs updating in TickTick (defer the actual call to after the loop)
					if (taskObject) {
						const title = taskObject.title || '';
						if (!title.includes(obsidianURL)) {
							needsUrlUpdate = true;
						}
					}
				}

				// 3b. Update Obsidian URLs in TickTick — do ONCE per file, not once per task
				if (needsUrlUpdate) {
					try {
						await this.plugin.taskOperationsService.updateTaskContentForFile(filepath);
					} catch (error) {
						log.warn(`Error updating task content for ${filepath}:`, error);
					}
				}

				// 4. Scan for missed/unsynced tasks in the file — do ONCE per file
				try {
					log.debug(`Scanning file ${filepath}`);
					if (getSettings().taskLinksInObsidian === "taskLink") {
						await this.plugin.fileOperation?.addTickTickLinkToFile(filepath);
					}

					//NEW: Use TaskModificationDetector
					await this.plugin.taskModificationDetector.checkFileForNewTasks(filepath);
					await this.plugin.taskModificationDetector.checkFileForModifications(filepath);

				} catch (error) {
					log.error(`Error scanning file ${filepath}:`, error);
				}
			}
		});
		log.debug(`Finished checking database for ${markdownFiles.length} markdown files and ${dbFiles.length} DB entries.`);
		log.debug(`Found ${tasksToDelete.length} tasks to be deleted.`);
		log.debug(`Known local task IDs: ${allLocalIds.size}.`);

		// Offer to clean up DB entries for files that no longer exist in the vault
		if (deletedFiles.length > 0) {
			log.debug(`Found ${deletedFiles.length} DB entries for non-existent files.`);
			const cleanupModal = new CleanupDatabaseModal(this.plugin.app, deletedFiles);
			const shouldCleanup = await cleanupModal.showModal();
			if (shouldCleanup) {
				for (const filepath of deletedFiles) {
					log.debug(`Removing DB entry for non-existent file: ${filepath}`);
					await this.plugin.fileMetadataService.deleteFileMetadata(filepath);
				}
				new Notice(`Removed ${deletedFiles.length} non-existent file(s) from the database.`);
			}
		}

		// Scan TickTick for tasks that have no local reference at all
		try {
			const allTickTickData = (await this.plugin.tickTickRestAPI?.getAllTasks()) as unknown as { update: ITask[] } | undefined;
			const allTickTickTasks = (allTickTickData?.update || []) as Array<ITask & { taskId?: string }>;
			log.debug(`[checkDB] TickTick-wide scan: got ${allTickTickTasks.length} live tasks from API`);
			if (allTickTickTasks.length > 0) {
				const resolveIds = new Set(tasksToResolve.map(t => t.taskId));
				for (const ttTask of allTickTickTasks) {
					const ttId = ttTask.id || ttTask.taskId;
					if (!ttId) { log.debug(`[checkDB] TT-scan: skip task with no id`); continue; }
					if (ttTask.deleted === 1) { log.debug(`[checkDB] TT-scan: skip ${ttId} — deleted on TickTick`); continue; }
					if (allLocalIds.has(ttId)) { log.debug(`[checkDB] TT-scan: skip ${ttId} — already in local IDs`); continue; }
					if (resolveIds.has(ttId)) { log.debug(`[checkDB] TT-scan: skip ${ttId} — already in resolve list`); continue; }
					const filepath = await this.plugin.fileMetadataService?.getFilepathForProjectId(ttTask.projectId) || '';
					log.debug(`[checkDB] TT-scan: ORPHAN ${ttId} — no local reference (title="${ttTask.title}", projectId=${ttTask.projectId}, filepath="${filepath}")`);
					tasksToResolve.push({
						filepath,
						taskId: ttId,
						title: ttTask.title || ttId,
						projectId: ttTask.projectId,
						task: ttTask,
						inFile: false
					});
				}
				log.debug(`[checkDB] TickTick-wide scan complete: ${tasksToResolve.length} total orphaned tasks.`);
			}
		} catch (err) {
			log.error('Error scanning all TickTick tasks:', err);
		}

		if (tasksToResolve.length > 0) {
			log.debug(`[checkDB] Showing OrphanTaskModal for ${tasksToResolve.length} tasks: ${tasksToResolve.map(t => `${t.taskId} (${t.title})`).join(', ')}`);
			const orphanItems: OrphanItem[] = await Promise.all(tasksToResolve.map(async (t) => {
				let projectName: string | undefined;
				if (!t.filepath) {
					const project = t.projectId ? await db.projects.get(t.projectId) : undefined;
					projectName = project?.project?.name || 'Unknown Project';
				}
				return {
					title: this.plugin.taskParser.stripOBSUrl(t.title),
					filePath: t.filepath || undefined,
					projectName
				};
			}));
			const modal = new OrphanTaskModal(this.plugin.app, orphanItems);
			const action = await modal.showModal();
			log.debug(`[checkDB] User chose action "${action}" for orphaned tasks`);
			if (action === 'add') {
				await doWithLock(LOCK_TASKS, async () => {
					for (const t of tasksToResolve) {
						const targetFilepath = t.filepath || (await this.plugin.fileMetadataService?.getFilepathForProjectId(t.projectId)) || '';
						await this.plugin.taskRepository.upsertTask(t.task, targetFilepath, Date.now());
						if (!t.inFile && targetFilepath) {
							try {
								await this.plugin.fileOperation?.synchronizeToVault(targetFilepath, [t.task], false);
							} catch (err) {
								log.warn(`Could not add task ${t.taskId} to file ${t.filepath}:`, err);
							}
						}
					}
				});
				new Notice(`Added ${tasksToResolve.length} orphaned task(s) to vault and database.`);
			} else if (action === 'delete') {
				await doWithLock(LOCK_TASKS, async () => {
					for (const t of tasksToResolve) {
						try {
							await this.plugin.tickTickRestAPI?.deleteTask(t.taskId, t.projectId);
							log.debug(`Deleted task ${t.taskId} from TickTick.`);
						} catch (err) {
							log.warn(`Failed to delete task ${t.taskId} from TickTick:`, err);
						}
						if (t.inFile && t.filepath) {
							const file = this.plugin.app.vault.getAbstractFileByPath(t.filepath);
							if (file instanceof TFile) {
								await this.plugin.fileOperation?.deleteTasksFromSpecificFile(file, [{ id: t.taskId } as ITask], false);
							}
						}
						if (t.filepath) {
							await this.plugin.fileMetadataService?.removeTaskFromFile(t.filepath, t.taskId);
						}
					}
				});
				new Notice(`Deleted ${tasksToResolve.length} orphaned task(s) from TickTick.`);
			}
		}

		if (tasksToDelete.length > 0) {
			log.debug(`[checkDB] Showing TaskDeletionModal for ${tasksToDelete.length} tasks: ${tasksToDelete.map(t => `${t.taskId} (${t.title})`).join(', ')}`);
			const items = tasksToDelete.map(t => ({
				title: this.plugin.taskParser.stripOBSUrl(t.title),
				filePath: t.filepath
			}));
			const modal = new TaskDeletionModal(this.plugin.app, items, 'they are deleted in TickTick or marked as deleted in the database.', (result) => { });
			const confirmed = await modal.showModal();
			log.debug(`[checkDB] User confirmed deletion: ${confirmed}`);
			if (confirmed) {
				await doWithLock(LOCK_TASKS, async () => {
					const byFile: Record<string, Set<string>> = {};
					for (const t of tasksToDelete) {
						if (!byFile[t.filepath]) byFile[t.filepath] = new Set();
						byFile[t.filepath].add(t.taskId);
					}
					for (const [path, taskIdSet] of Object.entries(byFile)) {
						const taskIds = Array.from(taskIdSet);
						const file = this.plugin.app.vault.getAbstractFileByPath(path);
						if (file instanceof TFile) {
							log.debug(`Deleting ${taskIds.length} tasks from ${path}`);
							await this.plugin.fileOperation?.deleteTasksFromSpecificFile(file, taskIds.map(id => ({ id } as ITask)), false);
						}
						for (const taskId of taskIds) {
							await this.plugin.fileMetadataService?.removeTaskFromFile(path, taskId);
						}
					}
				});
			}
		}

		await this.plugin.saveSettings();
		new Notice(`Database check completed.`);
		log.debug('Done checking data.');
	}

	/*

	 */

	async reorganizeFilesToFolders(): Promise<number> {
		if (!this.plugin.folderMigrationService) {
			throw new Error('FolderMigrationService is not initialized');
		}
		return await this.plugin.folderMigrationService.reorganizeFilesToFolders();
	}

	async closeTask(taskId: string) {
		//NEW: Use TaskOperationsService
		await this.plugin.taskOperationsService.closeTask(taskId);
	}

	async openTask(taskId: string): Promise<void> {
		//NEW: Use TaskOperationsService
		await this.plugin.taskOperationsService.reopenTask(taskId);
	}

	async abandonTask(taskId: string): Promise<void> {
		await this.plugin.taskOperationsService.abandonTask(taskId);
	}

	// private async syncTickTickToObsidian(): Promise<boolean> {
	// 	return this.tickTickSync.syncTickTickToObsidian();
	// }

	/**
	 * @param bForceUpdate
	 */
	async syncFiles(bForceUpdate: boolean) {
		// Remove ghost records left behind by stale vault caches before the
		// duplicate and missing-file checks see them.
		await this.cleanupGhostProjectFileRecords();
		const filesToSync = await this.plugin.fileMetadataService?.getAllFileMetadata();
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
				this.plugin.fileMetadataService?.checkForDuplicates(newFilesToSync),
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
				newFilesToSync = await this.plugin.fileMetadataService?.getAllFileMetadata();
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
					await this.plugin.fileMetadataService?.deleteFileMetadata(fileKey);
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
					await this.plugin.fileMetadataService?.deleteFileMetadata(fileKey);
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
						await this.tickTickSync?.forceUpdates(fileKey);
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
