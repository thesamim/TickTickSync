'use strict';
import { Platform, requestUrl, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import ObjectID from 'bson-objectid';
import type { IProjectGroup, IProjectGroupCreateResult } from './types/ProjectGroup';
import type { IProject, IProjectBatchResult, IProjectCreateResult, ISections } from './types/Project';
import type { ITickTickErrorPayload } from './errors';
import type { ITask } from './types/Task';
import type { ITag } from './types/Tag';
import { API_ENDPOINTS } from './utils/get-api-endpoints';
import log from '@/utils/logger';
import { getSettings, updateSettings } from '@/settings';
import { normalizeTrigger } from '@/utils/ReminderConverter';
import { normalizeTaskStatus } from '@/taskStatus';
import { clearCookieHeader, readCookieHeader, writeCookieHeader } from '@/utils/login/session-storage';

const _userAgent = window['navigator']['userAgent'];

const {
	TaskEndPoint,
	updateTaskEndPoint,
	allProjectGroupsEndPoint,
	allProjectsEndPoint,
	projectEndPoint,
	updateProjectEndPoint,
	batchProjectGroupEndPoint,
	allTasksEndPoint,
	allTagsEndPoint,
	batchTagEndPoint,
	signInEndPoint,
	userPreferencesEndPoint,
	getSections,
	getAllCompletedItems,
	exportData,
	projectMove,
	parentMove,
	userStatus
} = API_ENDPOINTS;


interface IoptionsProps {
	token: string;
	username?: string;
	password?: string;
	baseUrl?: string;
	checkPoint?: number;
	cookieStorageKey?: string;
}

export interface IBatch {
	checkPoint: number;
	inboxId: string;
	projectGroups: unknown[];
	projectProfiles: unknown[];
	syncTaskBean: unknown;
	tags: unknown[];
}

interface UpdatePayload {
	add: unknown[];
	addAttachments: unknown[];
	delete: unknown[];
	deleteAttachments: unknown[];
	updateAttachments: unknown[];
	update: unknown[];
}

export class Tick {
	username: string | undefined;
	password: string | undefined;
	inboxProperties: {
		id: string; sortOrder: number;
	};
	token: string;
	apiUrl: string;
	loginUrl: string;
	cookies: string[] = [];
	cookieHeader: string = '';
	cookieStorageKey: string = 'TTS_Cookies';
	ticktickServer: string = 'ticktick.com';
	protocol: string = 'https://';
	apiProtocol: string = 'https://api.';
	apiVersion: string = '/api/v2';
	private originUrl: string;
	private userAgent: string;
	private deviceAgent: string;

	constructor({ username, password, baseUrl, token, checkPoint, cookieStorageKey }: IoptionsProps) {
		this.username = username;
		this.password = password;
		this.token = token;
		if (cookieStorageKey) {
			this.cookieStorageKey = cookieStorageKey;
		}
		this.inboxProperties = {
			id: '', sortOrder: 0
		};
		this.userAgent = this.getUserAgent();
		this.deviceAgent = this.getXDevice();

		if (baseUrl) {
			this.apiUrl = `${this.apiProtocol}${baseUrl}${this.apiVersion}`;
			this.loginUrl = `${this.protocol}${baseUrl}${this.apiVersion}`;
			this.originUrl = `${this.protocol}${baseUrl}`;
		} else {
			this.apiUrl = `${this.apiProtocol}${this.ticktickServer}${this.apiVersion}`;
			this.loginUrl = `${this.protocol}${this.ticktickServer}${this.apiVersion}`;
			this.originUrl = `${this.protocol}${this.ticktickServer}`;
		}

		if (checkPoint != undefined) {
			this._checkpoint = checkPoint;
		} else {
			this.getPreviousCheckPoint();
		}

	}

	private _checkpoint: number = 0;

	get checkpoint(): number {
		return this._checkpoint;
	}

	set checkpoint(value: number) {
		this._checkpoint = value;
	}

	get inboxId(): string {
		return this.inboxProperties.id;
	}

	/** Persist a cookie header explicitly for this vault, e.g. from a harvested login cookie. */
	setCookieHeader(header: string, persist = true): void {
		this.cookieHeader = header;
		if (persist) writeCookieHeader(this.cookieStorageKey, header);
	}

	/** Clear in-memory and stored cookies for this vault (used by logout). */
	clearCookieHeader(): void {
		this.cookies = [];
		this.cookieHeader = '';
		clearCookieHeader(this.cookieStorageKey);
	}

	private _lastError: unknown;

	get lastError(): unknown {
		return this._lastError;
	}

	set lastError(value: unknown) {
		this._lastError = value;
	}

	// USER ======================================================================
	async login(): Promise<{ inboxId: string; token: string } | null> {
		try {
			const url = `${this.loginUrl}/${signInEndPoint}`;
			const body = {
				username: this.username,
				password: this.password
			};
			const response = await this.makeRequest('Login', url, 'POST', body);
			log.debug('Signed in Response: ', response);
			if (response) {
				const r = response as { token: string; inboxId: string };
				this._checkpoint = 0;
				return {
					token: r.token,
					inboxId: r.inboxId
				};
			}
		} catch (error) {
			this.setError('Login', null, error);
			log.error(error);
		}
		return null;
	}

	async getUserSettings(): Promise<Record<string, unknown>[] | null> {
		try {

			const url = `${this.apiUrl}/${userPreferencesEndPoint}`;

			const response = await this.makeRequest('Get User Settings', url, 'GET', undefined);
			if (response) {
				return response as Record<string, unknown>[];
			} else {
				return null;
			}
		} catch (e) {
			log.error('Get Inbox Properties failed: ', e);
			this.setError('Get Inbox Properties', null, e);
			return null;
		}
	}

	async getUserStatus(): Promise<{ token: string; inboxId: string; userID: string } | null> {
		try {

			const url = `${this.apiUrl}/${userStatus}`;
			const response = await this.makeRequest('Get User status', url, 'GET', undefined);
			if (response) {
				const r = response as { inboxId: string; username: string };
				return {
					token: this.token,
					inboxId: r.inboxId,
					userID: r.username
				};
			} else {
				return null;
			}
		} catch (e) {
			log.error('Get User Status failed: ', e);
			this.setError('Get User Status', null, e);
			return null;
		}
	}

	async getInboxProperties(): Promise<boolean> {
		try {
			for (let i = 0; i < 10; i++) {
				if (i !== 0) this.reset();
				const url = `${this.apiUrl}/${allTasksEndPoint}` + this._checkpoint;
				const response = await this.makeRequest('Get Inbox Properties', url, 'GET');
				if (!response) continue;

				const bean = response as { syncTaskBean: { update: { projectId: string; sortOrder: number }[] } };
				bean.syncTaskBean.update.forEach((task: { projectId: string; sortOrder: number }) => {
					if (task.projectId == this.inboxProperties.id && task.sortOrder < this.inboxProperties.sortOrder) {
						this.inboxProperties.sortOrder = task.sortOrder;
					}
				});
				this.inboxProperties.sortOrder--;
				return true;
			}
		} catch (e) {
			log.error('Get Inbox Properties failed: ', e);
			this.setError('Get Inbox Properties', null, e);
		}
		return false;
	}

	// FILTERS ===================================================================

	// TODO: If Filters required at some point, they come from allTasksEndPoint

	// TAGS ======================================================================

	async getTags(): Promise<ITag[]> {
		try {
			const url = `${this.apiUrl}/${allTagsEndPoint}`;
			const response = await this.makeRequest('Get Tags', url, 'GET', undefined);
			if (response) {
				return response as ITag[];
			}
		} catch (e) {
			log.error('Get Tags failed: ', e);
			this.setError('Get Tags', null, e);
		}
		return [];
	}

	async createTags(tags: { label: string; name: string; parent: string | null }[]): Promise<unknown> {
		try {
			const url = `${this.apiUrl}/${batchTagEndPoint}`;
			const payload = { add: tags };
			const response = await this.makeRequest('Create Tags', url, 'POST', payload);
			return response;
		} catch (e) {
			log.error('Create Tags failed: ', e);
			this.setError('Create Tags', null, e);
			return null;
		}
	}

	// HABITS ====================================================================

	//TODO: if Habits required, they come from allHabitsEndPoint

	// PROJECTS ==================================================================

	//TODO, we could get all the project related information in one swell foop.
	async getProjectGroups(): Promise<IProjectGroup[]> {
		try {
			const url = `${this.apiUrl}/${allProjectGroupsEndPoint}/0`;
			const response = await this.makeRequest('Get Project Groups', url, 'GET', undefined);
			if (response) {
				// API returns wrapped format: { projectGroups: [{ id, group: IProjectGroup }, ...] }
				// We need to unwrap to get the actual IProjectGroup objects
				const raw = (response as { projectGroups: unknown[] }).projectGroups;
				if (Array.isArray(raw)) {
					return raw.map(g => ((g as Record<string, unknown>)?.group ?? g)) as IProjectGroup[];
				}
			}
		} catch (e) {
			log.error('Get ProjectF Groups failed: ', e);
			this.setError('Get Project Groups', null, e);
		}
		return [];
	}

	async getProjects(): Promise<IProject[] | null> {
		try {
			const url = `${this.apiUrl}/${allProjectsEndPoint}`;
			const response = await this.makeRequest('Get Projects', url, 'GET', undefined);
			if (response) {
				return response as IProject[];
			}
		} catch (e) {
			log.error('Get Projects failed: ', e);
			this.setError('Get Projects', null, e);
		}
		// null (not []) so callers can tell a failed request apart from an
		// account that genuinely has no lists left.
		return null;
	}


	async getProjectSections(projectId: string): Promise<ISections[]> {
		try {
			const url = `${this.apiUrl}/${getSections}/${projectId}`;
			const response = await this.makeRequest('Get Project Sections', url, 'GET', undefined);
			if (response) {
				return response as ISections[];
			} else {
				return [];
			}
		} catch (e) {
			log.error('Get Project Sections failed: ', e);
			this.setError('Get Project Sections', null, e);
			return [];
		}
	}

	/**
	 * Create a new list. TickTick returns the new project (id/name) but not its
	 * etag; that arrives with the next batch/check response.
	 */
	async createProject(
		name: string,
		sortOrder: number = -Date.now() * 1024,
		groupId?: string
	): Promise<IProjectCreateResult | null> {
		const trimmed = name.trim();
		if (!trimmed) {
			throw new Error('A list name is required to create a project.');
		}
		try {
			const payload = {
				name: trimmed,
				color: null,
				groupId: groupId ?? null,
				sortOrder,
				inAll: true,
				muted: false,
				teamId: null,
				kind: 'TASK',
				viewMode: 'list',
				showType: 1,
				reminderType: 1,
				openToTeam: false,
				isOwner: true,
			};
			const url = `${this.apiUrl}/${projectEndPoint}`;
			const response = await this.makeRequest('Create Project', url, 'POST', payload);
			if (response && typeof response === 'object') {
				const errorPayload = response as ITickTickErrorPayload;
				// TickTick reports quota and validation failures in the body. Some
				// of them arrive with HTTP 200, where makeRequest has no chance to
				// record an error, so keep the payload for the caller.
				if (typeof errorPayload.errorCode === 'string' || typeof errorPayload.errorMessage === 'string') {
					this._lastError = {
						operation: 'Create Project',
						statusCode: undefined,
						errorMessage: errorPayload,
					};
					return null;
				}
				if ('id' in response) {
					return response as IProjectCreateResult;
				}
			}
			return null;
		} catch (e) {
			log.error('Create Project failed: ', e);
			this.setError('Create Project', null, e);
			return null;
		}
	}

	/**
	 * Create a TickTick folder (project group) so a list can be created inside
	 * it. TickTick has no dedicated create endpoint: the web client sends the
	 * group as an `add` entry in batch/projectGroup, with a client-generated id,
	 * then uses that id as the project's `groupId`.
	 */
	async createProjectGroup(
		name: string,
		sortOrder: number = -Date.now() * 1024,
		id?: string
	): Promise<IProjectGroupCreateResult | null> {
		const trimmed = name.trim();
		if (!trimmed) {
			throw new Error('A folder name is required to create a project group.');
		}
		const groupId = id ?? ObjectID().toHexString();
		try {
			const payload = {
				add: [{
					showAll: true,
					open: false,
					name: trimmed,
					sortOrder,
					teamId: null,
					listType: 'group',
					sortType: '',
					id: groupId,
				}],
				update: [],
				delete: [],
			};
			const url = `${this.apiUrl}/${batchProjectGroupEndPoint}`;
			const response = await this.makeRequest('Create Project Group', url, 'POST', payload);
			if (response && typeof response === 'object') {
				// Quota/validation failures can arrive in the body with HTTP 200,
				// or per-entry in id2error. Keep the payload so callers can explain
				// the failure instead of silently leaving the folder uncreated.
				const errorPayload = response as ITickTickErrorPayload;
				if (typeof errorPayload.errorCode === 'string' || typeof errorPayload.errorMessage === 'string') {
					this._lastError = {
						operation: 'Create Project Group',
						statusCode: undefined,
						errorMessage: errorPayload,
					};
					return null;
				}
				const batch = response as IProjectBatchResult;
				const perGroupError = batch.id2error?.[groupId];
				if (perGroupError !== undefined) {
					this._lastError = {
						operation: 'Create Project Group',
						statusCode: undefined,
						errorMessage: perGroupError,
					};
					return null;
				}
				return {
					id: groupId,
					name: trimmed,
					etag: batch.id2etag?.[groupId],
				};
			}
			return null;
		} catch (e) {
			log.error('Create Project Group failed: ', e);
			this.setError('Create Project Group', null, e);
			return null;
		}
	}

	async updateProject(project: IProject): Promise<unknown> {
		try {
			const updatePayload: UpdatePayload = {
				add: [],
				addAttachments: [],
				delete: [],
				deleteAttachments: [],
				updateAttachments: [],
				update: [project]
			};
			const url = `${this.apiUrl}/${updateProjectEndPoint}`;
			const response = await this.makeRequest('Update project', url, 'POST', updatePayload);
			if (response) {
				return response;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Update project failed: ', e);
			this.setError('Update project', null, e);
			return null;
		}
	}

	/**
	 * Archive a list. TickTick models this as a project update with
	 * closed:true, not as a separate endpoint, and expects the current etag.
	 */
	async archiveProject(project: IProject): Promise<IProjectBatchResult | null> {
		return this.setProjectClosed(project, true);
	}

	/**
	 * Restore an archived list. The update sets closed:false and adds
	 * fromClosed:true, which the web client only sends on restore.
	 */
	async restoreProject(project: IProject): Promise<IProjectBatchResult | null> {
		return this.setProjectClosed(project, false);
	}

	/**
	 * Delete a list outright. This is a batch/project delete keyed by id and
	 * does not need an etag, unlike updates.
	 */
	async deleteProject(projectId: string): Promise<IProjectBatchResult | null> {
		if (!projectId) {
			throw new Error('A project id is required to delete a project.');
		}
		try {
			const deletePayload: UpdatePayload = {
				add: [],
				addAttachments: [],
				delete: [projectId],
				deleteAttachments: [],
				updateAttachments: [],
				update: []
			};
			const url = `${this.apiUrl}/${updateProjectEndPoint}`;
			const response = await this.makeRequest('Delete Project', url, 'POST', deletePayload);
			return (response as IProjectBatchResult) ?? null;
		} catch (e) {
			log.error('Delete Project failed: ', e);
			this.setError('Delete Project', null, e);
			return null;
		}
	}

	private async setProjectClosed(project: IProject, closed: boolean): Promise<IProjectBatchResult | null> {
		try {
			const updatedProject: IProject = { ...project, closed };
			if (closed) {
				// fromClosed is meaningful only on the restore update; a later
				// archive must not carry a stale value.
				delete updatedProject.fromClosed;
			} else {
				updatedProject.fromClosed = true;
			}
			const updatePayload: UpdatePayload = {
				add: [],
				addAttachments: [],
				delete: [],
				deleteAttachments: [],
				updateAttachments: [],
				update: [updatedProject]
			};
			const operation = closed ? 'Archive Project' : 'Restore Project';
			const url = `${this.apiUrl}/${updateProjectEndPoint}`;
			const response = await this.makeRequest(operation, url, 'POST', updatePayload);
			return (response as IProjectBatchResult) ?? null;
		} catch (e) {
			const operation = closed ? 'Archive Project' : 'Restore Project';
			log.error(`${operation} failed: `, e);
			this.setError(operation, null, e);
			return null;
		}
	}

	async getUpdatedTasks(since: number): Promise<{ update: ITask[], delete: string[] }> {
		try {
			log.debug('Get updated tasks', 'Since', since > 0 ? new Date(since).toISOString() : 'from the beginning of time.');
			const url = `${this.apiUrl}/${allTasksEndPoint}` + since;
			const response = await this.makeRequest('Get All Resources', url, 'GET', undefined);
			if (response) {
				const r = response as { checkPoint: number; syncTaskBean: { update: ITask[]; delete: string[] } };
				this._checkpoint = r.checkPoint;
				return {
					update: r.syncTaskBean.update,
					delete: r.syncTaskBean.delete
				};
			}
		} catch (e) {
			log.error('Get Updated Tasks failed: ', e);
			this.setError('Get All Resources', null, e);
		}
		return { update: [], delete: [] };
	}

	// RESOURCES =================================================================
	async getAllResources(): Promise<IBatch | null> {
		try {
			let retry = 10;
			while (retry > 0) {
				const checkpointDate = new Date(this._checkpoint);
				log.debug('Get All Resources', this._checkpoint ? 'as of: ' + checkpointDate.toISOString() : 'from the beginning of time. ');
				const url = `${this.apiUrl}/${allTasksEndPoint}` + this._checkpoint;
				const response = await this.makeRequest('Get All Resources', url, 'GET', undefined);
				if (response) {
					return response as IBatch;
				}
				retry -= 1;
				this.getPreviousCheckPoint();
			}
		} catch (e) {
			log.error('Get All Resources failed: ', e);
			this.setError('Get All Resources', null, e);
		}
		return null;
	}

	// TASKS =====================================================================
	async getTaskDetails(): Promise<ITask[]> {
		try {
			let retry = 10;
			while (retry > 0) {
				const url = `${this.apiUrl}/${allTasksEndPoint}` + this._checkpoint;
				const response = await this.makeRequest('Get Task Details', url, 'GET', undefined);
				if (response) {
					const r = response as { checkPoint: number; syncTaskBean: { update: ITask[] } };
					const numReturns = r.syncTaskBean.update.length;
					if (numReturns > 0) {
						if (getSettings().checkPoint != r.checkPoint) {
							this._checkpoint = r.checkPoint;
							getSettings().checkPoint = this._checkpoint;
							updateSettings({ checkPoint: this._checkpoint });
						}
						return r.syncTaskBean as unknown as ITask[];
					} else {
						retry -= 1;
						this.getPreviousCheckPoint();
					}
				} else {
					retry -= 1;
					this.getPreviousCheckPoint();
				}
			}
			return [];
		} catch (e) {
			log.error('Get Tasks Details failed: ', e);
			this.setError('Get Tasks', null, e);
			return [];
		}
	}


	//TODO: I believe this is a leftover. I further believe it can safely go away. But I don't believe it strongly
	//      enough to actually do the deletion.
	async getTasks(): Promise<ITask[]> {
		try {
			let retry = 3;
			while (retry > 0) {
				const url = `${this.apiUrl}/${allTasksEndPoint}` + this._checkpoint;
				const response = await this.makeRequest('Get Tasks', url, 'GET', undefined);
				if (response) {
					const r = response as { syncTaskBean: { update: ITask[] } };
					return r.syncTaskBean.update;
				} else {
					if (retry > 0) {
						this.getPreviousCheckPoint();
						retry = retry - 1;
					} else {
						return [];
					}
				}
			}
			return [];
		} catch (e) {
			log.error('Get Tasks failed: ', e);
			this.setError('Get Tasks', null, e);
			return [];
		}
	}

	async getTask(taskID: string, projectID: string | undefined | null): Promise<ITask | null> {
		try {
			let url = `${this.apiUrl}/${TaskEndPoint}/${taskID}`;


			if (projectID) {
				const projectParam = `?projectID=${projectID}`;
				url = url + projectParam;
			}
			const response = await this.makeRequest('Get Tasks', url, 'GET', undefined);
			if (response) {
				return response as ITask;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Get Tasks failed: ', e);
			this.setError('Get Tasks', null, e);
			return null;
		}
	}

	async getAllCompletedItems(): Promise<ITask[]> {
		try {
			const url = `${this.apiUrl}/${getAllCompletedItems}`;
			const response = await this.makeRequest('Get All Completed Items', url, 'GET', undefined);
			if (response) {
				return (response as { syncTaskBean: { update: ITask[] } }).syncTaskBean.update;
			} else {
				return [];
			}
		} catch (e) {
			log.error('Get All Completed Items failed: ', e);
			this.setError('Get All Completed Tasks', null, e);
			return [];
		}
	}

	async addTask(task: ITask): Promise<unknown> {
		try {
			let bIsAllDay = true;
			if (task.isAllDay == null) {
				bIsAllDay = true;
			} else {
				bIsAllDay = task.isAllDay;
			}
			// Canonical positive triggers (e.g. TRIGGER:PT30M, TRIGGER:P1D)
			// for both the singular and plural reminder fields.
			const triggers = (task.reminders || []).map(r => normalizeTrigger(r.trigger));
			const thisTask = {
				id: task.id ? task.id : ObjectID().toHexString(),
				projectId: task.projectId ? task.projectId : this.inboxProperties.id,
				sortOrder: task.sortOrder ? task.sortOrder : this.inboxProperties.sortOrder,
				title: task.title,
				content: task.content ? task.content : '',
				desc: task.desc ? task.desc : '',
				startDate: task.startDate ? task.startDate : null as unknown as string,
				dueDate: task.dueDate ? task.dueDate : null as unknown as string,
				timeZone: task.timeZone,
				isAllDay: bIsAllDay,
				// Send the completion time so a completed task's completion
				// date survives a push. Omitting it makes TickTick reset the
				// date to "now" (issue #209).
				completedTime: task.completedTime ?? null,
				// POST /task uses the legacy web API's native {id, trigger}
				// reminder shape (same as batch/check). Generate reminder ids
				// client-side, matching the TickTick/Dida web client. The singular
				// `reminder` field must carry the first (or only) trigger.
				reminder: triggers[0] || task.reminder || null,
				reminders: triggers.map(t => ({ id: ObjectID().toHexString(), trigger: t })),
				repeatFlag: task.repeatFlag ? task.repeatFlag : null as unknown as string,
				priority: task.priority ? task.priority : 0,
				status: normalizeTaskStatus(task.status),
				items: task.items ? task.items : [],
				progress: task.progress ? task.progress : 0,
				modifiedTime: task.modifiedTime ? task.modifiedTime : new Date().toISOString().replace('Z', '+0000'),
				deleted: task.deleted ? task.deleted : 0,
				assignee: task.assignee ? task.assignee : null,
				isDirty: task.isDirty ? task.isDirty as boolean : true,
				local: task.local ? task.local as boolean : true,
				remindTime: task.remindTime ? task.remindTime : null as unknown as string,
				tags: task.tags ? task.tags : [],
				childIds: task.childIds ? task.childIds : [],
				parentId: task.parentId ? task.parentId : null as unknown as string
			} as unknown as ITask;

			const url = `${this.apiUrl}/${TaskEndPoint}`;
			// TEMP DEBUG: dump the exact create payload sent to POST /task.
			// log.info('Add Task payload:', JSON.stringify(thisTask, null, 2));
			const response = await this.makeRequest('Add Task', url, 'POST', thisTask);
			// TEMP DEBUG: dump the raw response (and the API error when rejected).
			// log.info('Add Task response:', JSON.stringify(response), this.lastError ? `lastError: ${JSON.stringify(this.lastError)}` : '');
			if (response) {
				// POST /task sometimes wraps the created task in {ok, result} —
				// unwrap it so callers get the task object directly.
				const raw = response as { ok?: boolean; result?: { sortOrder?: number } };
				const created = raw.ok && raw.result ? raw.result : response;
				this.inboxProperties.sortOrder = ((created as { sortOrder?: number }).sortOrder ?? 0) - 1;

				return created;
			} else {
				return [];
			}
		} catch (e) {
			log.error('Add Task failed: ', e);
			this.setError('Add Task', null, e);
			return [];
		}

	}

	async updateTask(jsonOptions: ITask): Promise<unknown> {
		try {
			let bIsAllDay = true;
			if (jsonOptions.isAllDay == null) {
				bIsAllDay = true;
			} else {
				bIsAllDay = jsonOptions.isAllDay;
			}
			const thisTask = {
				id: jsonOptions.id ? jsonOptions.id : ObjectID().toHexString(),
				projectId: jsonOptions.projectId ? jsonOptions.projectId : this.inboxProperties.id,
				sortOrder: jsonOptions.sortOrder ? jsonOptions.sortOrder : this.inboxProperties.sortOrder,
				title: jsonOptions.title,
				content: jsonOptions.content ? jsonOptions.content : '',
				desc: jsonOptions.desc ? jsonOptions.desc : '',
				startDate: jsonOptions.startDate ? jsonOptions.startDate : null as unknown as string,
				dueDate: jsonOptions.dueDate ? jsonOptions.dueDate : null as unknown as string,
				timeZone: jsonOptions.timeZone,
				isAllDay: bIsAllDay,
				// Send the completion time so a completed task's completion
				// date survives a push. Omitting it makes TickTick reset the
				// date to "now" (issue #209).
				completedTime: jsonOptions.completedTime ?? null,
				// Populated from the first trigger in the reminders array,
				// matching the legacy create path. Without this, TickTick
				// silently drops all reminders on update.
				reminder: jsonOptions.reminders?.[0] ? normalizeTrigger(jsonOptions.reminders[0].trigger) : (jsonOptions.reminder || null),
				// batch/task uses the {id, trigger} object form returned by the web sync API.
				// Existing reminders keep their TickTick id; new ones get a client-generated
				// ObjectId, matching reminders created by the TickTick/Dida web client.
				// Triggers are normalized to the positive canonical form TickTick accepts.
				reminders: (jsonOptions.reminders || []).map(r => ({
					id: r.id || ObjectID().toHexString(),
					trigger: r.id ? r.trigger : normalizeTrigger(r.trigger),
				})),
				repeatFlag: jsonOptions.repeatFlag ? jsonOptions.repeatFlag : null as unknown as string,
				priority: jsonOptions.priority ? jsonOptions.priority : 0,
				status: normalizeTaskStatus(jsonOptions.status),
				items: jsonOptions.items ? jsonOptions.items : [],
				progress: jsonOptions.progress ? jsonOptions.progress : 0,
				modifiedTime: jsonOptions.modifiedTime ? jsonOptions.modifiedTime : new Date().toISOString().replace('Z', '+0000'),
				deleted: jsonOptions.deleted ? jsonOptions.deleted : 0,
				assignee: jsonOptions.assignee ? jsonOptions.assignee : null,
				isDirty: jsonOptions.isDirty ? jsonOptions.isDirty as boolean : true,
				local: jsonOptions.local ? jsonOptions.local as boolean : true,
				remindTime: jsonOptions.remindTime ? jsonOptions.remindTime : null as unknown as string,
				tags: jsonOptions.tags ? jsonOptions.tags : [],
				childIds: jsonOptions.childIds ? jsonOptions.childIds : [],
				parentId: jsonOptions.parentId ? jsonOptions.parentId : null as unknown as string
			} as unknown as ITask;

			const updatePayload: UpdatePayload = {
				add: [],
				addAttachments: [],
				delete: [],
				deleteAttachments: [],
				updateAttachments: [],
				update: [thisTask]
			};
			const url = `${this.apiUrl}/${updateTaskEndPoint}`;
			const response = await this.makeRequest('Update Task', url, 'POST', updatePayload);
			if (response) {
				return response;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Update Task failed: ', e);
			this.setError('Update Task', null, e);
			return null;
		}
	}


	async deleteTask(deleteTaskId: string, deletedTaskprojectId: string): Promise<unknown> {
		if (!deleteTaskId || !deletedTaskprojectId) {
			throw new Error('Both Task Id and Project ID are required for a delete, otherwise TickTick will fail silently.');
		}
		try {
			const taskToDelete = { taskId: deleteTaskId, projectId: deletedTaskprojectId };

			const deletePayload: UpdatePayload = {
				add: [],
				addAttachments: [],
				delete: [taskToDelete],
				deleteAttachments: [],
				updateAttachments: [],
				update: []
			};

			const url = `${this.apiUrl}/${updateTaskEndPoint}`;
			const response = await this.makeRequest('Delete Task', url, 'POST', deletePayload);
			if (response) {
				const r = response as { sortOrder: number };
				this.inboxProperties.sortOrder = r.sortOrder - 1;
				return response;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Delete Task  failed: ', e);
			this.setError('Delete Task Tasks', null, e);
			return null;
		}
	}

	async batchUpdate(payload: { add?: unknown[]; update?: unknown[]; delete?: unknown[] }): Promise<unknown> {
		try {
			const updatePayload: UpdatePayload = {
				add: payload.add || [],
				addAttachments: [],
				delete: payload.delete || [],
				deleteAttachments: [],
				updateAttachments: [],
				update: payload.update || []
			};
			const url = `${this.apiUrl}/${updateTaskEndPoint}`;
			const response = await this.makeRequest('Batch Update', url, 'POST', updatePayload);
			return response;
		} catch (e) {
			log.error('Batch Update failed: ', e);
			this.setError('Batch Update', null, e);
			return null;
		}
	}


	async exportData(): Promise<string | null> {
		try {
			const url = `${this.apiUrl}/${exportData}`;
			const response = await this.makeRequest('Export', url, 'GET', undefined);
			if (response) {
				let body = response as string;
				body = body.substring(1);
				body = body.substring(0, body.length - 1);

				body = body.replace(/\\"/g, '"');
				body = body.replace(/\\n/g, '\n');

				return body;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Export failed: ', e);
			this.setError('Export', null, e);
			return null;
		}
	}


	async projectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<string | null> {
		try {
			const url = `${this.apiUrl}/${projectMove}`;

			const projectMovePayload = [{
				fromProjectId: fromProjectId,
				toProjectId: toProjectId,
				taskId: taskId,
				sortOrder: this.inboxProperties.sortOrder
			}];

			const response = await this.makeRequest('Project Move', url, 'POST', projectMovePayload);
			if (response) {
				const r = response as { sortOrder: number };
				this.inboxProperties.sortOrder = r.sortOrder - 1;
				return response as string;
			} else {
				return null;
			}
		} catch (e) {
			log.error('Project Move failed: ', e);
			this.setError('Project Move', null, e);
			return null;
		}
	}

	async parentMove(taskId: string, newParentId: string, projectId: string): Promise<string | null> {
		try {
			const url = `${this.apiUrl}/${parentMove}`;
			const parentMovePayLoad = [{
				parentId: newParentId, projectId: projectId, taskId: taskId
			}];

			const response = await this.makeRequest('Project Move', url, 'POST', parentMovePayLoad);
			if (response) {
				const r = response as { sortOrder: number };
				this.inboxProperties.sortOrder = r.sortOrder - 1;
				return response as string;
			}
			return null;
		} catch (e) {
			log.error('Parent Move failed: ', e);
			this.setError('Parent Move', null, e);
			return null;
		}
	}

	async makeRequest(operation: string, url: string, method: string, body: unknown = undefined): Promise<unknown> {

		this.lastError = undefined;
		try {
			let requestOptions: RequestUrlParam | undefined;
			if (operation == 'Login') {
				requestOptions = this.createLoginRequestOptions(url, body);
			} else {
				if (!this.cookieHeader) {
					this.cookieHeader = readCookieHeader(this.cookieStorageKey);
				}
				requestOptions = this.createRequestOptions(method, url, body);
			}
			const result = await requestUrl(requestOptions);
			if (result.status != 200) {
				this.setError(operation, result, null);
				return null;
			}
			const setCookie = result.headers['set-cookie'];
			this.cookies = Array.isArray(setCookie)
				? setCookie.map(String)
				: setCookie ? [String(setCookie)] : [];
			// Only replace the stored header when the server actually sent cookies;
			// otherwise an empty response would clobber this vault's session header.
			if (this.cookies.length > 0) {
				this.cookieHeader = this.cookies.join('; ') + ';';
				writeCookieHeader(this.cookieStorageKey, this.cookieHeader);
			}
			// Parse once at the API boundary; requestUrl's `json` getter is typed `any`.
			return result.text ? (JSON.parse(result.text) as unknown) : null;
		} catch (error) {
			this.setError(operation, null, error);
			log.error(error);
			return null;
		}

	}

	private createLoginRequestOptions(url: string, body: unknown) {
		const headers = {
			'Accept': '*/*',
			'x-device': this.deviceAgent,
			'Content-Type': 'application/json',
			'X-Requested-With': 'XMLHttpRequest',
			'User-Agent': this.userAgent,
			'Origin': this.originUrl,
			'Referer': `${this.originUrl}/signin`
		};

		const options: RequestUrlParam = {
			method: 'POST',
			url: url,
			headers: headers,
			contentType: 'application/json',
			body: body ? JSON.stringify(body) : undefined,
			throw: false
		};
		return options;
	}

	private createRequestOptions(method: string, url: string, body: unknown) {
		// this.token is authoritative for the session; keep any other cookies
		// collected from set-cookie responses without duplicating `t=`.
		const otherCookies = this.cookieHeader
			.split(';')
			.map(part => part.trim())
			.filter(part => part.length > 0 && !part.startsWith('t='))
			.join('; ');
		const cookieHeader = `t=${this.token};` + (otherCookies ? otherCookies + ';' : '');
		let headers = {
			'Content-Type': 'application/json',
			'User-Agent': `${this.userAgent}`,
			'x-device': `${this.deviceAgent}`,
			'Cookie': cookieHeader,
			't': `${this.token}`
		};
		const options: RequestUrlParam = {
			method: method,
			url: url,
			headers: headers,
			contentType: 'application/json',
			body: body ? JSON.stringify(body) : undefined,
			throw: false
		};
		return options;
	}

	private setError(operation: string,
					 response: RequestUrlResponse | null,
					 error: unknown) {
		if (response) {
			const statusCode = response.status;
			let errorMessage: unknown;
			if (statusCode == 429) {
				errorMessage = 'Error: ' + statusCode + ' TickTick reporting too many requests.';
				this._lastError = { operation, statusCode, errorMessage };
			} else {
				try {
					errorMessage = JSON.parse(response.text) as unknown;
				} catch {
					log.debug('Bad JSON response');
					log.debug('Trying text.');
					try {
						errorMessage = this.extractTitleContent(response.text);
						log.error('Error: ', errorMessage);
					} catch {
						log.debug('Bad text response');
						log.debug('No error message.');
						errorMessage = 'No Error message received.';
					}
				}
				this._lastError = { operation, statusCode, errorMessage };
			}
		} else {
			let errorMessage: unknown;
			let statusCode = 666;

			if (error) {
				errorMessage = error;
			} else {
				errorMessage = 'Unknown Error';
			}
			log.error(operation, errorMessage);
			this._lastError = { operation, statusCode, errorMessage };
		}
	}

	private getPreviousCheckPoint() {
		let dtDate = new Date();
		dtDate.setDate(dtDate.getDate() - 15);
		this._checkpoint = dtDate.getTime();
		log.debug('Checkpoint has been changed.', this._checkpoint);
		return this._checkpoint;
	}

	private extractTitleContent(inputString: string) {
		const startTag = '<title>';
		const endTag = '</title>';
		const startIndex = inputString.indexOf(startTag) + startTag.length;
		const endIndex = inputString.indexOf(endTag);

		return inputString.substring(startIndex, endIndex);
	}

	private getUserAgent() {
		return _userAgent;
	}

	private getXDevice() {
		const randomID = this.generateRandomID();
		const randomVersion = 8285;

		let xDeviceObject = {
			platform: 'web',
			os: 'Windows 10',
			device: 'Firefox 162.0',
			name: '',
			version: randomVersion,
			id: randomID,
			channel: 'website',
			campaign: '',
			websocket: ''
		};

		return JSON.stringify(xDeviceObject);
	}

	private getPlatform() {
		if (Platform.isIosApp) {
			return 'ios';
		} else if (Platform.isAndroidApp) {
			return 'android';
		} else if (Platform.isMacOS) {
			return 'macOS';
		} else if (Platform.isWin) {
			return 'windows';
		} else if (Platform.isLinux) {
			return 'linux';
		} else if (Platform.isSafari) {
			return 'safari';
		}
	}

	private reset() {
		this._checkpoint = this.getPreviousCheckPoint();
	}

	private generateRandomID() {

		let result = window.localStorage.getItem('TTS_UniqueID');

		if (result) {
			if (result.includes('-')) {
				window.localStorage.removeItem('TTS_UniqueID');
				result = null;
			}
		}

		if (!result) {
			const prefix = '66';
			const length = 24;
			const characters = '0123456789abcdef';

			result = prefix;

			const remainingLength = length - prefix.length;

			for (let i = 0; i < remainingLength; i++) {
				const randomIndex = Math.floor(Math.random() * characters.length);
				result += characters[randomIndex];
			}
			window.localStorage.setItem('TTS_UniqueID', result);
		}

		return result;
	}

	private generateRandomVersion() {
		let number: number;
		do {
			number = Math.floor(Math.random() * 4000) + 6000;
		} while (number < 6000 || number > 9999);
		return number;
	}
}
