import '@/static/styles.css';

import { type Editor, type MarkdownFileInfo, MarkdownView, Notice, Plugin } from 'obsidian';

//settings
import { DEFAULT_SETTINGS, getSettings, mergeDeviceLists, updateSettings } from './settings';

import { TickTickService } from '@/services';
//TickTick api
import { TickTickRestAPI } from '@/services/TicktickRestAPI';
//task parser
import { TaskParser } from './taskParser';
//cache task read and write
//file operation
import { FileOperation } from './fileOperation';

//import modals
import { SetDefaultProjectForFileModal } from './modals/DefaultProjectModal';
import { LatestChangesModal } from './modals/LatestChangesModal';
import { CleanupDeletedTasksModal } from './modals/CleanupDeletedTasksModal';
import { RecoverDeletedTasksModal } from './modals/RecoverDeletedTasksModal';

//import utils
import { isOlder } from './utils/version';
import { NOTABLE_CHANGES } from './notable-changes';
import { TickTickSyncSettingTab } from './ui/settings';
import { MarkdownProcessor } from '@/query/MarkdownProcessor';
import store from '@/store';
import { DateMan } from '@/dateMan';
import { NewFileMap } from '@/services/NewFileMap';
import { TASK_STATUS, VAULT_ONLY_OPEN_CHECKBOX, getTaskStatusFromLineText, statusAfterCheckboxClick } from '@/taskStatus';

//logging
import log from '@/utils/logger';

//database
import { initDB } from '@/db/dexie';
import { migrateFromDataJson } from '@/db/migrations';
import type { DeviceInfo } from '@/db/schema';

//NEW: Repository layer
import { TaskRepository } from '@/repositories/TaskRepository';
import { FileTaskQueries } from '@/repositories/FileTaskQueries';
import { TaskCache } from '@/repositories/TaskCache';
import { ProjectGroupRepository } from '@/repositories/ProjectGroupRepository';

//NEW: Service layer
import { ProjectSyncService } from '@/services/ProjectSyncService';
import { EventHandlerService } from '@/services/EventHandlerService';
import { VaultSyncCoordinator } from '@/services/VaultSyncCoordinator';
import type { ListLifecycleService } from '@/services/ListLifecycleService';
import { TaskModificationDetector } from '@/services/TaskModificationDetector';
import { TaskDeletionHandler } from '@/services/TaskDeletionHandler';
import { TaskOperationsService } from '@/services/TaskOperationsService';
import { FolderSyncService } from '@/services/FolderSyncService';
import { FolderMigrationService } from '@/services/FolderMigrationService';
import { TagService } from '@/services/TagService';

export default class TickTickSync extends Plugin {

	readonly service: TickTickService = new TickTickService(this);
	readonly taskParser: TaskParser = new TaskParser(this.app, this);
	readonly fileOperation: FileOperation = new FileOperation(this.app, this);
	readonly dateMan: DateMan = new DateMan();
	readonly tagService: TagService = new TagService();

	readonly lastLines: Map<string, number> = new Map(); //lastLine object {path:line} is saved in lastLines map

	//NEW: Repository layer
	taskRepository!: TaskRepository;
	fileTaskQueries!: FileTaskQueries;
	taskCache!: TaskCache;
	projectGroupRepository!: ProjectGroupRepository;

	//NEW: Service layer
	projectSyncService!: ProjectSyncService;
	eventHandlerService!: EventHandlerService;
	vaultSyncCoordinator!: VaultSyncCoordinator;
	taskModificationDetector!: TaskModificationDetector;
	taskDeletionHandler!: TaskDeletionHandler;
	taskOperationsService!: TaskOperationsService;
	folderSyncService!: FolderSyncService;
	folderMigrationService!: FolderMigrationService;
	listLifecycleService!: ListLifecycleService;

	tickTickRestAPI?: TickTickRestAPI;
	statusBar?: HTMLElement;
	private syncIntervalId?: number;
	private markdownProcessor?: MarkdownProcessor;
	private unloaded = false;

	async onload() {
		this.app.workspace.onLayoutReady(async () => {
			if (this.unloaded) return;
			await this.waitForObsidianSync();
			if (this.unloaded) return;
			await this.pluginLoad();
		});
	}

	/**
	 * If Obsidian Sync is installed and enabled, wait until it finishes
	 * syncing before proceeding with plugin initialization.
	 */
	private async waitForObsidianSync(): Promise<void> {
		type SyncService = {
			isSyncing?: () => boolean;
			on?: (event: string, handler: () => void) => unknown;
			off?: (ref: unknown) => void;
			offref?: (ref: unknown) => void;
			syncing?: boolean;
		};
		const app = this.app as unknown as {
			internalPlugins: { getPluginById(id: string): { enabled: boolean; instance?: unknown } | undefined };
			sync?: SyncService;
		};
		const internalPlugins = app.internalPlugins;
		if (!internalPlugins) return;

		const syncPlugin = internalPlugins.getPluginById('sync');
		if (!syncPlugin?.enabled) return;

		const syncService = app.sync ?? syncPlugin.instance as SyncService | undefined;
		if (!syncService) return;

		log.debug('Obsidian Sync detected, waiting for sync to complete...');

		return new Promise<void>((resolve) => {
			const isSyncing = (): boolean => {
				try {
					const fn = syncService.isSyncing;
					return typeof fn === 'function' ? fn() : (fn ?? syncService.syncing ?? false);
				} catch {
					return false;
				}
			};

			if (!isSyncing()) {
				log.debug('Obsidian Sync already idle, proceeding.');
				resolve();
				return;
			}

			let done = false;
			let pollId: number | undefined;
			let detachStatusListener = () => {};
			const finish = () => {
				if (done) return;
				done = true;
				if (pollId !== undefined) window.clearInterval(pollId);
				detachStatusListener();
				resolve();
			};

			// registerInterval ensures the poll stops even if the plugin unloads
			// while Obsidian Sync is still running.
			pollId = this.registerInterval(
				window.setInterval(() => {
					if (this.unloaded || !isSyncing()) {
						log.debug('Obsidian Sync finished, proceeding.');
						finish();
					}
				}, 500)
			);

			try {
				if (typeof syncService.on === 'function') {
					const ref = syncService.on('status-change', () => {
						if (!isSyncing()) finish();
					});
					const off = syncService.off ?? syncService.offref;
					if (typeof off === 'function') {
						detachStatusListener = () => off.call(syncService, ref);
					}
				}
			} catch {
				// event listener not available, polling alone is fine
			}
		});
	}

	reloadInterval() {
		if (this.syncIntervalId) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = undefined;
		}
		const timeout = getSettings().automaticSynchronizationInterval * 1000;
		if (timeout === 0) {
			return;
		}
		this.syncIntervalId = this.registerInterval(
			window.setInterval(() => { void this.scheduledSynchronization(); }, timeout)
		);
	}

	// Configure logging.
	// reloadLogging() {
	// 	const options: LogOptions = {
	// 		minLevels: {
	// 			'': getSettings().logLevel,
	// 			ticktick: getSettings().logLevel
	// 		}
	// 	};
	// 	logging.configure(options);
	// }

	onunload() {
		this.unloaded = true;
		super.onunload();
		// registerInterval handles cleanup of syncIntervalId automatically
		//NEW: Cleanup event handler
		this.eventHandlerService?.cleanup();
		//NEW: Clear cache
		this.taskCache?.clear();
		log.debug(`TickTickSync unloaded!`);
	}

	async loadSettings() {
		try {
			let data = await this.loadData() as Record<string, unknown> | null;
			if (!data) {
				data = { version: this.manifest.version };
				await this.saveData(data);
			}
			try {
				data = await this.migrateData(data);
			} catch (error) {
				log.error('Failed to migrate data:', error);
				return false; // Returning false indicates that the setting loading failed
			}
			if (data?.TickTickTasksData) {
				// Old data migration is handled by initDB
			}
			const settings = Object.assign({}, DEFAULT_SETTINGS, data);
			updateSettings(settings);
		} catch (error) {
			log.error('Failed to load data:( ' + String(error) + ')');
			return false; // Returning false indicates that the setting loading failed
		}
		return true; // Returning true indicates that the settings are loaded successfully
	}

	async saveSettings() {
		try {
			const inMemorySettings = getSettings();
			// Verify that the setting exists and is not empty
			if (inMemorySettings && Object.keys(inMemorySettings).length > 0) {
				const settingsToSave = { ...inMemorySettings };
				// Large data is now in Dexie only
				const saveData = settingsToSave as Record<string, unknown>;
				delete saveData.fileMetadata;
				delete saveData.TickTickTasksData;
				delete saveData.__migratedDBData;

				// Defensive merge: on-disk data.json may have been updated by
				// another device via Obsidian Sync. Merge devices so that entries
				// added by other instances are not lost.
				try {
					const onDiskData = await this.loadData() as Record<string, unknown> | null;
					if (onDiskData?.devices && Array.isArray(onDiskData.devices)) {
						const merged = mergeDeviceLists(
							onDiskData.devices as DeviceInfo[],
							settingsToSave.devices || []
						);
						settingsToSave.devices = merged;
						getSettings().devices = merged;
					}
				} catch (e) {
					log.warn('Could not read on-disk settings for device merge', e);
				}

				await this.saveData(settingsToSave);
			} else {
				log.warn('Settings are empty or invalid, not saving to avoid data loss.');
			}
		} catch (error) {
			//Print or handle errors
			log.error('Error saving settings:', error);
		}
	}

	// return true of false
	async initializePlugin(): Promise<boolean> {
		if (!getSettings().token) {
			new Notice(`Please login from settings.`);
			return false;
		}

		// Load Dexie first as it's the source of truth
		await initDB();

		//NEW: Initialize repositories
		this.taskRepository = new TaskRepository();
		this.fileTaskQueries = new FileTaskQueries();
		this.taskCache = new TaskCache();
		this.projectGroupRepository = new ProjectGroupRepository();

		//NEW: Initialize services
		this.projectSyncService = new ProjectSyncService(this.app, this);
		this.folderSyncService = new FolderSyncService(this.app, this, this.projectGroupRepository);
		this.projectSyncService.setFolderSyncService(this.folderSyncService);
		this.folderMigrationService = new FolderMigrationService(this.app, this.folderSyncService);
		this.vaultSyncCoordinator = new VaultSyncCoordinator(this.app, this, this.folderSyncService);
		this.taskModificationDetector = new TaskModificationDetector(this.app, this, this.folderSyncService);
		this.taskDeletionHandler = new TaskDeletionHandler(this.app, this);
		this.taskOperationsService = new TaskOperationsService(this.app, this);

		// List lifecycle (archived/deleted lists)
		this.listLifecycleService = new (await import('@/services/ListLifecycleService')).ListLifecycleService(this.app, this, this.folderSyncService);
		this.projectSyncService?.setFolderSyncService?.(this.folderSyncService);
		this.listLifecycleService.setFolderSyncService(this.folderSyncService);


		// Device ID and Label are now managed in the DB and loaded into memory during initDB
		// They are no longer stored in settings to prevent sync conflicts
		await this.tagService.loadFromDb();
		const isProjectsSaved = await this.saveProjectsToCache();
		if (!isProjectsSaved) {// invalid token or offline?
			this.tickTickRestAPI = undefined;
			new Notice(`TickTickSync plugin initialization failed, please check userid and password in settings.`);
			return false;
		}

		this.initializeModuleClass();
		//Create a backup folder to back up TickTick data
		try {
			//Back up all data before each startup
			if (!getSettings().skipBackup) {
				this.service.backup();
			}
		} catch (error) {
			log.error('error creating user data folder: ', error);
			new Notice(`Error creating user data folder`);
			return false;
		}
		//And now load the DB and sync it.
		await this.service.synchronization(true);

		await this.autoCleanupDeletedTasks();

		new Notice('TickTickSync loaded successfully.' + getSettings().skipBackup ? ' Skipping backup.' : 'TickTick data has been backed up.');
		return true;
	}

	initializeModuleClass() {
		// log.debug("initializeModuleClass")
		//initialize TickTick restapi
		if (!this.tickTickRestAPI) {
			// log.debug("API wasn't inited?")
			this.tickTickRestAPI = new TickTickRestAPI(this.app, this, null);
		}
	}

	async lineNumberCheck(): Promise<boolean> {
		const markDownView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!markDownView) {
			return false;
		}

		const cursor = markDownView?.editor.getCursor();
		const line = cursor?.line;
		//const lineText = view.editor.getLine(line)
		//log.debug(line)
		//const fileName = view.file?.name
		const file = markDownView?.app.workspace.activeEditor?.file;
		const fileName = file?.name;
		const filepath = file?.path;

		if (typeof this.lastLines === 'undefined' || typeof this.lastLines.get(fileName as string) === 'undefined') {
			this.lastLines.set(fileName as string, line);
			return false;
		}

		//log.debug(`filename is ${fileName}`)
		if (this.lastLines.has(fileName as string) && line !== this.lastLines.get(fileName as string)) {
			const lastLine = this.lastLines.get(fileName as string);
			// if (this.settings.debugMode) {
			// 	log.debug('Line changed!', `current line is ${line}`, `last line is ${lastLine}`);
			// }

			//Perform the operation you want
			const lastLineText = markDownView.editor.getLine(lastLine as number);
			// log.debug(lastLineText)
			if (!(this.checkModuleClass())) {
				return false;
			}
			this.lastLines.set(fileName as string, line);

			return await this.service.lineModifiedTaskCheck(filepath as string, lastLineText, lastLine as number);
		} else {
			//log.debug('Line not changed');
		}
		return false;
	}

	async checkboxEventhandler(evt: MouseEvent, editor: Editor) {
		const target = evt.target as HTMLInputElement;
		const bOpenTask = target.checked;

		if (!target.classList.contains('task-list-item-checkbox')) {
			return;
		}

		if (editor) {
			const mouse = (editor as unknown as { posAtMouse(evt: MouseEvent): { line: number; ch: number } }).posAtMouse(evt);
			const line = mouse.line; // Line where the click occurred
			const clickedText = editor.getLine(line); // Get the text at the clicked line
			if (this.taskParser.isMarkdownTask(clickedText)) {
				const taskId = this.taskParser.getTickTickId(clickedText);
				if (taskId) {
					const localTask = await this.taskRepository.loadTaskById(taskId);
					const { getPausedProjectIds } = await import('@/db/projects');
					const pausedProjectIds = await getPausedProjectIds();
					if (localTask?.projectId && pausedProjectIds.has(localTask.projectId)) {
						log.debug(`Ignoring checkbox click for task ${taskId} in paused list ${localTask.projectId}`);
						return;
					}

					// `target.checked` cannot distinguish DONE from CANCELLED,
					// so combine it with the status rendered in the line.
					const lineStatus = getTaskStatusFromLineText(clickedText);
					const nextStatus = statusAfterCheckboxClick(bOpenTask, lineStatus);

					// `[/]` is vault-only OPEN. Obsidian may render it as checked
					// and toggle it back to `[ ]`; keep the in-progress marker
					// unless the task was actually closed or marked won't do.
					if (nextStatus === TASK_STATUS.OPEN && localTask?.checkboxCharacter === VAULT_ONLY_OPEN_CHECKBOX) {
						await this.service.openTask(taskId);
						await this.fileOperation.uncompleteTaskInTheFile(taskId);
						return;
					}

					if (nextStatus === TASK_STATUS.WONT_DO) {
						await this.service.abandonTask(taskId);
					} else if (nextStatus === TASK_STATUS.COMPLETED) {
						await this.service.closeTask(taskId);
					} else {
						await this.service.openTask(taskId);
					}
				} else {
					const itemID = this.taskParser.getLineItemId(clickedText);
					if (itemID) {
						const markDownView = this.app.workspace.getActiveViewOfType(MarkdownView);
						if (markDownView?.file) {
							const fileMap = new NewFileMap(this.app, this, markDownView.file);
							await fileMap.init();
							await this.service.handleTaskItem(clickedText, fileMap, line);
						}
					}
				}
			}
		}
	}


	//return true
	checkModuleClass() {
		if (!getSettings().token) {
			new Notice(`Please login from settings.`);
			return false;
		}

		if (!this.service.initialized) {
			this.service.initialize();
		}
		if (this.tickTickRestAPI === undefined) {
			this.initializeModuleClass();
		}
		return true;
	}

	async setStatusBarText() {
		const markDownView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!markDownView || !markDownView.file) {
			this.statusBar?.setText('');
			return;
		}

		const filepath = markDownView.file.path;
		let defaultProjectName = await this.fileTaskQueries.getDefaultProjectNameForFile(filepath);
		if (!defaultProjectName) {
			if (filepath.startsWith('Inbox')) {
				defaultProjectName = 'Inbox';
			} else {
				defaultProjectName = 'No default Project';
			}
		}
		this.statusBar?.setText(defaultProjectName);

	}

	async scheduledSynchronization(fullSync: boolean = false) {
		if (!this.checkModuleClass()) {
			return;
		}

		await this.waitForObsidianSync();

		try {
			await this.service.synchronization(fullSync);
			await this.autoCleanupDeletedTasks();
		} catch (error) {
			log.error('An error occurred: ', error);
			new Notice(`An error occurred: ${String(error)}`);
		}
	}

	async autoCleanupDeletedTasks() {
		try {
			const days = getSettings().deletedTaskRetentionDays;
			const purged = await this.taskRepository.purgeOldDeletedTasks(days);
			if (purged > 0) {
				log.info(`Auto-cleanup: purged ${purged} deleted task(s) older than ${days} day(s).`);
			}
		} catch (error) {
			log.error('Auto-cleanup error:', error);
		}
	}


	// async oldCheckboxEventhandle(evt: MouseEvent) {
	// 	if (!(this.checkModuleClass())) {
	// 		return;
	// 	}
	//
	//
	// 	const target = evt.target as HTMLInputElement;
	// 	const bOpenTask = target.checked;
	// 	log.debug('Second: Checked: ', bOpenTask);
	//
	// 	//This breaks for subtasks if Tasks is installed. See: https://github.com/obsidian-tasks-group/obsidian-tasks/discussions/2685
	// 	//hence the else.
	// 	const taskElement = target.closest('div');
	// 	if (taskElement) {
	// 		const taskLine = taskElement.textContent;
	// 		const taskId = this.taskParser?.getTickTickId(taskLine);
	// 		if (taskId) {
	// 			// let task = this.taskParser?.convertTextToTickTickTaskObject(tas)
	// 			if (bOpenTask) {
	// 				log.debug('it\'s open, close it.');
	// 				this.tickTickSync?.closeTask(taskId);
	// 			} else {
	// 				log.debug('it\'s closed, open it.');
	// 				this.tickTickSync?.reopenTask(taskId);
	// 			}
	// 		}
	// 	} else {
	// 		log.debug('#### TickTick_id not found -- do it the hard way.');
	// 		//Start full-text search and check status updates
	// 		try {
	// 			log.debug('#### Full text modified??');
	// 			let file = this.app.workspace.getActiveFile();
	// 			let filePath = null;
	// 			if (file instanceof TFile) {
	// 				filePath = file.path;
	// 			}
	//
	// 			if (!await this.checkAndHandleSyncLock()) return;
	// 			await this.tickTickSync?.fullTextModifiedTaskCheck(filePath);
	// 			await this.unlockSynclock();
	// 		} catch (error) {
	// 			log.error(`An error occurred while check modified tasks in the file: ${error}`);
	// 			await this.unlockSynclock();
	//
	// 		}
	// 	}
	// }

	async saveProjectsToCache(): Promise<boolean> {
		if (!this.checkModuleClass()) {
			return false;
		}
		let result = false;
		const startTime = performance.now();
		log.debug(`TickTick saveProjectsToCache started at ${new Date().toLocaleString()}`);
		try {
			result = !!(await this.service.saveProjectsToCache());
		} catch (error) {
			log.error(`An error in saveProjectsToCache occurred:( ${String(error)}`);
			new Notice(`An error in saveProjectsToCache occurred: ${String(error)}`);
		}
		const endTime = performance.now();
		log.debug(`TickTick saveProjectsToCache completed at ${new Date().toLocaleString()}, took ${(endTime - startTime).toFixed(2)} ms`);
		return result;
	}

	private async pluginLoad() {
		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new TickTickSyncSettingTab(this.app, this));

		const isSettingsLoaded = await this.loadSettings();
		if (!isSettingsLoaded) {
			new Notice('Settings failed to load. Please reload the TickTickSync plugin.');
			return;
		}
		log.setLevel(getSettings().logLevel as 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent')
		log.info(`loading plugin "${this.manifest.name}" v${this.manifest.version}`);



		try {
			updateSettings({vaultName: this.app.vault.getName()});
			await this.initializePlugin();
		} catch (error) {
			log.error('API Initialization Failed.( ' + String(error) + ')');
		}

		store.service.set(this.service);
		this.markdownProcessor = new MarkdownProcessor(this);
		this.markdownProcessor.activate();


		this.addRibbonIcon('sync', 'TickTickSync', async (evt: MouseEvent) => {
			// Called when the user clicks the icon.
			await this.synchronizeNow();
		});

		//Used for testing adhoc code. -- do not uncomment for production code!
		// this.addRibbonIcon('check', 'Tts test', async (evt: MouseEvent) => {
		// 	// Nothing to see here right now.
		// 	const vaultId = this.app.vault.getName();
		// 	log.debug(`Vault ID: ${vaultId}`);
		// 	this.dumpDB();
		// });

		//Used for testing adhoc code.
		// this.addRibbonIcon('dice', 'Tts test 2', async (evt: MouseEvent) => {
		// 	// Nothing to see here right now.
		// 	// for (const file of this.app.vault.getMarkdownFiles()) {
		// 	// 	if (file.path.includes("List 1")) {
		// 	// 		const fileMap = new NewFileMap(this.app, this, file);
		// 	// 		await fileMap.init();
		// 	// 		const taskRecord = fileMap.getTaskRecord("6a08733c9086963234d145a5")
		// 	// 		const taskItems = fileMap.getTaskItems("6a08733c9086963234d145a5")
		// 	// 		log.debug("record", taskRecord)
		// 	// 		log.debug("items", taskItems)
		// 	// 	}
		// 	// }
		// 	// Example Usage inside a command or event:
		// 	// const targetFolder = 'Folder 1';
		// 	//
		// 	// // Get every file in the vault and filter by path prefix
		// 	// const allFilesInFolder = this.app.vault.getFiles().filter(file =>
		// 	// 	file.path.startsWith(targetFolder + '/')
		// 	// );
		// 	//
		// 	// for (const file of allFilesInFolder) {
		// 	// 	const activeFile = this.app.vault.getFileByPath(file)
		// 	// 	const tasks = await getTasksWithChildren(activeFile, this.app);
		// 	// 	// const fm = new NewFileMap(this.app, this, activeFile);
		// 	// 	// await fm.init();
		// 	// 	// const tasks = fm.getTasks();
		// 	//
		// 	// 	log.debug("In File: ", file.name, "\nStructured Tasks:\n", JSON.stringify(tasks,null, 4));
		// 	// }
		// 	generateDeviceId();
		//
		//
		// });


		this.registerEvents();
		this.reloadInterval();

		// set default project for TickTick task in the current file
		// This adds an editor command that can perform some operation on the current editor instance
		this.addCommand({
			id: 'tts-default-project-for-file',
			name: 'Set default ticktick project for current file',
			editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
				if (!view || !view.file) {
					new Notice(`No active file.`);
					return;
				}
				const filepath = view.file.path;
				new SetDefaultProjectForFileModal(this.app, this, filepath);
			}
		});
		this.addCommand({
			id: 'tts-sync',
			name: 'Synchronize',
			callback: async () => {
				await this.synchronizeNow();
			}
		});

		this.addCommand({
			id: 'tts-pause-resume-list',
			name: 'Pause or resume a list',
			callback: async () => {
				const lists = await this.listLifecycleService?.getPausableLists() ?? [];
				if (lists.length === 0) {
					new Notice('No lists available to pause.');
					return;
				}
				const { PauseResumeListModal } = await import('./modals/PauseResumeListModal');
				new PauseResumeListModal(this.app, lists, async (list) => {
					await this.listLifecycleService?.setListPaused(list.id, !list.paused);
				}).open();
			}
		});

		this.addCommand({
			id: 'tts-create-list',
			name: 'Create a TickTick list',
			callback: async () => {
				const { CreateListModal } = await import('./modals/CreateListModal');
				const result = await new CreateListModal(this.app).showModal();
				if (!result) return;
				await this.listLifecycleService?.createList(result.name, result.folder);
			}
		});

		this.addCommand({
			id: 'tts-archive-list',
			name: 'Archive a TickTick list',
			callback: async () => {
				const lists = (await this.listLifecycleService?.getActionableLists() ?? [])
					.filter(list => !list.archived);
				if (lists.length === 0) {
					new Notice('No active lists available to archive.');
					return;
				}
				const { ListPickerModal } = await import('./modals/ListPickerModal');
				new ListPickerModal(this.app, lists, 'Select a list to archive', async (list) => {
					await this.listLifecycleService?.archiveList(list.id);
				}).open();
			}
		});

		this.addCommand({
			id: 'tts-restore-list',
			name: 'Restore an archived TickTick list',
			callback: async () => {
				const lists = (await this.listLifecycleService?.getActionableLists() ?? [])
					.filter(list => list.archived);
				if (lists.length === 0) {
					new Notice('No archived lists available to restore.');
					return;
				}
				const { ListPickerModal } = await import('./modals/ListPickerModal');
				new ListPickerModal(this.app, lists, 'Select a list to restore', async (list) => {
					await this.listLifecycleService?.restoreList(list.id);
				}).open();
			}
		});

		this.addCommand({
			id: 'tts-delete-list',
			name: 'Delete a TickTick list',
			callback: async () => {
				const lists = await this.listLifecycleService?.getActionableLists() ?? [];
				if (lists.length === 0) {
					new Notice('No lists available to delete.');
					return;
				}
				const { ListPickerModal } = await import('./modals/ListPickerModal');
				new ListPickerModal(this.app, lists, 'Select a list to delete', async (list) => {
					await this.listLifecycleService?.requestDeleteList(list.id);
				}).open();
			}
		});

		this.addCommand({
			id: 'tts-delete-permanent',
			name: 'Permanently delete tasks',
			callback: async () => {
				const deletedTasks = await this.taskRepository.getDeletedTasks();
				if (deletedTasks.length === 0) {
					new Notice('No deleted tasks found.');
					return;
				}
				const modal = new CleanupDeletedTasksModal(this.app, deletedTasks);
				const selected = await modal.showModal();
				if (selected.length > 0) {
					await this.taskRepository.hardDeleteTasks(selected);
					new Notice(`Permanently deleted ${selected.length} task(s).`);
				}
			}
		});

		this.addCommand({
			id: 'tts-recover-tasks',
			name: 'View and recover deleted tasks',
			callback: async () => {
				const deletedTasks = await this.taskRepository.getDeletedTasks();
				if (deletedTasks.length === 0) {
					new Notice('No deleted tasks found.');
					return;
				}
				const modal = new RecoverDeletedTasksModal(this.app, this, deletedTasks);
				await modal.showModal();
			}
		});

		//display default project for the current file on status bar
		// This adds a status bar item to the bottom of the app. Does not work on mobile apps.
		this.statusBar = this.addStatusBarItem();
	}

	private async synchronizeNow() {
		await this.scheduledSynchronization();
		new Notice(`Sync completed..`);
	}

	private registerEvents() {
		//NEW: Use EventHandlerService to manage all event registration
		this.eventHandlerService = new EventHandlerService(this.app, this);
		this.eventHandlerService.registerAll();
	}

	private async migrateData(data: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (!data) return data;

		//We're going to handle data structure conversions here.
		//NB: The version that goes in the literal is the current version.
		if ((!data.version) || (isOlder(data.version as string, '1.0.10'))) {
			//get rid of username and password. we don't need them no more.
			delete data.username;
			delete data.password;
		}
		if ((!data.version) || (isOlder(data.version as string, '1.0.36'))) {
			//default to AND because that's what we used to do:
			data.tagAndOr = 1;
		}

		//BIG Change. BIG I tell you!
		if ((!data.version) || isOlder(data.version as string, '2.0.0')) {
			log.debug('Entering 1.1.17 migration block');
			// Migrate from legacy data.json repository to Dexie-based repository
			data.__migratedDBData = migrateFromDataJson(data);
			log.debug('migrateFromDataJson completed');
		}
		if ((!data.version) || (isOlder(data.version as string, '2.0.5'))) {
			log.debug('Entering 2.0.5 migration block');
			// New in 2.0.5: opt-in settings for the "#ticktick" control tag.
			// Historically the plugin force-injected "ticktick" onto every
			// synced task's TickTick tags. Default off (false) preserves the
			// legacy behavior for existing installs.
			data.stopInjectingTickTickTag = false;
			data.stripTickTickTagOnReset = false;
		}

		//Build notable changes from the single source of truth
		const notableChanges: string[][] = [];
		const currentVersion = (data.version as string) || '0.0.0';
		for (const change of NOTABLE_CHANGES) {
			if (!data.version || isOlder(currentVersion, change.version)) {
				notableChanges.push([change.title, change.description, change.anchor]);
			}
		}

		if (notableChanges.length > 0) {
			log.debug('Calling LatestChangesModal with', notableChanges.length, 'items');
			await this.LatestChangesModal(notableChanges);
			log.debug('LatestChangesModal returned');
		} else {
			log.debug('Skipping LatestChangesModal - no notable changes');
		}

		//Update the version number. It will save me headaches later.

		if ((!data.version) || (isOlder(data.version as string, this.manifest.version))) {
			log.debug('Updating version number to ', this.manifest.version);
			data.version = this.manifest.version;
			await this.saveSettings();
		}

		return data;
	}

	private async LatestChangesModal(notableChanges: string[][]) {
		return await new Promise<boolean>(resolve => {
			const myModal = new LatestChangesModal(this.app, notableChanges, (result) => {
				resolve(result);
			});
			myModal.open();
		});

	}
	private dumpDB() {
		let dbName = (getSettings().vaultName || '')  + "TickTickSync";
		const request = indexedDB.open(dbName);

		request.onsuccess = async (event) => {
			const db = (event.target as EventTarget & { result: IDBDatabase }).result;
			const storeNames = Array.from(db.objectStoreNames);
			const exportData: Record<string, unknown> = {};

			// Process all stores
			for (const storeName of storeNames) {
				exportData[storeName] = await new Promise((resolve) => {
					const transaction = db.transaction([storeName], "readonly");
					const store = transaction.objectStore(storeName);
					const allItems = store.getAll();

					allItems.onsuccess = () => resolve(allItems.result);
					allItems.onerror = () => resolve([]); // Handle empty/error stores
				});
			}

			// Create and download JSON file
			const jsonString = JSON.stringify(exportData, null, 2);
			const blob = new Blob([jsonString], { type: "application/json" });
			const url = URL.createObjectURL(blob);
			const a = createEl("a");

			a.href = url;
			a.download = `${dbName}_full_dump.json`;
			a.click();

			URL.revokeObjectURL(url);
			log.debug(`Exported ${storeNames.length} stores to ${dbName}_full_dump.json`);
			db.close();
		};

		request.onerror = (e: Event) => console.error("Database failed to open:", (e.target as IDBRequest)?.error);

	}


}




