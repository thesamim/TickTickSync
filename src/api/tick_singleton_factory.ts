// Centralized singleton factory for Tick instances.
// Keeps exactly one Tick and updates its mutable fields when called again.

import { Tick } from '@/api';
import { readCookieHeader } from '@/utils/login/session-storage';

type TickInitOptions = {
	baseUrl?: string;
	token?: string;
	checkPoint?: number;
	username?: string;
	password?: string;
	cookieStorageKey?: string;
};

let tickInstance: Tick | null = null;

export function getTick(options: TickInitOptions = {}): Tick {
	if (!tickInstance) {
		tickInstance = new Tick({
			baseUrl: options.baseUrl,
			token: options.token ?? '',
			checkPoint: options.checkPoint ?? 0,
			username: options.username,
			password: options.password,
			cookieStorageKey: options.cookieStorageKey
		});
		return tickInstance;
	}

	let reloadCookies = false;

	// Cookie state belongs to a specific vault; switching vault keys or accounts
	// must not carry the previous header over.
	if (typeof options.cookieStorageKey === 'string' && options.cookieStorageKey !== tickInstance.cookieStorageKey) {
		tickInstance.cookieStorageKey = options.cookieStorageKey;
		reloadCookies = true;
	}
	if (typeof options.token === 'string' && options.token !== tickInstance.token) {
		tickInstance.token = options.token;
		reloadCookies = true;
	}
	if (reloadCookies) {
		tickInstance.cookies = [];
		tickInstance.cookieHeader = options.token ? readCookieHeader(tickInstance.cookieStorageKey) : '';
	}
	if (typeof options.checkPoint === 'number') {
		tickInstance.checkpoint = options.checkPoint;
	}
	if (typeof options.username === 'string') {
		tickInstance.username = options.username;
	}
	if (typeof options.password === 'string') {
		tickInstance.password = options.password;
	}
	// If baseUrl changes, recompute URLs similarly to constructor
	if (typeof options.baseUrl === 'string' && options.baseUrl.length > 0) {
		const baseUrl = options.baseUrl;
		tickInstance.apiUrl = `${tickInstance.apiProtocol}${baseUrl}${tickInstance.apiVersion}`;
		tickInstance.loginUrl = `${tickInstance.protocol}${baseUrl}${tickInstance.apiVersion}`;
		(tickInstance as unknown as { originUrl: string }).originUrl = `${tickInstance.protocol}${baseUrl}`;
	}

	return tickInstance;
}
