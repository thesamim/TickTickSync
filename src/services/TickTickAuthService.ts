import { Notice } from 'obsidian';
import type TickTickSync from '@/main';
import { Tick } from '@/api';
import { getTick } from '@/api/tick_singleton_factory';
import { FileOperation } from '@/fileOperation';
import { getSettings } from '@/settings';
import log from '@/utils/logger';
import { getCookieStorageKey } from '@/utils/login/session-storage';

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
				checkPoint: getSettings().checkPoint,
				cookieStorageKey: getCookieStorageKey(this.plugin.app, getSettings().baseURL)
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
				checkPoint: 0,
				cookieStorageKey: getCookieStorageKey(this.plugin.app, baseUrl || getSettings().baseURL)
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
			// Login persistence (including checkpoint/default project) is handled
			// centrally by saveLoginInfo so a cancelled account switch cannot
			// partially change this vault's settings.
			return result;
		} catch (error) {
			log.error('Error on login: ', error);
		}
		return null;
	}
}
