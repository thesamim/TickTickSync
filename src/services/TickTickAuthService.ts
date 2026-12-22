import { Notice } from 'obsidian';
import type TickTickSync from '@/main';
import { Tick } from '@/api';
import { getTick } from '@/api/tick_singleton_factory';
import { FileOperation } from '@/fileOperation';
import { getSettings, updateSettings } from '@/settings';
import log from '@/utils/logger';

/**
 * Owns TickTick API construction, login, and the initialization state that the
 * plugin lifecycle reads from `TickTickService`.
 */
export class TickTickAuthService {
	api?: Tick;
	fileOperation?: FileOperation;
	initialized = false;

	constructor(private readonly plugin: TickTickSync) {}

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
			this.initialized = true;
			return true;
		} catch (error) {
			log.error('Error on initialization: ', error);
		}
		return false;
	}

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
}
