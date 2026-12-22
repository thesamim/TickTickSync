import TickTickSync from '@/main';
import { Tick } from '@/api';
import { Editor, MarkdownView, type MarkdownFileInfo } from 'obsidian';
import { FileOperation } from '@/fileOperation';
import { NewFileMap } from '@/services/NewFileMap';
import { DatabaseIntegrityService } from '@/services/DatabaseIntegrityService';
import { FileChangeHandlerService } from '@/services/FileChangeHandlerService';
import { FileTaskSyncService } from '@/services/FileTaskSyncService';
import { ProjectCacheService } from '@/services/ProjectCacheService';
import { ScheduledSyncService } from '@/services/ScheduledSyncService';
import { TickTickAuthService } from '@/services/TickTickAuthService';
import { TickTickTaskImportService } from '@/services/TickTickTaskImportService';
import { VaultFileRegistrationService } from '@/services/VaultFileRegistrationService';
import type { IProject } from '@/api/types/Project';


//TODO: encapsulate all api and cache
export class TickTickService {
	plugin: TickTickSync;
	private readonly auth: TickTickAuthService;
	private readonly projectCache: ProjectCacheService;
	private readonly fileRegistration: VaultFileRegistrationService;
	private readonly fileChangeHandler: FileChangeHandlerService;
	private readonly databaseIntegrity: DatabaseIntegrityService;
	private readonly taskImport: TickTickTaskImportService;
	private readonly scheduledSync: ScheduledSyncService;
	private readonly fileTaskSync: FileTaskSyncService;

	constructor(plugin: TickTickSync) {
		this.plugin = plugin;
		this.auth = new TickTickAuthService(plugin);
		this.projectCache = new ProjectCacheService(plugin, () => this.api);
		this.taskImport = new TickTickTaskImportService(plugin);
		this.fileRegistration = new VaultFileRegistrationService(plugin);
		this.fileChangeHandler = new FileChangeHandlerService(plugin);
		this.scheduledSync = new ScheduledSyncService(plugin, {
			saveProjectsToCache: () => this.saveProjectsToCache(),
			reorganizeFilesToFolders: () => this.reorganizeFilesToFolders(),
			ensureVaultFilesRegistered: () => this.ensureVaultFilesRegistered(),
			syncFiles: () => this.syncFiles(false),
		});
		this.fileTaskSync = new FileTaskSyncService(plugin, {
			cleanupGhostProjectFileRecords: () => this.cleanupGhostProjectFileRecords(),
			forceUpdates: (filePath) => this.taskImport.forceUpdates(filePath),
		});
		this.databaseIntegrity = new DatabaseIntegrityService(plugin, {
			getProjects: () => this.getProjects(),
			getApi: () => this.api,
			getFileOperation: () => this.fileOperation,
			cleanupGhostProjectFileRecords: () => this.cleanupGhostProjectFileRecords(),
			registerNewVaultFile: (file, projects) => this.fileRegistration.registerNewVaultFile(file, projects),
		});
	}

	// Backwards-compatible state seams used by main.ts and the API cache flow.
	get initialized(): boolean {
		return this.auth.initialized;
	}

	set initialized(value: boolean) {
		this.auth.initialized = value;
	}

	get api(): Tick | undefined {
		return this.auth.api;
	}

	set api(value: Tick | undefined) {
		this.auth.api = value;
	}

	get fileOperation(): FileOperation | undefined {
		return this.auth.fileOperation;
	}

	set fileOperation(value: FileOperation | undefined) {
		this.auth.fileOperation = value;
	}

	initialize(): boolean {
		return this.auth.initialize();
	}

	backup() {
		this.taskImport.backup();
	}

	async handleTaskItem(lineText: string, fileMap: NewFileMap, lineNumber: number | undefined) {
		return await this.taskImport.handleTaskItem(lineText, fileMap, lineNumber);
	}

	async login(baseUrl: string, username: string, password: string):
		Promise<{ inboxId: string; token: string } | null> {
		return await this.auth.login(baseUrl, username, password);
	}

	async synchronization(fullSync: boolean = false) {
		await this.scheduledSync.run(fullSync);
	}

	private async cleanupGhostProjectFileRecords(): Promise<void> {
		await this.fileRegistration.cleanupGhostProjectFileRecords();
	}

	async ensureVaultFilesRegistered(): Promise<void> {
		await this.fileRegistration.ensureVaultFilesRegistered();
	}

	async saveProjectsToCache(): Promise<IProject[] | undefined> {
		return await this.projectCache.saveProjectsToCache();
	}

	async getProjects() {
		return await this.projectCache.getProjects();
	}

	async getTasks(filter: string) {
		return await this.projectCache.getTasks(filter);
	}

	async deletedTaskCheck(filePath: string | null) {
		return await this.fileChangeHandler.deletedTaskCheck(filePath);
	}

	async deletedFileCheck(filePath: string): Promise<boolean> {
		return await this.fileChangeHandler.deletedFileCheck(filePath);
	}

	async renamedFileCheck(filePath: string, oldPath: string): Promise<boolean> {
		return await this.fileChangeHandler.renamedFileCheck(filePath, oldPath);
	}

	async fullTextNewTaskCheck(filepath: string) {
		await this.fileChangeHandler.fullTextNewTaskCheck(filepath);
	}

	async lineNewContentTaskCheck(editor: Editor, info: MarkdownView | MarkdownFileInfo) {
		return await this.fileChangeHandler.lineNewContentTaskCheck(editor, info);
	}

	async lineModifiedTaskCheck(filepath: string, lastLineText: string, lastLine: number): Promise<boolean> {
		return await this.fileChangeHandler.lineModifiedTaskCheck(filepath, lastLineText, lastLine);
	}


	/*
	 * called only from settings tab
	 */

	async checkDataBase() {
		return await this.databaseIntegrity.checkDataBase();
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

	/**
	 * @param bForceUpdate
	 */
	async syncFiles(bForceUpdate: boolean) {
		await this.fileTaskSync.syncFiles(bForceUpdate);
	}
}
