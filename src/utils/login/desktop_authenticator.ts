import { Notice, type App } from 'obsidian';
import { CookieUtils, type CookieData } from './cookie-utils';
import { getSessionPartition } from './session-storage';
import { getSettings } from '@/settings';

type SessionCookie = { name: string; value: string };

interface ElectronWebContents {
  on(event: string, handler: (...args: unknown[]) => void): void;
  removeAllListeners?(event: string): void;
  executeJavaScript(code: string): Promise<unknown>;
  insertCSS?(css: string): void;
  isDestroyed?(): boolean;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: string }): void;
  session: {
    cookies: {
      get(opts: { url: string }): Promise<{ name: string; value: string }[]>;
    };
    clearStorageData?(opts: { storages: string[] }): Promise<void>;
  };
}

// Styles for the floating auth controls in the external Electron sign-in window.
// Injected via webContents.insertCSS rather than inline style attributes so the
// controls remain themeable and keyboard-focusable.
const AUTH_BAR_CSS = `
  #__tts_auth_bar {
    --tts-auth-accent: #4b8bf4;
    --tts-auth-neutral: #666;
    --tts-auth-touch-target: 44px;
    position: fixed;
    right: 24px;
    bottom: 24px;
    display: flex;
    gap: 8px;
    z-index: 999999;
    pointer-events: none;
  }
  #__tts_auth_bar button {
    pointer-events: auto;
    min-height: var(--tts-auth-touch-target);
    min-width: var(--tts-auth-touch-target);
    padding: 10px 16px;
    border: none;
    border-radius: 6px;
    box-shadow: 0 3px 10px rgba(0, 0, 0, 0.2);
    color: #fff;
    font-weight: 600;
    cursor: pointer;
  }
  #__tts_finish { background: var(--tts-auth-accent); }
  #__tts_cancel { background: var(--tts-auth-neutral); }
  #__tts_auth_bar button:focus-visible {
    outline: 2px solid var(--tts-auth-accent);
    outline-offset: 2px;
  }
`;

interface ElectronBrowserWindowInstance {
  on(event: string, handler: (...args: unknown[]) => void): void;
  removeAllListeners?(event: string): void;
  isDestroyed?(): boolean;
  webContents?: ElectronWebContents;
  close?(): void;
  loadURL(url: string): Promise<void>;
}

type BrowserWindowConstructor = new (opts: Record<string, unknown>) => ElectronBrowserWindowInstance;

type ElectronSessionApi = {
	fromPartition?: (partition: string) => {
		clearStorageData?: (opts: { storages: string[] }) => Promise<void>;
	};
};

/** Clear cookies/site data for one vault's Electron auth partition (used by logout). */
export async function clearAuthPartition(app: App, host: string): Promise<void> {
	const partition = getSessionPartition(app, host);
	let electron: {
		BrowserWindow?: unknown;
		remote?: { BrowserWindow?: unknown; session?: ElectronSessionApi };
		session?: ElectronSessionApi;
	} | undefined;
	try {
		const win = window as unknown as { require?: (mod: string) => unknown };
		electron = win.require?.('electron') as typeof electron;
	} catch {
		return;
	}
	if (!electron) return;

	const sessionApi = electron.remote?.session ?? electron.session;
	if (sessionApi?.fromPartition) {
		try {
			await sessionApi.fromPartition(partition)?.clearStorageData?.({
				storages: ['cookies', 'localstorage', 'sessionstorage']
			});
			return;
		} catch (e) {
			console.warn('Failed to clear auth partition session:', e);
		}
	}

	// Older Electron/remote builds may not expose session.fromPartition; opening
	// a hidden window in the same partition gives access to its webContents.session.
	const BrowserWindow = (electron.remote?.BrowserWindow ?? electron.BrowserWindow) as
		| BrowserWindowConstructor
		| undefined;
	if (!BrowserWindow) return;

	let win: ElectronBrowserWindowInstance | null = null;
	try {
		win = new BrowserWindow({
			show: false,
			webPreferences: { partition }
		});
		await win.webContents?.session?.clearStorageData?.({
			storages: ['cookies', 'localstorage', 'sessionstorage']
		});
	} catch (e) {
		console.warn('Failed to clear auth partition session:', e);
	} finally {
		try {
			if (win && !win.isDestroyed?.()) win.close?.();
		} catch {
			// ignore close errors
		}
	}
}

export class DesktopAuth {
	private host: string;
	private app: App;
	readonly partition: string;

	constructor(app: App, host: string) {
		this.app = app;
		this.host = host;
		this.partition = getSessionPartition(app, host);
	}

	/**
	 * Flow:
	 * 1) Opens a BrowserWindow at https://{host}/signin
	 * 2) Injects two floating buttons: "Finish" and "Cancel"
	 * 3) If Finish is clicked, fetch Electron cookies, find 't' (or a session cookie), return it.
	 * 4) If Cancel is clicked or window is closed/destroyed, resolve with null (no throw).
	 */
	async authenticate(options: { forceSignIn?: boolean } = {}): Promise<SessionCookie | null> {
		const forceSignIn = options.forceSignIn ?? false;
		// When switching accounts, clear this vault's stored web session and require
		// a deliberate sign-in + Finish click instead of auto-grabbing the old cookie.
		if (forceSignIn) {
			await clearAuthPartition(this.app, this.host);
		}
		return new Promise<SessionCookie | null>((resolve) => {
			let finished = false;
			const settle = (value: SessionCookie | null) => {
				if (finished) return;
				finished = true;
				try {
					tryCleanup();
				} catch {
					// ignore
				}
				resolve(value);
			};

			// Acquire Electron
			let BrowserWindow: BrowserWindowConstructor | undefined;
			try {
				const win = window as unknown as { require?: (mod: string) => unknown };
				const electron = win.require?.('electron') as Record<string, unknown> | undefined;
				const electronModule = electron as { remote?: { BrowserWindow?: unknown }; BrowserWindow?: unknown } | undefined;
				BrowserWindow = (electronModule?.remote?.BrowserWindow || electronModule?.BrowserWindow) as BrowserWindowConstructor | undefined;
			} catch {
				// ignore
			}
			if (!BrowserWindow) {
				new Notice('Desktop login is not available in this environment.', 5000);
				settle(null);
				return;
			}

			// Window references
			let win: ElectronBrowserWindowInstance | null = null;
			let pollId: number | null = null;

			// Cleanup that never throws outward
			const tryCleanup = () => {
				try {
					if (pollId) {
						window.clearInterval(pollId);
						pollId = null;
					}
				} catch {
					// ignore
				}
				try {
					if (win) {
						try {
							win.removeAllListeners?.('closed');
						} catch {
							// ignore
						}
						try {
							win.removeAllListeners?.('close');
						} catch {
							// ignore
						}
						try {
							win.webContents?.removeAllListeners?.('will-navigate');
						} catch {
							// ignore
						}
						try {
							win.webContents?.removeAllListeners?.('did-finish-load');
						} catch {
							// ignore
						}
						try {
							win.webContents?.removeAllListeners?.('did-navigate');
						} catch {
							// ignore
						}
						try {
							win.webContents?.removeAllListeners?.('destroyed');
						} catch {
							// ignore
						}
						try {
							if (!win.isDestroyed?.()) {
								// Don't force-close here; caller actions (Cancel) already requested it.
							}
						} catch {
							// ignore
						}
					}
				} catch {
					// ignore
				}
			};

			// Safe cookie fetch while window is alive
			const tryGetCookies = async (): Promise<CookieData[] | null> => {
				try {
					if (!win || win.isDestroyed?.()) return null;
					const wc = win.webContents;
					if (!wc || wc.isDestroyed?.()) return null;
					const cookies = await wc.session.cookies.get({ url: `https://${this.host}/` });
					return cookies ?? null;
				} catch {
					return null;
				}
			};

			// Build the window
			void (async () => {
				try {
					win = new BrowserWindow({
						width: 900,
						height: 680,
						show: true,
						webPreferences: {
							nodeIntegration: false,
							contextIsolation: true,
							webSecurity: true,
							partition: this.partition
						}
					});
					const w = win;

					// Keep the whole login flow inside this window. Obsidian's main
					// process attaches handlers to every webContents it creates that
					// send renderer navigations and window.open() calls to the system
					// browser instead. Override both for this window so that Sign in,
					// SSO redirects and Log out all happen in place.
					w.webContents?.removeAllListeners?.('will-navigate');
					w.webContents?.on('will-navigate', (event, url) => {
						const ev = event as { preventDefault(): void };
						if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
							ev.preventDefault();
						}
					});
					w.webContents?.setWindowOpenHandler?.(({ url }) => {
						if (typeof url === 'string' && /^https:\/\//.test(url)) {
							void w.loadURL(url).catch(() => {});
						}
						return { action: 'deny' };
					});

					// Inject UI on every load
					w.webContents?.on('did-finish-load', () => {
						w.webContents?.insertCSS?.(AUTH_BAR_CSS);
						w.webContents?.executeJavaScript(`
              (function () {
                if (document.getElementById('__tts_auth_bar')) return;
                document.body.insertAdjacentHTML('beforeend',
                  '<div id="__tts_auth_bar">' +
                  '<button id="__tts_finish" type="button" aria-label="Finish sign in">Finish</button>' +
                  '<button id="__tts_cancel" type="button" aria-label="Cancel sign in">Cancel</button>' +
                  '</div>');
                document.getElementById('__tts_finish').onclick = function () { window.__TTS_FINISH = true; };
                document.getElementById('__tts_cancel').onclick = function () { window.__TTS_CANCEL = true; };
              })();
            `).catch(() => {
						// ignore
					});
					});

					// Poll for Finish/Cancel flags
					pollId = window.setInterval(() => {
						if (!win || w.isDestroyed?.() || finished) return;
						w.webContents?.executeJavaScript(`({ f: !!window.__TTS_FINISH, c: !!window.__TTS_CANCEL })`).then(flags => {
							const f = flags as { f?: boolean; c?: boolean } | undefined;
							if (f?.c) {
								// User cancelled
								tryCleanup();
								w.close?.();
								settle(null);
								return;
							}
							if (f?.f) {
								// User finished; grab cookies
								tryGetCookies().then(cookies => {
									const found = cookies ? CookieUtils.findSessionCookie(cookies) : null;
									if (!found) {
										new Notice('Could not detect session cookie. Are you signed in?', 5000);
										// still resolve null so caller can decide next steps
										tryCleanup();
										w.close?.();
										settle(null);
										return;
									}
									tryCleanup();
									w.close?.();
									settle({ name: found.name, value: found.value });
								}).catch(() => {
									// ignore
								});
							}
						}).catch(() => {
							// ignore poll errors
						});
					}, 400);

					// In normal mode, if they are already signed in, we can grab the cookie immediately.
					// In debug mode or when switching accounts, we need to wait for the user to click Finish.
					if (!getSettings().debugMode && !forceSignIn) {
						// Navigation heuristic: if user lands inside app, attempt cookie grab automatically
						w.webContents?.on('did-navigate', (...args: unknown[]) => {
							if (finished) return;
							const url = typeof args[1] === 'string' ? args[1] : '';
							if (!url) return;

							const inApp = url.includes(`${this.host}/#/`) || url.includes(`${this.host}/webapp`);
							if (inApp) {
								tryGetCookies().then(cookies => {
									const found = cookies ? CookieUtils.findSessionCookie(cookies) : null;
									if (found) {
										tryCleanup();
										w.close?.();
										settle({ name: found.name, value: found.value });
									}
								}).catch(() => {
									// ignore
								});
							}
						});
					}

					// Resolve null on any close/destroy path
					w.on('close', () => {
						if (!finished) settle(null);
					});
					w.on('closed', () => {
						if (!finished) settle(null);
					});
					w.webContents?.on('destroyed', () => {
						if (!finished) settle(null);
					});

					// Load login
					await w.loadURL(`https://${this.host}/signin`);
					new Notice('Please sign in, then click finish or cancel.', 5000);
				} catch {
					// If we can't open the window, resolve gracefully
					settle(null);
				}
			})();
		});
	}
}
