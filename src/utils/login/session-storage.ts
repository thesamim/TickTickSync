import type { App } from 'obsidian';

/**
 * Vault- and host-scoped cookie/session identifiers.
 *
 * Obsidian loads every vault in the same Electron renderer origin, so
 * `window.localStorage` and Electron's default session are shared process-wide.
 * Keys and BrowserWindow partitions must therefore include a stable identifier
 * for the vault (and the TickTick host) to keep accounts isolated.
 */
const LEGACY_COOKIE_KEY = 'TTS_Cookies';
const COOKIE_KEY_PREFIX = 'TTS_Cookies_';
const PARTITION_PREFIX = 'persist:tts-auth-';

function hashString(input: string): string {
	// FNV-1a, synchronous and free of Node built-ins so it works on desktop and mobile.
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

function getVaultIdentity(app: App | null | undefined): string {
	const vault = app?.vault as
		| { adapter?: { basePath?: string }; getName?: () => string }
		| undefined;
	const basePath = vault?.adapter?.basePath;
	if (basePath) return basePath;
	if (typeof vault?.getName === 'function') return vault.getName();
	return 'default-vault';
}

export function getVaultSessionId(app: App | null | undefined, host: string): string {
	return hashString(`${getVaultIdentity(app)}|${host || 'ticktick.com'}`);
}

export function getCookieStorageKey(app: App | null | undefined, host: string): string {
	return `${COOKIE_KEY_PREFIX}${getVaultSessionId(app, host)}`;
}

export function getSessionPartition(app: App | null | undefined, host: string): string {
	return `${PARTITION_PREFIX}${getVaultSessionId(app, host)}`;
}

/** Format a harvested Electron cookie for the plugin's Cookie header. */
export function formatCookieHeader(name: string, value: string): string {
	return `${name}=${value};`;
}

/**
 * Decide whether a new login would replace a different TickTick account in
 * this vault. Applies to both Regular Login and SSO/web login.
 */
export function isAccountSwitch(params: {
	existingToken?: string | null;
	existingInboxId?: string | null;
	wasLoggedIn?: boolean;
	newToken?: string | null;
	newInboxId?: string | null;
}): boolean {
	if (!params.newToken) return false;
	if (params.existingInboxId) return params.existingInboxId !== params.newInboxId;
	return !!(params.wasLoggedIn || params.existingToken) && params.existingToken !== params.newToken;
}

/**
 * Read the cookie header for this vault. Existing single-vault users inherit
 * their legacy `TTS_Cookies` value once; subsequent writes stay vault-scoped.
 */
export function readCookieHeader(key: string): string {
	try {
		const stored = window.localStorage.getItem(key);
		if (stored !== null) return stored;
		if (key !== LEGACY_COOKIE_KEY) {
			const legacy = window.localStorage.getItem(LEGACY_COOKIE_KEY);
			if (legacy) {
				writeCookieHeader(key, legacy);
				return legacy;
			}
		}
	} catch {
		// localStorage may be unavailable; caller falls back to its in-memory header.
	}
	return '';
}

export function writeCookieHeader(key: string, header: string): void {
	try {
		window.localStorage.setItem(key, header);
	} catch {
		// ignore storage errors
	}
}

/** Remove this vault's cookie header and the legacy shared key on logout. */
export function clearCookieHeader(key: string): void {
	try {
		window.localStorage.removeItem(key);
		window.localStorage.removeItem(LEGACY_COOKIE_KEY);
	} catch {
		// ignore storage errors
	}
}
