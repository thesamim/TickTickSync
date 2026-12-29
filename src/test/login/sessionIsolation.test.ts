import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { Tick } from '@/api';
import { DesktopAuth, clearAuthPartition } from '@/utils/login/desktop_authenticator';
import {
	clearCookieHeader,
	formatCookieHeader,
	getCookieStorageKey,
	getSessionPartition,
	getVaultSessionId,
	isAccountSwitch,
	readCookieHeader,
	writeCookieHeader
} from '@/utils/login/session-storage';

const BrowserWindowMock = vi.fn();
const clearStorageDataMock = vi.fn().mockResolvedValue(undefined);
const cookiesGetMock = vi.fn();
const fromPartitionMock = vi.fn(() => ({ clearStorageData: clearStorageDataMock }));

vi.mock('obsidian', () => ({
	Notice: class {},
	Platform: { isDesktopApp: true, isAndroidApp: false, isIosApp: false },
	requestUrl: vi.fn(),
}));

vi.mock('@/settings', () => ({
	getSettings: vi.fn(() => ({ debugMode: false })),
	updateSettings: vi.fn(),
}));

type FakeApp = { vault: { adapter: { basePath: string }; getName: () => string } };
const vaultA = { vault: { adapter: { basePath: '/vaults/A' }, getName: () => 'A' } } as unknown as FakeApp;
const vaultB = { vault: { adapter: { basePath: '/vaults/B' }, getName: () => 'B' } } as unknown as FakeApp;

function installElectronMock(): void {
	(window as unknown as { require?: (mod: string) => unknown }).require = () => ({
		BrowserWindow: BrowserWindowMock,
		session: { fromPartition: fromPartitionMock },
	});
}

function makeBrowserWindow(flags: { f: boolean; c: boolean } = { f: false, c: false }): unknown {
	const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
	const webContents = {
		on: (event: string, handler: (...args: unknown[]) => void) => {
			listeners.set(event, [...(listeners.get(event) ?? []), handler]);
		},
		removeAllListeners: (event: string) => listeners.delete(event),
		executeJavaScript: vi.fn(async (code: string) => code.includes('__TTS_FINISH') ? { ...flags } : undefined),
		insertCSS: vi.fn(),
		setWindowOpenHandler: vi.fn(),
		isDestroyed: () => false,
		session: {
			cookies: { get: cookiesGetMock },
			clearStorageData: clearStorageDataMock,
		},
		emit: (event: string, ...args: unknown[]) => {
			for (const handler of listeners.get(event) ?? []) handler(...args);
		},
	};
	return {
		webContents,
		on: vi.fn(),
		removeAllListeners: vi.fn(),
		isDestroyed: () => false,
		close: vi.fn(),
		loadURL: vi.fn(async () => {
			// Simulate redirect into the TickTick web app after sign-in.
			webContents.emit('did-navigate', {}, 'https://ticktick.com/webapp');
		}),
	};
}

describe('vault-scoped session identifiers', () => {
	it('derives distinct, deterministic ids, cookie keys and partitions per vault and host', () => {
		expect(getVaultSessionId(vaultA, 'ticktick.com')).toBe(getVaultSessionId(vaultA, 'ticktick.com'));
		expect(getVaultSessionId(vaultA, 'ticktick.com')).not.toBe(getVaultSessionId(vaultB, 'ticktick.com'));
		expect(getVaultSessionId(vaultA, 'ticktick.com')).not.toBe(getVaultSessionId(vaultA, 'dida365.com'));
		expect(getCookieStorageKey(vaultA, 'ticktick.com')).not.toBe(getCookieStorageKey(vaultB, 'ticktick.com'));
		expect(getSessionPartition(vaultA, 'ticktick.com')).not.toBe(getSessionPartition(vaultB, 'ticktick.com'));
		expect(getSessionPartition(vaultA, 'ticktick.com')).toMatch(/^persist:tts-auth-[0-9a-f]{8}$/);
	});

	it('keeps cookie headers isolated in localStorage and clears the legacy key on logout', () => {
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');
		const keyB = getCookieStorageKey(vaultB, 'ticktick.com');

		writeCookieHeader(keyA, formatCookieHeader('t', 'account-1'));
		expect(readCookieHeader(keyA)).toBe('t=account-1;');
		expect(readCookieHeader(keyB)).toBe('');

		writeCookieHeader(keyB, formatCookieHeader('t', 'account-2'));
		expect(readCookieHeader(keyA)).toBe('t=account-1;');
		expect(readCookieHeader(keyB)).toBe('t=account-2;');

		clearCookieHeader(keyA);
		expect(readCookieHeader(keyA)).toBe('');
		expect(readCookieHeader(keyB)).toBe('t=account-2;');
	});

	it('migrates a legacy shared cookie into the vault-scoped key once', () => {
		window.localStorage.clear();
		window.localStorage.setItem('TTS_Cookies', 't=legacy;');
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');

		expect(readCookieHeader(keyA)).toBe('t=legacy;');
		expect(window.localStorage.getItem(keyA)).toBe('t=legacy;');
	});

	it('does not apply a legacy cookie to a different vault', () => {
		window.localStorage.clear();
		window.localStorage.setItem('TTS_Cookies', 't=legacy;');
		const keyB = getCookieStorageKey(vaultB, 'ticktick.com');
		writeCookieHeader(keyB, 't=account-2;');

		expect(readCookieHeader(keyB)).toBe('t=account-2;');
	});
});

describe('DesktopAuth partition isolation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.localStorage.clear();
		installElectronMock();
		BrowserWindowMock.mockImplementation(makeBrowserWindow);
		cookiesGetMock.mockResolvedValue([{ name: 't', value: 'session-cookie' }]);
	});

	it('opens the login window in the vault-specific partition and harvests from that session', async () => {
		const auth = new DesktopAuth(vaultA, 'ticktick.com');
		const cookie = await auth.authenticate();

		expect(auth.partition).toBe(getSessionPartition(vaultA, 'ticktick.com'));
		expect(BrowserWindowMock).toHaveBeenCalledOnce();
		expect(BrowserWindowMock.mock.calls[0][0].webPreferences.partition).toBe(auth.partition);
		expect(cookiesGetMock).toHaveBeenCalledWith({ url: 'https://ticktick.com/' });
		expect(cookie).toEqual({ name: 't', value: 'session-cookie' });
	});

	it('uses different partitions for different vaults', async () => {
		const authA = new DesktopAuth(vaultA, 'ticktick.com');
		const authB = new DesktopAuth(vaultB, 'ticktick.com');
		await authA.authenticate();
		await authB.authenticate();

		expect(BrowserWindowMock.mock.calls[0][0].webPreferences.partition).toBe(authA.partition);
		expect(BrowserWindowMock.mock.calls[1][0].webPreferences.partition).toBe(authB.partition);
		expect(authA.partition).not.toBe(authB.partition);
	});

	it('clears only the requested partition on logout', async () => {
		await clearAuthPartition(vaultA, 'ticktick.com');

		expect(fromPartitionMock).toHaveBeenCalledWith(getSessionPartition(vaultA, 'ticktick.com'));
		expect(clearStorageDataMock).toHaveBeenCalledWith({
			storages: ['cookies', 'localstorage', 'sessionstorage']
		});
		expect(BrowserWindowMock).not.toHaveBeenCalled();
	});

	it('clears the vault partition and waits for Finish when switching accounts', async () => {
		vi.useFakeTimers();
		try {
			const flags = { f: false, c: false };
			BrowserWindowMock.mockImplementation(function () { return makeBrowserWindow(flags); });
			cookiesGetMock.mockResolvedValue([{ name: 't', value: 'new-account-cookie' }]);

			const auth = new DesktopAuth(vaultA, 'ticktick.com');
			const promise = auth.authenticate({ forceSignIn: true });
			await vi.advanceTimersByTimeAsync(0);

			expect(fromPartitionMock).toHaveBeenCalledWith(getSessionPartition(vaultA, 'ticktick.com'));
			// Auto-grab must not harvest the previous account on redirect.
			expect(cookiesGetMock).not.toHaveBeenCalled();

			flags.f = true;
			await vi.advanceTimersByTimeAsync(500);
			await expect(promise).resolves.toEqual({ name: 't', value: 'new-account-cookie' });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('account switch confirmation (regular and web login)', () => {
	it('requires confirmation when the inboxId differs from the stored one', () => {
		expect(isAccountSwitch({
			existingToken: 'old', existingInboxId: 'inbox-1',
			newToken: 'new', newInboxId: 'inbox-2', wasLoggedIn: true
		})).toBe(true);
		expect(isAccountSwitch({
			existingToken: 'old', existingInboxId: 'inbox-1',
			newToken: 'new', newInboxId: 'inbox-2', wasLoggedIn: false
		})).toBe(true);
	});

	it('requires confirmation when no inboxId was stored but the vault is logged in', () => {
		expect(isAccountSwitch({
			existingToken: 'old', existingInboxId: '',
			newToken: 'new', newInboxId: 'inbox-2', wasLoggedIn: true
		})).toBe(true);
		expect(isAccountSwitch({
			existingToken: null, existingInboxId: null,
			newToken: 'new', newInboxId: 'inbox-2', wasLoggedIn: true
		})).toBe(true);
	});

	it('does not prompt on a fresh login, same-account re-login, or logout', () => {
		expect(isAccountSwitch({
			existingToken: null, existingInboxId: '',
			newToken: 'new', newInboxId: 'inbox-2', wasLoggedIn: false
		})).toBe(false);
		expect(isAccountSwitch({
			existingToken: 'old', existingInboxId: 'inbox-1',
			newToken: 'fresh-token', newInboxId: 'inbox-1', wasLoggedIn: true
		})).toBe(false);
		expect(isAccountSwitch({
			existingToken: 'old', existingInboxId: 'inbox-1',
			newToken: null, newInboxId: null, wasLoggedIn: true
		})).toBe(false);
	});
});

describe('Tick cookie header isolation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.localStorage.clear();
	});

	it('reads and writes per-vault localStorage keys and never clobbers on empty set-cookie', async () => {
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');
		const keyB = getCookieStorageKey(vaultB, 'ticktick.com');
		const apiA = new Tick({ token: 'token-a', baseUrl: 'ticktick.com', cookieStorageKey: keyA });
		const apiB = new Tick({ token: 'token-b', baseUrl: 'ticktick.com', cookieStorageKey: keyB });
		apiA.setCookieHeader(formatCookieHeader('t', 'token-a'));
		apiB.setCookieHeader(formatCookieHeader('t', 'token-b'));

		vi.mocked(requestUrl).mockResolvedValue({ status: 200, text: '{}', headers: {} } as never);

		await apiA.getUserStatus();
		await apiB.getUserStatus();

		expect(requestUrl.mock.calls[0][0].headers['Cookie']).toBe('t=token-a;');
		expect(requestUrl.mock.calls[1][0].headers['Cookie']).toBe('t=token-b;');
		expect(readCookieHeader(keyA)).toBe('t=token-a;');
		expect(readCookieHeader(keyB)).toBe('t=token-b;');
	});

	it('persists set-cookie responses to the vault-scoped key only', async () => {
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');
		const keyB = getCookieStorageKey(vaultB, 'ticktick.com');
		const apiA = new Tick({ token: 'token-a', baseUrl: 'ticktick.com', cookieStorageKey: keyA });
		vi.mocked(requestUrl).mockResolvedValue({
			status: 200,
			text: '{}',
			headers: { 'set-cookie': ['foo=bar; Path=/'] },
		} as never);

		await apiA.getUserStatus();

		expect(readCookieHeader(keyA)).toBe('foo=bar; Path=/;');
		expect(readCookieHeader(keyB)).toBe('');
		expect(window.localStorage.getItem('TTS_Cookies')).toBeNull();
	});

	it('does not persist a header before account-switch confirmation when told not to', () => {
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');
		const apiA = new Tick({ token: 'token-a', baseUrl: 'ticktick.com', cookieStorageKey: keyA });
		apiA.setCookieHeader(formatCookieHeader('t', 'pending-account'), false);

		expect(apiA.cookieHeader).toBe('t=pending-account;');
		expect(window.localStorage.getItem(keyA)).toBeNull();
	});

	it('clears both the in-memory header and the vault-scoped storage on logout', () => {
		const keyA = getCookieStorageKey(vaultA, 'ticktick.com');
		const apiA = new Tick({ token: 'token-a', baseUrl: 'ticktick.com', cookieStorageKey: keyA });
		window.localStorage.setItem('TTS_Cookies', 't=legacy;');
		apiA.setCookieHeader(formatCookieHeader('t', 'token-a'));

		apiA.clearCookieHeader();

		expect(apiA.cookieHeader).toBe('');
		expect(readCookieHeader(keyA)).toBe('');
		expect(window.localStorage.getItem('TTS_Cookies')).toBeNull();
	});
});
