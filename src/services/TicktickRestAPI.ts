import type { ITask } from '@/api/types/Task';
import type { ITag } from '@/api/types/Tag';
import { type IBatch, Tick } from '@/api';
import { TickTickApiError, type ITickTickErrorPayload } from '@/api/errors';
import { App, Notice } from 'obsidian';
import TickTickSync from '@/main';
import type { IProject, IProjectCreateResult } from '@/api/types/Project';
import type { IProjectGroupCreateResult } from '@/api/types/ProjectGroup';
import { getSettings, updateSettings } from '@/settings';
//logging
import log from '@/utils/logger';
import { getTick } from '@/api/tick_singleton_factory';
import { getCookieStorageKey } from '@/utils/login/session-storage';
import { TASK_STATUS, isOpenStatus, normalizeTaskStatus } from '@/taskStatus';

export class TickTickRestAPI {
	get checkpoint(): number {
		return this._checkpoint;
	}

	set checkpoint(value: number) {
		this._checkpoint = value;
	}
	app: App;
	plugin: TickTickSync;
	api: Tick | null;
	token: string;
	baseURL: string;
	private _checkpoint: number;

	constructor(app: App, plugin: TickTickSync, api: Tick | null) {
		//super(app,settings);
		this.app = app;
		this.plugin = plugin;
		this.token = getSettings().token ?? '';
		this.baseURL = getSettings().baseURL;
		this._checkpoint = getSettings().checkPoint;

		if (!this.token || this.token === '') {
			new Notice('Please login from settings.', 5000);
			this.api = null;
			log.error('No Token');
			throw new Error('API Not Initialized.');
		} else {
			if (getSettings().debugMode) {
				log.debug(JSON.stringify({
					baseUrl: this.baseURL,
					token: '[' + this.token.substring(0, 10) + '...]' + ' len: ' + this.token.length
				}));
			}
			if (!api) {
				this.api = getTick({
					baseUrl: getSettings().baseURL,
					token: this.token,
					checkPoint: getSettings().checkPoint,
					cookieStorageKey: getCookieStorageKey(app, getSettings().baseURL)
				});
				this.api.inboxProperties = { id: getSettings().inboxID, sortOrder: 0 };
				//this.plugin.settings.checkPoint = this.api.checkpoint;
			} else {
				this.api = api;
			}
			//getSettings().apiInitialized = false;
		}
	}


	async initializeAPI() {
		if (this.api === null || this.api === undefined) {
			throw new Error('API Not Initialized. Please restart Obsidian.');
		}

		let apiInitialized = !!getSettings().token; //getSettings().apiInitialized;
		if (!apiInitialized)
			try {
				const userSettings = await this.api?.getUserSettings();
				if (userSettings) {
					apiInitialized = true;

					await this.api?.getInboxProperties();
					let bSaveSettings = false;
					if (getSettings().inboxID != this.api?.inboxId) {
						//they've logged in with a different user id!
						bSaveSettings = true;
					}
					//this.plugin.settings.inboxID = this.api?.inboxId;
					//this.token = this.plugin.settings.token = this.api?.token;

					//TickTick doesn't allow default Inbox to be renamed. This is safe to do.
					//updateSettings({inboxName: "Inbox"})
					if (!getSettings().defaultProjectId) {
						updateSettings({
							defaultProjectId: this.api?.inboxId,
							defaultProjectName: 'Inbox'
						});
					}
					if (bSaveSettings) {
						await this.plugin.saveSettings();
					}
				} else {
					log.error(this.api?.lastError);
				}
				//updateSettings({apiInitialized: apiInitialized});

				if (apiInitialized) {
					if (getSettings().debugMode) {
						log.debug(`Logged In: ${apiInitialized}`);
					}
				} else {
					new Notice('Login failed, please login through settings.');
					log.error('Login failed! ');
					//updateSettings({apiInitialized: false});
				}
			} catch (error) {
				log.error('Login failed! ', error);
				//updateSettings({apiInitialized: false});
				//apiInitialized = false;
				new Notice(`Login failed: ${error instanceof Error ? error.message : String(error)}\nPlease login again`);
			} finally {
				await this.plugin.saveSettings();
			}
	}


	async createTask(taskToAdd: ITask): Promise<ITask | null> {
		await this.initializeAPI();
		try {
			const response = await this.api?.addTask(taskToAdd);
			const newTask = response as ITask | undefined;

			// POST /task returns `[]`/`null` on failure. Surface the real error
			// instead of silently pretending the locally parsed task was created
			// (that previously stamped a made-up id and lost the task).
			if (!newTask || Array.isArray(newTask)) {
				const lastError = this.api?.lastError as { operation?: string; statusCode?: number; errorMessage?: unknown } | undefined;
				const detail = typeof lastError?.errorMessage === 'string'
					? lastError.errorMessage
					: lastError ? JSON.stringify(lastError) : 'no error details';
				log.error('createTask failed:', lastError);
				new Notice(`Failed to create task in TickTick${lastError?.statusCode ? ` (${lastError.statusCode})` : ''}: ${detail}`, 8000);
				return null;
			}

			// Merge local-only fields onto the task TickTick returned.
			const merged = { ...taskToAdd, ...newTask };
			this.plugin.dateMan?.addDateHolderToTask(merged, undefined);
			return merged;
		} catch (error) {
			throw new Error(`Error adding task: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async deleteTask(deletedTaskId: string, deletedTaskProjectId: string) {
		await this.initializeAPI();
		try {
			const response = await this.api?.deleteTask(deletedTaskId, deletedTaskProjectId);
			return response;
		} catch (error) {
			throw new Error(`Error deleting task: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async createProject(name: string, sortOrder?: number, groupId?: string) {
		await this.initializeAPI();
		let result: IProjectCreateResult | null | undefined;
		try {
			result = await this.api?.createProject(name, sortOrder, groupId);
		} catch (error) {
			if (error instanceof TickTickApiError) throw error;
			throw new Error(`Error creating project: ${error instanceof Error ? error.message : String(error)}`);
		}
		// The low-level client returns null on failure; the reason lives in
		// lastError. Surface it instead of letting the caller guess.
		if (!result) {
			throw this.buildApiError('Create Project');
		}
		return result;
	}

	/**
	 * Create a TickTick folder (project group). Used when the user picks a vault
	 * folder that does not exist as a TickTick folder yet, so the new list can
	 * be created inside it.
	 */
	async createProjectGroup(name: string, sortOrder?: number, id?: string): Promise<IProjectGroupCreateResult> {
		await this.initializeAPI();
		let result: IProjectGroupCreateResult | null | undefined;
		try {
			result = await this.api?.createProjectGroup(name, sortOrder, id);
		} catch (error) {
			if (error instanceof TickTickApiError) throw error;
			throw new Error(`Error creating project group: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!result) {
			throw this.buildApiError('Create Project Group');
		}
		return result;
	}

	/**
	 * Convert the low-level client's `lastError` into a typed error. TickTick
	 * puts `{ errorId, errorCode, errorMessage }` in the body, but older paths
	 * may leave plain strings, so both shapes are handled.
	 */
	private buildApiError(operation: string): TickTickApiError {
		const lastError = this.api?.lastError as
			{ operation?: string; statusCode?: number; errorMessage?: unknown } | undefined;
		const statusCode = lastError?.statusCode;
		const raw = lastError?.errorMessage;

		let code: string | undefined;
		let errorId: string | undefined;
		let message: string | undefined;

		if (typeof raw === 'string') {
			message = raw;
		} else if (raw && typeof raw === 'object') {
			const payload = raw as ITickTickErrorPayload;
			code = typeof payload.errorCode === 'string' ? payload.errorCode : undefined;
			errorId = typeof payload.errorId === 'string' ? payload.errorId : undefined;
			message = typeof payload.errorMessage === 'string' ? payload.errorMessage : undefined;
			// TickTick often repeats the code as the message (exceed_quota).
			// Prefer the code in that case so the modal does not repeat itself.
			if (message && code && message === code) {
				message = undefined;
			}
		}

		log.error(`${operation} failed:`, lastError ?? 'no error details');

		return new TickTickApiError(
			message
			?? code
			?? (statusCode ? `TickTick returned HTTP ${statusCode}.` : 'TickTick returned an unknown error.'),
			{ code, statusCode, errorId, payload: raw }
		);
	}

	async updateProject(projectId: IProject) {
		await this.initializeAPI();
		try {
			return await this.api?.updateProject(projectId);
		} catch (error) {
			throw new Error(`Error updating project: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async archiveProject(project: IProject) {
		await this.initializeAPI();
		try {
			return await this.api?.archiveProject(project);
		} catch (error) {
			throw new Error(`Error archiving project: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async restoreProject(project: IProject) {
		await this.initializeAPI();
		try {
			return await this.api?.restoreProject(project);
		} catch (error) {
			throw new Error(`Error restoring project: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async deleteProject(projectId: string) {
		await this.initializeAPI();
		try {
			return await this.api?.deleteProject(projectId);
		} catch (error) {
			throw new Error(`Error deleting project: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async getProjectSections(projectId: string) {
		await this.initializeAPI();
		try {
			const response = await this.api?.getProjectSections(projectId);
			return response;
		} catch (error) {
			throw new Error(`Error getting Sections: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	//options:{ projectId?: string, section_id?: string, label?: string , filter?: string,lang?: string, ids?: Array<string>}
	// async GetActiveTasks(options:{ projectId?: string, section_id?: string, label?: string , filter?: string,lang?: string, ids?: Array<string>}) {
	async GetActiveTasks() {
		await this.initializeAPI();
		try {
			//TODO: ALL Tasks are fetched. Evaluate filtering.
			// log.debug("getting all tasks, look into filtering.")
			const result = await this.api?.getTasks();
			if (result) {
				result.forEach(t => this.plugin.dateMan?.addDateHolderToTask(t, undefined));
			}
			return result;
		} catch (error) {
			throw new Error(`Error get active tasks: ${error instanceof Error ? error.message : String(error)}`);
		}
	}


	//Also note that to remove the due date of a task completely, you should set the due_string parameter to no date or no due date.
	//api does not have a function to update task project id

	async updateTask(taskToUpdate: ITask) {
		await this.initializeAPI();

		try {
			const saveDateHolder = taskToUpdate.dateHolder;
			const saveLineHash = taskToUpdate.lineHash;
			const saveCheckboxCharacter = taskToUpdate.checkboxCharacter;
			const updateResult = await this.api?.updateTask(taskToUpdate);
			if (!updateResult) {
				//bad shit happened.
				log.error('Error', 'Update Failed.', this.api?.lastError, taskToUpdate);
				const error = 'Error updating task: ' + JSON.stringify(this.api?.lastError);
				throw new Error(error);
			}
			// log.debug("update result: ", updateResult.id2error);
			if (JSON.stringify((updateResult as { id2error: Record<string, unknown> }).id2error) === '{}') {
				// log.debug('it is fine');
				//because of the due date BS, we need it back.
				const serverTask = await this.getTaskById(taskToUpdate.id, taskToUpdate.projectId);
				if (serverTask) {
					serverTask.dateHolder = saveDateHolder;
					serverTask.lineHash = saveLineHash;
					// The server response has no knowledge of vault-only statuses.
					serverTask.checkboxCharacter = isOpenStatus(serverTask.status)
						? saveCheckboxCharacter
						: undefined;
					return serverTask;
				}
			}
			// Return original input when update failed so callers don't save a corrupt empty object
			taskToUpdate.dateHolder = saveDateHolder;
			taskToUpdate.lineHash = saveLineHash;
			taskToUpdate.checkboxCharacter = isOpenStatus(taskToUpdate.status)
				? saveCheckboxCharacter
				: undefined;
			return taskToUpdate;
		} catch (error) {
			throw new Error(`Error updating task: ${error instanceof Error ? error.message : String(error)}`);
		}
	}


	async modifyTaskStatus(taskId: string, projectId: string, taskStatus: number) {
		await this.initializeAPI();
		try {
			let task = await this.api?.getTask(taskId, projectId);
			if (task) {
				task.status = normalizeTaskStatus(taskStatus);
				// A reopened task must not retain a done/cancelled emoji date.
				if (isOpenStatus(task.status)) {
					task.completedTime = '';
				}
				const isSuccess = await this.api?.updateTask(task);
				// log.debug(`Task ${taskId} is reopened`)
				return (isSuccess);
			} else {
				return false;
			}
		} catch (error) {
			log.error('Error modifying task:', error);
			return;
		}
	}


	//open a task
	async OpenTask(taskId: string, projectId: string) {
		await this.initializeAPI();
		try {
			void this.modifyTaskStatus(taskId, projectId, TASK_STATUS.OPEN);
		} catch (error) {
			log.error('Error open a task:', error);
			return;
		}
	}

	// Close a task in TickTick API
	async CloseTask(taskId: string, projectId: string): Promise<boolean> {
		await this.initializeAPI();
		try {
			const result = await this.modifyTaskStatus(taskId, projectId, TASK_STATUS.COMPLETED);
			return Boolean(result);
		} catch (error) {
			log.error('Error closing task:', error);
			throw error; // Throw an error so that the caller can catch and handle it
		}
	}

	// Mark a task as "Won't do" in TickTick API
	async AbandonTask(taskId: string, projectId: string): Promise<boolean> {
		await this.initializeAPI();
		try {
			const result = await this.modifyTaskStatus(taskId, projectId, TASK_STATUS.WONT_DO);
			return Boolean(result);
		} catch (error) {
			log.error("Error marking task won't do:", error);
			throw error;
		}
	}


	// get a task by Id
	async getTaskById(taskId: string, projectId?: string): Promise<ITask | null | undefined> {
		await this.initializeAPI();
		if (!taskId) {
			throw new Error('taskId is required');
		}

		try {
			const task = await this.api?.getTask(taskId, projectId);
			if (task) {
				this.plugin.dateMan?.addDateHolderToTask(task, undefined);
			}
			return task;
		} catch (error) {
			const errResponse = (error as { response?: { status?: number } })?.response;
			if (errResponse?.status) {
				const statusCode = errResponse.status;
				throw new Error(`Error retrieving task. Status code: ${statusCode}`);
			} else {
				throw new Error(`Error retrieving task: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	//get a task due by id
	async getTaskDueById(taskId: string) {
		await this.initializeAPI();
		if (!taskId) {
			throw new Error('taskId is required');
		}
		try {
			const task = await this.api?.getTask(taskId, null);
			const due = task?.dueDate ?? null;
			return due;
		} catch (error) {
			throw new Error(`Error get Task Due By ID: ${error instanceof Error ? error.message : String(error)}`);
		}
	}


	//get all projects
	// Returns null when the request failed so that callers do not mistake a
	// network error for "every list was deleted".
	async GetAllProjects(): Promise<IProject[] | null> {
		await this.initializeAPI();
		try {
			return await this.api?.getProjects() ?? null;
		} catch (error) {
			log.error('Error get all projects', error);
			return null;
		}
	}

	//get project groups
	async GetProjectGroups() {
		await this.initializeAPI();
		try {
			const result = await this.api?.getProjectGroups();

			if ((result?.length == 0) && (this.api?.lastError)) {
				if ((this.api?.lastError as { statusCode?: number } | undefined)?.statusCode != 200) {
					const lastError = this.api?.lastError as { operation?: string; statusCode?: number; errorMessage?: string } | undefined;
					if (lastError) {
						log.error('Error: ', lastError.operation, lastError.statusCode, lastError.errorMessage);
						throw new Error(lastError.errorMessage ?? 'Unknown error');
					}
				}
			}
			return (result);

		} catch (error) {
			log.error('Error get project groups', error);
			new Notice('Unable to get project groups: ' + (error instanceof Error ? error.message : String(error)), 5000);
			return false;
		}
	}

	async GetTags(): Promise<ITag[]> {
		await this.initializeAPI();
		try {
			const result = await this.api?.getTags();
			if (!result) {
				log.warn('GetTags: no tags returned');
				return [];
			}
			return result;
		} catch (error) {
			log.error('Error get tags', error);
			return [];
		}
	}

	async CreateTags(tags: { label: string; name: string; parent: string | null }[]): Promise<boolean> {
		await this.initializeAPI();
		try {
			const payload = tags.map(t => ({ label: t.label, name: t.name, parent: t.parent }));
			const result = await this.api?.createTags(payload);
			return result !== null;
		} catch (error) {
			log.error('Error creating tags', error);
			return false;
		}
	}

	//TODO: Added for completeness. Evaluate use later.
	async getUserResources(): Promise<unknown[]> {
		await this.initializeAPI();
		try {
			const result = await this.api?.getUserSettings();

			return (result ?? []);

		} catch (error) {
			log.error('Error get user resources', error);
			return [];
		}
	}

	//TODO: Added for completeness. Evaluate use later.
	async getAllCompletedItems(): Promise<unknown[]> {
		await this.initializeAPI();
		try {
			const result = await this.api?.getAllCompletedItems();

			return (result ?? []);

		} catch (error) {
			log.error('Error get all completed items', error);
			return [];
		}
	}

	async getUpdatedTasks(since: number): Promise<{ update: ITask[], delete: string[] }> {
		await this.initializeAPI();
		if (!this.api) {
			log.error('getAllResources No API.');
			return { update: [], delete: [] };
		}
		try {
			const result = await this.api.getUpdatedTasks(since);
			this._checkpoint = this.api.checkpoint;
			if (result.update) {
				result.update.forEach(t => this.plugin.dateMan?.addDateHolderToTask(t, undefined));
			}
			return result;
		} catch (error) {
			log.error('Error get updated tasks', error);
		}
		return { update: [], delete: [] };
	}


	async getAllResources(): Promise<IBatch | null> {
		await this.initializeAPI();
		if (!this.api) {
			log.error('getAllResources No API.');
			return null;
		}
		try {
			const result = await this.api.getAllResources();
			if (!result || (this.api.lastError && (this.api.lastError as { statusCode?: number })?.statusCode != 200)) {
				throw new Error('getAllResources No Results.');
			}

			//checkpoint, may have changed. Save it if it has.
			if (getSettings().checkPoint != result.checkPoint) {
				this.api.checkpoint = result.checkPoint;
				getSettings().checkPoint = this.api?.checkpoint ?? 0;
				await this.plugin.saveSettings();
			}
			return result;

		} catch (error) {
			log.error('Error get all resources', error);
		}
		return null;
	}

	//TODO: Will need interpretation
	async getAllTasks(): Promise<unknown[]> {
		await this.initializeAPI();
		const oldCheckPoint = this._checkpoint;
		this._checkpoint = 0;

		try {
			//This returns the SyncBean object, which has ALL the task details
			const result = await this.api?.getTaskDetails();
			log.debug("Resuting task details", result);
			if (!result || result.length === 0 && (this.api?.lastError as { statusCode?: number } | undefined)?.statusCode != 200) {
				throw new Error('No Results.');
			}
			this._checkpoint = oldCheckPoint;
			return (result);

		} catch (error) {
			log.error('Error get all Tasks', error);
			this._checkpoint = oldCheckPoint;
			return [];
		}
	}

	async exportData(): Promise<string> {
		await this.initializeAPI();
		//This is a CSV backup.
		const result = await this.api?.exportData();
		if (!result) {
			//TODO Assume if something bad happened, API done logged it.
			let error = JSON.stringify(this.api?.lastError);
			error = error.replace(/{/g, '\n').replace(/,/g, '\n');
			throw new Error(`Back up failed ${error}`);
		}
		return result;
	}

	async moveTaskProject(task: ITask, fromProject: string, toProject: string) {
		await this.initializeAPI();

		let result = await this.api?.projectMove(task.id, fromProject, toProject);
		if (!result) {
			log.error('Project Moved Failed: ', this.api?.lastError);
		}

		//Near as I can tell, this is redundant, but TickTick does it. I think it may be a
		// sortorder thing, Just do it.
		await this.api?.updateTask(task);

	}

	async moveTaskParent(taskId: string, oldParentId: string, newParentId: string, projectId: string) {

		if (oldParentId) {
			//Turns out TT does not adjust the parent's children. We have to do it.
			const task = await this.plugin.taskRepository.loadTaskById(oldParentId);
			// log.debug('childIds before filtering:', task?.childIds);
			if (task?.childIds && task.childIds.length > 0) {
				task.childIds = task.childIds.filter(id => id !== taskId);
			}

			// log.debug('childIds after filtering:', task?.childIds);
			// Old parent may not be locally known (e.g. never synced to this
			// device) -- skip rather than call updateTask on an undefined task.
			if (task) {
				await this.api?.updateTask(task);
			}
			// log.debug('updateResult', updateResult);
		}

		await this.api?.parentMove(taskId, newParentId, projectId);
		// log.debug('moveResult of moveResult', moveResult);
	}

}
