#!/usr/bin/env node
/**
 * Real-data regression runner for TickTickSync.
 *
 * - Uses the live TickTick account (.env) and the local Obsidian vault.
 * - Attaches to an existing Obsidian CDP session when possible.
 * - Can start Obsidian with --remote-debugging-port when it is not running.
 * - NEVER kills Obsidian and NEVER clears IndexedDB.
 * - Deploys only dist/main.js, dist/styles.css, dist/manifest.json.
 * - Restores data.json settings after mutating groups.
 *
 * Usage:
 *   node testEndToEnd/realRegression.mjs
 *   node testEndToEnd/realRegression.mjs --group G1,G4
 *   node testEndToEnd/realRegression.mjs --skip-deploy --skip-reload
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VAULT_PATH = 'E:\\otherDev\\test-vault';
const VAULT_NAME = basename(VAULT_PATH);
const PLUGIN_DIR = resolve(VAULT_PATH, '.obsidian/plugins/tickticksync');
const OBSIDIAN_EXE = 'C:\\Program Files\\Obsidian\\Obsidian.exe';
const DEBUG_PORT = 9222;
const LOGFILE = resolve(__dirname, 'real_regression.log');

const args = new Set(process.argv.slice(2));
const getArg = (name, def) => {
	const i = process.argv.indexOf(name);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const onlyGroups = new Set((getArg('--group', '') || '').split(',').map(s => s.trim()).filter(Boolean));
const SKIP_DEPLOY = args.has('--skip-deploy');
const SKIP_RELOAD = args.has('--skip-reload');
const KEEP_TASKS = args.has('--keep-tasks');

function log(msg) {
	const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
	const stamped = `[${new Date().toISOString()}] ${line}`;
	process.stdout.write(stamped + '\n');
	try { writeFileSync(LOGFILE, (existsSync(LOGFILE) ? readFileSync(LOGFILE, 'utf8') : '') + stamped + '\n', 'utf8'); } catch {}
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function nowIso() { return new Date().toISOString().replace('Z', '+0000'); }
function runId() { return new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14); }
const RUN_ID = runId();
const PREFIX = `E2E-RR-${RUN_ID}-`;

const results = [];
function record(group, label, passed, detail = '', vitest = []) {
	results.push({ group, label, passed, detail, vitest });
	log(`${passed ? 'PASS' : 'FAIL'} [${group}] ${label}${detail ? ' :: ' + detail : ''}`);
}
function skip(group, label, detail, vitest = []) {
	results.push({ group, label, passed: null, detail, vitest });
	log(`SKIP [${group}] ${label} :: ${detail}`);
}

function readEnv() {
	const text = readFileSync(resolve(__dirname, '.env'), 'utf8');
	const map = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq < 0) continue;
		map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
	}
	const user = map.TICKTICK_USER || map.username || map.user || Object.values(map)[0];
	const pass = map.TICKTICK_PASS || map.password || map.pass || Object.values(map)[1];
	if (!user || !pass) throw new Error('Could not read TickTick credentials from testEndToEnd/.env');
	return { user, pass };
}

function isPortFree(port) {
	return new Promise((resolveP) => {
		const server = net.createServer();
		server.once('error', () => resolveP(false));
		server.once('listening', () => { server.close(); resolveP(true); });
		server.listen(port, '127.0.0.1');
	});
}

async function getCdpPages() {
	return new Promise((resolveP, reject) => {
		http.get('http://127.0.0.1:' + DEBUG_PORT + '/json', r => {
			let d = '';
			r.on('data', c => d += c);
			r.on('end', () => { try { resolveP(JSON.parse(d)); } catch (e) { reject(e); } });
		}).on('error', reject);
	});
}

async function waitForVaultPage(timeout = 180000) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		const page = await findVaultPage();
		if (page) return page;
		await sleep(1500);
	}
	throw new Error(`Timed out waiting for Obsidian vault "${VAULT_NAME}" CDP page`);
}

// Read the vault path from a CDP page so a session showing a different vault is
// never used for tests. Returns '' when the page is not an Obsidian vault page.
async function pageVaultPath(page) {
	let cdp;
	try {
		cdp = new CDP(page.webSocketDebuggerUrl);
		await cdp.connect();
		const base = await cdp.eval(`app.vault.adapter.getBasePath?.() || app.vault.adapter.basePath || ''`, { timeout: 10000 });
		return base || '';
	} catch {
		return '';
	} finally {
		cdp?.close();
	}
}

async function findVaultPage() {
	let pages;
	try { pages = await getCdpPages(); } catch { return null; }
	const candidates = (pages || []).filter(x => x.url && (x.url.includes('app://obsidian.md') || x.url.includes('obsidian.md/index')));
	for (const page of candidates) {
		const base = await pageVaultPath(page);
		if (base && resolve(base).toLowerCase() === resolve(VAULT_PATH).toLowerCase()) return page;
	}
	return null;
}

function isObsidianRunning() {
	try {
		const out = execSync('tasklist /FI "IMAGENAME eq Obsidian.exe" /NH', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
		return out.toLowerCase().includes('obsidian.exe');
	} catch { return false; }
}

function spawnObsidian(extraArgs) {
	const child = spawn(OBSIDIAN_EXE, extraArgs, { detached: true, stdio: 'ignore' });
	child.unref();
	return child;
}

async function ensureCdpAttached() {
	const page = await findVaultPage();
	if (page) { log('CDP: attached to existing Obsidian page'); return page; }

	const cdpAvailable = await getCdpPages().then(() => true).catch(() => false);
	if (isObsidianRunning()) {
		if (!cdpAvailable) {
			throw new Error('Obsidian is running but CDP port 9222 is not reachable. Relaunch Obsidian with --remote-debugging-port=9222 (do not clear IndexedDB).');
		}
		// CDP works but the test vault is not open (another vault is). Ask the
		// running instance to open it in a new window; the debug port is shared.
		log(`CDP: opening vault "${VAULT_NAME}" in the running Obsidian...`);
		spawnObsidian([`obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}`, `--remote-debugging-port=${DEBUG_PORT}`]);
		return waitForVaultPage(180000);
	}
	if (!(await isPortFree(DEBUG_PORT))) throw new Error(`Port ${DEBUG_PORT} is busy but no Obsidian CDP page was found.`);
	log('CDP: starting Obsidian (IndexedDB preserved)...');
	spawnObsidian([`obsidian://open?vault=${encodeURIComponent(VAULT_NAME)}`, `--remote-debugging-port=${DEBUG_PORT}`]);
	return waitForVaultPage(180000);
}

class CDP {
	constructor(wsUrl) { this.wsUrl = wsUrl; this.ws = null; this.id = 1; this.pending = new Map(); }
	async connect() {
		this.ws = new WebSocket(this.wsUrl);
		await new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); setTimeout(() => rej(new Error('WS timeout')), 10000); });
		this.ws.on('message', data => {
			try {
				const m = JSON.parse(data);
				if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
			} catch {}
		});
		this.ws.on('close', () => { for (const [, cb] of this.pending) cb({ error: { message: 'ws closed' } }); this.pending.clear(); });
		await this.send('Runtime.enable');
	}
	send(method, params = {}, timeout = 30000) {
		const id = this.id++;
		return new Promise((resolveP, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, timeout);
			this.pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg.result); });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	async eval(expression, { awaitPromise = true, timeout = 30000 } = {}) {
		const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, timeout);
		if (r?.exceptionDetails) {
			const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails);
			throw new Error(desc);
		}
		return r?.result?.value;
	}
	close() { try { this.ws?.close(); } catch {} }
}

async function pluginCall(cdp, body, timeout = 30000) {
	const expr = `(async()=>{try{const p=app.plugins.getPlugin('tickticksync'); if(!p) return JSON.stringify({__error:'plugin not found'}); const __r = await (${body}); return JSON.stringify({ok:true,value:__r===undefined?null:__r});}catch(e){return JSON.stringify({__error:String(e&&e.message||e), __stack:String(e&&e.stack||'')});}})()`;
	const raw = await cdp.eval(expr, { timeout });
	const parsed = JSON.parse(raw ?? 'null');
	if (parsed && parsed.__error) throw new Error(parsed.__error + (parsed.__stack ? '\n' + parsed.__stack : ''));
	return parsed?.value;
}

class TickTick {
	constructor() { this.cookieJar = {}; this.token = ''; this.inboxId = ''; }
	xDevice() {
		const h = '0123456789abcdef'; let id = '66';
		for (let i = 0; i < 22; i++) id += h[Math.floor(Math.random() * 16)];
		return JSON.stringify({ platform: 'web', os: 'Windows 10', device: 'Firefox 117.0', name: '', version: 6070, id, channel: 'website', campaign: '', websocket: '' });
	}
	parseSetCookie(setCookies) {
		for (const entry of (setCookies || [])) {
			const parts = entry.split(';')[0].trim(); const eq = parts.indexOf('=');
			if (eq > 0) this.cookieJar[parts.slice(0, eq)] = parts.slice(eq + 1);
		}
	}
	async fetch(method, url, body) {
		const headers = {
			'Content-Type': 'application/json',
			'x-device': this.xDevice(),
			'X-Requested-With': 'XMLHttpRequest',
			'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; rv:117.0) Gecko/20100101 Firefox/117.0',
			'Origin': 'https://ticktick.com',
			'Referer': 'https://ticktick.com/signin',
		};
		if (this.token) headers.t = this.token;
		const c = Object.entries(this.cookieJar).map(([k, v]) => k + '=' + v).join('; ');
		if (this.token) headers.Cookie = 't=' + this.token + ';' + c;
		else if (c) headers.Cookie = c;
		const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
		this.parseSetCookie(res.headers.getSetCookie?.() || []);
		const text = await res.text();
		try { return { status: res.status, ok: res.ok, data: JSON.parse(text) }; } catch { return { status: res.status, ok: res.ok, data: text }; }
	}
	async login(user, pass) {
		let r;
		try {
			r = await this.fetch('POST', 'https://ticktick.com/api/v2/user/signon?wc=true&remember=true', { username: user, password: pass });
		} catch (e) {
			log(`TickTick password login failed: ${e.message}`);
		}
		if (r?.ok && r.data?.token) {
			this.token = r.data.token; this.inboxId = r.data.inboxId;
			log(`TickTick login OK (password) inbox=${this.inboxId}`);
			return;
		}
		// TickTick now rejects legacy client signon from some accounts (need_upgrade_client).
		// Reuse the live plugin token from the vault's data.json instead.
		const dataPath = resolve(PLUGIN_DIR, 'data.json');
		if (existsSync(dataPath)) {
			const d = await readSettingsJson();
			if (d.token && d.inboxID) {
				this.token = d.token;
				this.inboxId = d.inboxID;
				this.cookieJar = {};
				const probe = await this.getProjects();
				if (probe.ok) {
					log(`TickTick login OK (plugin token) inbox=${this.inboxId}`);
					return;
				}
				log(`TickTick plugin-token probe failed: status=${probe.status} body=${String(JSON.stringify(probe.data)).slice(0, 200)}`);
			}
		}
		throw new Error('TickTick login failed: ' + JSON.stringify(r?.data ?? {}).slice(0, 300));
	}
	async getProjects() { return this.fetch('GET', 'https://api.ticktick.com/api/v2/projects'); }
	async getProjectById(projectId) {
		const r = await this.getProjects();
		return (r.data || []).find(p => p.id === projectId) || null;
	}
	async createProject(name, opts = {}) {
		const body = {
			name,
			color: null,
			groupId: opts.groupId ?? null,
			sortOrder: opts.sortOrder ?? -Date.now() * 1024,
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
		const r = await this.fetch('POST', 'https://api.ticktick.com/api/v2/project', body);
		if (!r.ok || r.data?.errorCode || r.data?.errorMessage) {
			throw new Error('createProject failed: ' + JSON.stringify(r.data).slice(0, 400));
		}
		return r.data;
	}
	async updateProject(project) {
		return this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/project', {
			add: [], addAttachments: [], delete: [], deleteAttachments: [], updateAttachments: [], update: [project],
		});
	}
	async renameProject(projectId, name) {
		const project = await this.getProjectById(projectId);
		if (!project) throw new Error('renameProject: project not found ' + projectId);
		const r = await this.updateProject({ ...project, name });
		if (!r.ok || r.data?.id2error?.[projectId]) {
			throw new Error('renameProject failed: ' + JSON.stringify(r.data).slice(0, 400));
		}
		return r.data;
	}
	async archiveProject(projectId) {
		const project = await this.getProjectById(projectId);
		if (!project) throw new Error('archiveProject: project not found ' + projectId);
		const { fromClosed: _fromClosed, ...rest } = project;
		const r = await this.updateProject({ ...rest, closed: true });
		if (!r.ok || r.data?.id2error?.[projectId]) {
			throw new Error('archiveProject failed: ' + JSON.stringify(r.data).slice(0, 400));
		}
		return r.data;
	}
	async restoreProject(projectId) {
		const project = await this.getProjectById(projectId);
		if (!project) throw new Error('restoreProject: project not found ' + projectId);
		const r = await this.updateProject({ ...project, closed: false, fromClosed: true });
		if (!r.ok || r.data?.id2error?.[projectId]) {
			throw new Error('restoreProject failed: ' + JSON.stringify(r.data).slice(0, 400));
		}
		return r.data;
	}
	async deleteProject(projectId) {
		const r = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/project', {
			add: [], addAttachments: [], delete: [projectId], deleteAttachments: [], updateAttachments: [], update: [],
		});
		if (!r.ok || r.data?.id2error?.[projectId]) {
			throw new Error('deleteProject failed: ' + JSON.stringify(r.data).slice(0, 400));
		}
		return r.data;
	}
	async createTask(projectId, title, opts = {}) {
		const id = opts.id || [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
		const body = {
			id, projectId, title,
			content: opts.content ?? '', desc: opts.desc ?? '',
			startDate: opts.startDate ?? null, dueDate: opts.dueDate ?? null,
			timeZone: opts.timeZone ?? 'America/Chicago', isAllDay: opts.isAllDay ?? true,
			reminder: opts.reminder ?? null, reminders: opts.reminders ?? [],
			repeatFlag: opts.repeatFlag ?? null, repeatFrom: opts.repeatFrom ?? null,
			priority: opts.priority ?? 0, status: opts.status ?? 0,
			items: opts.items ?? [], progress: 0,
			modifiedTime: nowIso(), deleted: 0, assignee: null,
			isDirty: true, local: true, remindTime: null,
			tags: opts.tags ?? [], childIds: opts.childIds ?? [], parentId: opts.parentId ?? null,
			completedTime: opts.completedTime ?? null,
		};
		const r = await this.fetch('POST', 'https://api.ticktick.com/api/v2/task', body);
		if (!r.ok) throw new Error('createTask failed: ' + JSON.stringify(r.data).slice(0, 400));
		return r.data;
	}
	async batchUpdate(updates = [], deletes = []) {
		const body = { add: [], addAttachments: [], delete: deletes, deleteAttachments: [], updateAttachments: [], update: updates.map(u => ({ ...u, modifiedTime: nowIso() })) };
		const r = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/task', body);
		if (!r.ok) throw new Error('batchUpdate failed: ' + JSON.stringify(r.data).slice(0, 400));
		return r.data;
	}
	async getTask(projectId, taskId) { return this.fetch('GET', `https://api.ticktick.com/api/v2/task/${taskId}`); }
	async deleteTask(taskId, projectId) {
		return this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/task', { add: [], addAttachments: [], delete: [{ taskId, projectId }], deleteAttachments: [], updateAttachments: [], update: [] });
	}
	async setStatus(taskId, projectId, status) {
		const got = await this.getTask(projectId, taskId);
		if (!got.ok) throw new Error('getTask for setStatus failed: ' + JSON.stringify(got.data).slice(0, 200));
		const task = got.data;
		task.status = status;
		if (status === 2 && !task.completedTime) task.completedTime = nowIso();
		if (status === -1 && !task.completedTime) task.completedTime = nowIso();
		if (status === 0) task.completedTime = null;
		return this.batchUpdate([task]);
	}
	async updateTask(taskId, projectId, patch) {
		const got = await this.getTask(projectId, taskId);
		if (!got.ok) throw new Error('getTask for updateTask failed: ' + JSON.stringify(got.data).slice(0, 200));
		return this.batchUpdate([{ ...got.data, ...patch }]);
	}
	async completeTask(taskId, projectId) { return this.setStatus(taskId, projectId, 2); }
	async abandonTask(taskId, projectId) { return this.setStatus(taskId, projectId, -1); }
	async reopenTask(taskId, projectId) { return this.setStatus(taskId, projectId, 0); }
	async moveProject(taskId, fromProjectId, toProjectId) {
		return this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/taskProject', [{ fromProjectId, toProjectId, taskId, sortOrder: -1 }]);
	}
	async moveParent(taskId, parentId, projectId) {
		return this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/taskParent', [{ parentId, projectId, taskId }]);
	}
	async getUpdated(since = 0) { return this.fetch('GET', 'https://api.ticktick.com/api/v2/batch/check/' + since); }
}
async function waitFor(cond, { timeout = 90000, interval = 1000, label = 'condition' } = {}) {
	const start = Date.now();
	let lastErr;
	while (Date.now() - start < timeout) {
		try {
			const v = await cond();
			if (v) return { ok: true, value: v, waited: Date.now() - start };
		} catch (e) { lastErr = e; }
		await sleep(interval);
	}
	return { ok: false, value: null, waited: Date.now() - start, error: lastErr?.message || String(lastErr || '') };
}

function normalizePath(p) { return String(p || '').replace(/\\/g, '/'); }
function vaultFile(...parts) { return resolve(VAULT_PATH, ...parts); }
function readVaultFile(rel) { return readFileSync(vaultFile(rel), 'utf8'); }
function writeVaultFile(rel, content) {
	const full = vaultFile(rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content, 'utf8');
}
function existsVaultFile(rel) { return existsSync(vaultFile(rel)); }
function listMdFiles(dirRel) {
	const dir = vaultFile(dirRel);
	if (!existsSync(dir)) return [];
	const out = [];
	const walk = (d, relBase) => {
		for (const ent of require('node:fs').readdirSync(d, { withFileTypes: true })) {
			const p = resolve(d, ent.name);
			const rel = normalizePath(resolve(relBase, ent.name));
			if (ent.isDirectory()) walk(p, rel);
			else if (ent.name.endsWith('.md')) out.push(rel);
		}
	};
	// simpler non-recursive/recursive manual
	return out;
}

function findLine(lines, includes) {
	const needles = Array.isArray(includes) ? includes : [includes];
	return lines.find(l => needles.every(n => l.includes(n))) || null;
}
function hasLine(lines, includes) { return !!findLine(lines, includes); }

async function getLocalTask(cdp, taskId) {
	return pluginCall(cdp, `p.taskRepository.loadLocalTaskById(${JSON.stringify(taskId)})`);
}
async function getTask(cdp, taskId) {
	return pluginCall(cdp, `p.taskRepository.loadTaskById(${JSON.stringify(taskId)})`);
}
async function readVaultByCdp(cdp, filePath) {
	return pluginCall(cdp, `(async()=>{const f=app.vault.getAbstractFileByPath(${JSON.stringify(filePath)}); if(!f) return null; return await app.vault.read(f);})()`);
}
async function writeVaultByCdp(cdp, filePath, content) {
	return pluginCall(cdp, `(async()=>{const f=app.vault.getAbstractFileByPath(${JSON.stringify(filePath)}); if(!f) throw new Error('file not found: '+${JSON.stringify(filePath)}); await app.vault.modify(f, ${JSON.stringify(content)}); return true;})()`);
}
async function createVaultFileByCdp(cdp, filePath, content) {
	return pluginCall(cdp, `(async()=>{const existing=app.vault.getAbstractFileByPath(${JSON.stringify(filePath)}); if(existing){ await app.vault.modify(existing, ${JSON.stringify(content)}); return 'modified'; } await app.vault.create(${JSON.stringify(filePath)}, ${JSON.stringify(content)}); return 'created';})()`);
}
async function deleteVaultFileByCdp(cdp, filePath) {
	return pluginCall(cdp, `(async()=>{const f=app.vault.getAbstractFileByPath(${JSON.stringify(filePath)}); if(!f) return false; await app.vault.delete(f); return true;})()`);
}
async function findVaultLineById(cdp, taskId) {
	const lt = await getLocalTask(cdp, taskId);
	if (!lt?.file) return { local: lt, file: null, line: null, lines: null };
	const content = await readVaultByCdp(cdp, lt.file);
	if (content == null) return { local: lt, file: lt.file, line: null, lines: null };
	const lines = content.split('\n');
	const line = findLine(lines, [taskId]);
	return { local: lt, file: lt.file, line, lines, content };
}

async function triggerSync(cdp, full = false) {
	return pluginCall(cdp, `(async()=>{ await p.service.synchronization(${full ? 'true' : 'false'}); return true; })()`, 180000);
}
async function triggerSyncAndWait(cdp, full, cond, opts = {}) {
	await triggerSync(cdp, full);
	return waitFor(cond, opts);
}

async function waitForVaultLine(cdp, taskId, mustInclude = [], opts = {}) {
	// A task created through the API is not visible in the vault until a sync
	// runs. Trigger one here so callers cannot forget it.
	await triggerSync(cdp, false);
	return waitFor(async () => {
		const found = await findVaultLineById(cdp, taskId);
		if (!found.line) return null;
		const needles = [taskId, ...(Array.isArray(mustInclude) ? mustInclude : [mustInclude]).filter(Boolean)];
		if (needles.every(n => found.line.includes(n))) return found;
		return null;
	}, { timeout: 90000, interval: 1500, label: `vault line ${taskId}`, ...opts });
}

async function waitForNoVaultLine(cdp, taskId, opts = {}) {
	await triggerSync(cdp, false);
	return waitFor(async () => {
		const found = await findVaultLineById(cdp, taskId);
		if (!found.local) return { gone: true, found };
		if (!found.line) return { gone: true, found };
		return null;
	}, { timeout: 90000, interval: 1500, label: `vault line removed ${taskId}`, ...opts });
}

async function waitForLocalTask(cdp, taskId, predicate = () => true, opts = {}) {
	return waitFor(async () => {
		const lt = await getLocalTask(cdp, taskId);
		if (lt && predicate(lt)) return lt;
		return null;
	}, { timeout: 90000, interval: 1500, label: `local task ${taskId}`, ...opts });
}

function snapshotDataJson() {
	const p = resolve(PLUGIN_DIR, 'data.json');
	return existsSync(p) ? readFileSync(p, 'utf8') : null;
}
function restoreDataJson(raw) {
	const p = resolve(PLUGIN_DIR, 'data.json');
	if (raw == null) return;
	writeFileSync(p, raw, 'utf8');
}
async function patchSettings(cdp, patch) {
	// Merge into in-memory settings and persist to data.json through the plugin.
	const expr = `(async()=>{const s=${JSON.stringify(patch)}; const cur= (await (async()=>{ try { return app.plugins.getPlugin('tickticksync').settings; } catch(e){ return null; } })()); })()`;
	// There is no p.settings. Use getSettings() via plugin save path by editing data.json + reload.
}
async function readSettingsJson() {
	// The plugin writes data.json non-atomically (truncate then write), so a
	// read can momentarily see an empty file. Retry briefly instead of failing
	// an otherwise healthy run.
	const p = resolve(PLUGIN_DIR, 'data.json');
	let lastErr;
	for (let i = 0; i < 20; i++) {
		try {
			const text = readFileSync(p, 'utf8');
			if (text.trim()) return JSON.parse(text);
		} catch (e) { lastErr = e; }
		await sleep(100);
	}
	throw lastErr || new Error('data.json was empty after retries');
}
async function setSettingsByFile(cdp, patch) {
	const p = resolve(PLUGIN_DIR, 'data.json');
	const json = await readSettingsJson();
	Object.assign(json, patch);
	writeFileSync(p, JSON.stringify(json, null, 2), 'utf8');
	await pluginCall(cdp, `(async()=>{ await p.loadSettings(); return true; })()`);
}
async function getSettingsFromFile() {
	return readSettingsJson();
}

async function ensurePluginReady(cdp) {
	const r = await waitFor(async () => {
		const ok = await pluginCall(cdp, `(async()=>{ return !!(p && p.taskRepository && p.tickTickRestAPI && p.service && p.service.synchronization); })()`).catch(() => false);
		return ok ? true : null;
	}, { timeout: 120000, interval: 1000, label: 'plugin ready' });
	if (!r.ok) throw new Error('Plugin not ready in Obsidian');
	log('Plugin ready');
}

async function deploy() {
	log('Building plugin (production)...');
	execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
	for (const f of ['main.js', 'styles.css', 'manifest.json']) {
		const src = resolve(ROOT, 'dist', f);
		const dst = resolve(PLUGIN_DIR, f);
		copyFileSync(src, dst);
	}
	log('Deployed dist/{main.js,styles.css,manifest.json} to test vault plugin (data.json untouched)');
}

async function reloadPlugin(cdp) {
	log('Waiting for Obsidian workspace...');
	const ready = await waitFor(async () => {
		try {
			const ok = await cdp.eval(`!!(window.app && app.plugins && app.plugins.getPlugin && app.plugins.getPlugin('tickticksync'))`);
			return ok ? true : null;
		} catch { return null; }
	}, { timeout: 180000, interval: 1000, label: 'tickticksync plugin loaded' });
	if (!ready.ok) throw new Error('TickTickSync plugin did not load in Obsidian');
	log('Reloading TickTickSync plugin...');
	await pluginCall(cdp, `(async()=>{ await app.plugins.disablePlugin('tickticksync'); await app.plugins.enablePlugin('tickticksync'); return true; })()`, 60000);
	await sleep(2000);
	await ensurePluginReady(cdp);
}

function safeTitle(group, name) {
	return `${PREFIX}${group}-${name}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120);
}

function today(offsetDays = 0) {
	const d = new Date();
	d.setDate(d.getDate() + offsetDays);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}
function isoForDate(dateStr, h = 12, min = 0, sec = 0) {
	// Local-ish fixed format; TickTick accepts +0000 ISO strings.
	const [y, m, d] = dateStr.split('-').map(Number);
	const dt = new Date(Date.UTC(y, m - 1, d, h, min, sec));
	return dt.toISOString().replace('Z', '+0000');
}
async function cleanupTasks(tt, created) {
	for (const t of created) {
		try { await tt.deleteTask(t.id, t.projectId); } catch (e) { log(`cleanup warn ${t.id}: ${e.message}`); }
	}
}

async function removeLocalProjectRecords(cdp, projectId) {
	// FileMetadataService was removed during the architectural cleanup. Read the
	// Dexie-backed files table directly; this mirrors getAllFiles() and
	// deleteFileAndClearTasks() in src/db/files.ts.
	const files = await idbGetAll(cdp, 'files').catch(() => []);
	const paths = (files || [])
		.filter(f => f?.defaultProjectId === projectId)
		.map(f => f.path)
		.filter(Boolean);
	for (const path of paths) {
		await pluginCall(cdp, `(async()=>{
			const f = app.vault.getAbstractFileByPath(${JSON.stringify(path)});
			if (f) { try { await app.fileManager.trashFile(f); } catch {} }
			return true;
		})()`).catch(() => null);
		await idbDeleteFileAndClearTasks(cdp, path).catch(() => null);
	}
	const tasks = await pluginCall(cdp, `p.taskRepository.loadTasksByProjectId(${JSON.stringify(projectId)})`).catch(() => []);
	const ids = (tasks || []).map(t => t.id).filter(Boolean);
	if (ids.length) await hardDeleteLocal(cdp, ids);
	await idbDelete(cdp, 'projects', projectId).catch(() => null);
}

async function restoreIfArchived(cdp, projectId) {
	const local = await getLocalProject(cdp, projectId).catch(() => null);
	if (!local) return;
	if (!local.archived && !isClosedProject(local.project)) return;
	try {
		await pluginCall(cdp, `p.listLifecycleService.restoreList(${JSON.stringify(projectId)})`, 60000);
	} catch (e) {
		log(`cleanup restore warn ${projectId}: ${e.message}`);
	}
}

/**
 * Remove projects created by this run. The plugin's deleteList is the same
 * path the user action takes: it deletes in TickTick, trashes the list file and
 * marks the list's tasks deleted. Fall back to a remote delete plus local DB
 * cleanup when the list was already removed by a test.
 */
async function cleanupProjects(cdp, tt, projects) {
	for (const p of projects) {
		if (!p?.id) continue;
		try {
			const before = await getLocalProject(cdp, p.id);
			const listedRemotely = await tt.getProjectById(p.id).catch(() => null);
			if (!before && !listedRemotely) continue;
			// Archived lists may not appear in the plain projects endpoint; bring
			// the list back first so the normal lifecycle delete path can run.
			if (before?.archived || isClosedProject(before?.project)) {
				await restoreIfArchived(cdp, p.id);
			}
			const local = await getLocalProject(cdp, p.id);
			const remote = await tt.getProjectById(p.id).catch(() => null);
			if (!local && !remote) continue;
			if (remote) {
				const removed = await pluginCall(cdp, `p.listLifecycleService.deleteList(${JSON.stringify(p.id)})`, 60000);
				if (removed) continue;
			}
			try { await tt.deleteProject(p.id); } catch (e) { log(`cleanup project remote warn ${p.id}: ${e.message}`); }
			await removeLocalProjectRecords(cdp, p.id);
		} catch (e) {
			log(`cleanup project warn ${p.id}: ${e.message}`);
		}
	}
}

async function purgeStaleE2eProjects(cdp, tt) {
	const remote = await tt.getProjects().catch(() => ({ data: [] }));
	const staleRemote = (remote.data || []).filter(p => String(p.name || '').startsWith('E2E-RR-'));
	const rows = (await idbGetAll(cdp, 'projects').catch(() => []) || [])
		.filter(r => String(r.project?.name || '').startsWith('E2E-RR-'));
	const ids = new Set([...staleRemote.map(p => p.id), ...rows.map(r => r.id)].filter(Boolean));
	for (const id of ids) {
		await restoreIfArchived(cdp, id);
		try { await tt.deleteProject(id); } catch (e) { log(`stale project remote warn ${id}: ${e.message}`); }
		await removeLocalProjectRecords(cdp, id);
	}
	if (ids.size) log(`Purged ${ids.size} stale E2E project(s)`);
}

async function hardDeleteLocal(cdp, ids) {
	if (!ids.length) return;
	await pluginCall(cdp, `p.taskRepository.hardDeleteTasks(${JSON.stringify(ids)})`).catch(() => null);
}

/**
 * The plugin asks the user to confirm vault deletions. For a repeatable headless
 * run, auto-confirm only when every task in the prompt is an E2E-RR task.
 * Anything else is cancelled so real vault content is never touched.
 */
async function dismissAnyModal(cdp) {
	try {
		return await cdp.eval(`(()=>{
			const modal = document.querySelector('.modal-container');
			if (!modal) return 'none';
			const buttons = [...modal.querySelectorAll('button')];
			const confirm = buttons.find(b => /confirm deletion/i.test(b.innerText || ''));
			const cancel = buttons.find(b => /^cancel$/i.test((b.innerText || '').trim()));
			const items = [...modal.querySelectorAll('li')].map(li => (li.innerText || '').trim()).filter(Boolean);
			if (confirm && items.length && items.every(t => t.startsWith('E2E-RR-'))) {
				confirm.click();
				return 'confirmed-e2e';
			}
			(cancel || modal.querySelector('.modal-header-button'))?.click();
			return 'cancelled';
		})()`);
	} catch { return 'error'; }
}

async function installHarnessHooks(cdp) {
	await cdp.eval(`(()=>{
		const p = app.plugins.getPlugin('tickticksync');
		if (!p || !p.vaultSyncCoordinator) return false;
		p.vaultSyncCoordinator.__rrOriginalConfirm = p.vaultSyncCoordinator.confirmDeletions;
		p.vaultSyncCoordinator.confirmDeletions = async function(fileGroups) {
			const tasks = [];
			for (const group of fileGroups.values()) tasks.push(...group.toDelete);
			return tasks.length > 0 && tasks.every(t => String(t.title || '').startsWith('E2E-RR-'));
		};
		// The deletion detector has its own modal. Patch it too so a task that a
		// test removed from a file cannot block the run behind a dialog.
		if (p.taskDeletionHandler) {
			p.taskDeletionHandler.__rrOriginalConfirmDeletion = p.taskDeletionHandler.confirmDeletion;
			p.taskDeletionHandler.confirmDeletion = async function(taskIds) {
				try {
					const items = await this.fileTaskQueries.getDeletionItems(taskIds);
					return Array.isArray(items) && items.length > 0
						&& items.every(i => String(i.title || '').startsWith('E2E-RR-'));
				} catch { return false; }
			};
		}
		p.__rrHarnessHooks = true;
		return true;
	})()`);
}

async function purgeStaleE2eLocal(cdp) {
	const removed = await pluginCall(cdp, `(async()=>{
		const deleted = await p.taskRepository.getDeletedTasks();
		const ids = deleted
			.filter(lt => String(lt.task?.title || '').startsWith('E2E-RR-'))
			.map(lt => lt.taskId);
		if (ids.length) await p.taskRepository.hardDeleteTasks(ids);
		return ids;
	})()`).catch(() => []);
	if (Array.isArray(removed) && removed.length) log(`Purged ${removed.length} stale E2E local record(s)`);
}

// The plugin's Dexie instance is module-scoped, so it is not reachable as a
// global from CDP. Open the same IndexedDB database directly for read-only
// assertions. The database name mirrors src/db/dexie.ts.
async function idbGetAll(cdp, store) {
	return cdp.eval(`(async()=>{
		const dbName = app.vault.getName() + 'TickTickSync';
		const db = await new Promise((res, rej) => {
			const r = indexedDB.open(dbName);
			r.onsuccess = () => res(r.result);
			r.onerror = () => rej(r.error || new Error('indexedDB open failed: ' + dbName));
		});
		try {
			return await new Promise((res, rej) => {
				const tx = db.transaction([${JSON.stringify(store)}], 'readonly');
				const req = tx.objectStore(${JSON.stringify(store)}).getAll();
				req.onsuccess = () => res(req.result);
				req.onerror = () => rej(req.error);
			});
		} finally { db.close(); }
	})()`);
}

async function idbGet(cdp, store, key) {
	return cdp.eval(`(async()=>{
		const dbName = app.vault.getName() + 'TickTickSync';
		const db = await new Promise((res, rej) => {
			const r = indexedDB.open(dbName);
			r.onsuccess = () => res(r.result);
			r.onerror = () => rej(r.error || new Error('indexedDB open failed: ' + dbName));
		});
		try {
			return await new Promise((res, rej) => {
				const tx = db.transaction([${JSON.stringify(store)}], 'readonly');
				const req = tx.objectStore(${JSON.stringify(store)}).get(${JSON.stringify(key)});
				req.onsuccess = () => res(req.result);
				req.onerror = () => rej(req.error);
			});
		} finally { db.close(); }
	})()`);
}

async function idbDelete(cdp, store, key) {
	return cdp.eval(`(async()=>{
		const dbName = app.vault.getName() + 'TickTickSync';
		const db = await new Promise((res, rej) => {
			const r = indexedDB.open(dbName);
			r.onsuccess = () => res(r.result);
			r.onerror = () => rej(r.error || new Error('indexedDB open failed: ' + dbName));
		});
		try {
			return await new Promise((res, rej) => {
				const tx = db.transaction([${JSON.stringify(store)}], 'readwrite');
				const req = tx.objectStore(${JSON.stringify(store)}).delete(${JSON.stringify(key)});
				req.onsuccess = () => res(true);
				req.onerror = () => rej(req.error);
			});
		} finally { db.close(); }
	})()`);
}

// Canonical file deletion also clears task.file associations. Replaces the
// removed FileMetadataService.deleteFileMetadata() seam without relying on a
// plugin-global accessor.
async function idbDeleteFileAndClearTasks(cdp, path) {
	return cdp.eval(`(async()=>{
		const dbName = app.vault.getName() + 'TickTickSync';
		const db = await new Promise((res, rej) => {
			const r = indexedDB.open(dbName);
			r.onsuccess = () => res(r.result);
			r.onerror = () => rej(r.error || new Error('indexedDB open failed: ' + dbName));
		});
		try {
			return await new Promise((res, rej) => {
				const tx = db.transaction(['tasks', 'files'], 'readwrite');
				const tasks = tx.objectStore('tasks');
				const req = tasks.getAll();
				req.onsuccess = () => {
					for (const task of req.result || []) {
						if (task.file === ${JSON.stringify(path)}) {
							tasks.put({ ...task, file: '' });
						}
					}
				};
				tx.objectStore('files').delete(${JSON.stringify(path)});
				tx.oncomplete = () => res(true);
				tx.onerror = () => rej(tx.error);
			});
		} finally { db.close(); }
	})()`);
}

async function getProjectNameById(cdp, projectId) {
	const lp = await getLocalProject(cdp, projectId);
	return lp?.project?.name || null;
}

async function getDefaultProject(cdp) {
	const settings = await getSettingsFromFile();
	return { id: settings.defaultProjectId, name: settings.defaultProjectName, settings };
}

async function findFileForProject(cdp, projectId) {
	// Mirrors getFilepathForProjectId() in src/db/files.ts: prefer a
	// user-managed file when several records map to the same project.
	const files = await idbGetAll(cdp, 'files').catch(() => []);
	const matches = (files || []).filter(f => f?.defaultProjectId === projectId);
	const userManaged = matches.find(f => f.managedByPlugin === false);
	return (userManaged ?? matches[0])?.path ?? null;
}

function isClosedProject(project) {
	const closed = project?.closed;
	if (closed === true || closed === 1) return true;
	if (typeof closed === 'string') {
		const value = closed.toLowerCase();
		return value === 'true' || value === '1';
	}
	return false;
}

async function getLocalProject(cdp, projectId) {
	return idbGet(cdp, 'projects', projectId);
}

async function waitForLocalProject(cdp, projectId, predicate = () => true, opts = {}) {
	return waitFor(async () => {
		const lp = await getLocalProject(cdp, projectId);
		return lp && predicate(lp) ? lp : null;
	}, { timeout: 90000, interval: 1000, label: `local project ${projectId}`, ...opts });
}

async function vaultPathExists(cdp, path) {
	if (!path) return false;
	return pluginCall(cdp, `!!app.vault.getAbstractFileByPath(${JSON.stringify(path)})`).catch(() => false);
}

async function waitForProjectPath(cdp, projectId, predicate = () => true, opts = {}) {
	return waitFor(async () => {
		const path = await findFileForProject(cdp, projectId);
		if (!path || !predicate(path)) return null;
		return (await vaultPathExists(cdp, path)) ? path : null;
	}, { timeout: 90000, interval: 1500, label: `project file ${projectId}`, ...opts });
}

async function waitForVaultProject(cdp, projectId, opts = {}) {
	await triggerSync(cdp, false);
	return waitFor(async () => {
		const lp = await getLocalProject(cdp, projectId);
		if (!lp) return null;
		const path = await findFileForProject(cdp, projectId);
		if (!path) return null;
		return (await vaultPathExists(cdp, path)) ? { lp, path } : null;
	}, { timeout: 120000, interval: 1500, label: `vault project ${projectId}`, ...opts });
}

async function run() {
	const { user, pass } = readEnv();
	const tt = new TickTick();
	await tt.login(user, pass);

	const dataJsonBefore = snapshotDataJson();
	const settingsBefore = JSON.parse(dataJsonBefore);
	const created = [];
	const createdProjects = [];
	const createdFiles = [];
	const tempDbsToIgnore = [];

	const shouldRun = (g) => onlyGroups.size === 0 || onlyGroups.has(g);

	const ctx = { tt, cdp: null, created, createdProjects, createdFiles, settingsBefore };

	try {
		if (!SKIP_DEPLOY) await deploy();
		const page = await ensureCdpAttached();
		const cdp = new CDP(page.webSocketDebuggerUrl);
		ctx.cdp = cdp;
		await cdp.connect();
		log('CDP connected');

		if (!SKIP_RELOAD) await reloadPlugin(cdp);
		else await ensurePluginReady(cdp);

		// Clear any deletion prompt left by an earlier run, then make this run
		// headless: only E2E-RR deletion prompts are auto-confirmed.
		log(`Modal cleanup: ${await dismissAnyModal(cdp)}`);
		await installHarnessHooks(cdp);
		await purgeStaleE2eLocal(cdp);
		if (!KEEP_TASKS) await purgeStaleE2eProjects(cdp, tt);

		// Baseline sanity sync
		if (shouldRun('G12')) {
			await triggerSync(cdp, false);
			await sleep(2000);
		}

		// ---------- G12 ----------
		if (shouldRun('G12')) {
			const group = 'G12';
			const title = safeTitle(group, 'fullsync-echo');
			const task = await tt.createTask(tt.inboxId, title, { content: `${PREFIX} note` });
			created.push(task);
			const v1 = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			record(group, 'TickTick task appears in vault after sync', v1.ok, v1.ok ? v1.value.file : (v1.error || 'missing'), ['pull_field_mapping.test.ts']);

			const local1 = await getLocalTask(cdp, task.id);
			record(group, 'Dexie stores task with file mapping', !!local1?.file, local1 ? `${local1.file} deleted=${local1.deleted}` : 'missing local', ['services/VaultSyncCoordinator.test.ts']);

			// Second sync should not duplicate line
			await triggerSync(cdp, false);
			await sleep(5000);
			const found2 = await findVaultLineById(cdp, task.id);
			const countInFile = (found2.content || '').split('\n').filter(l => l.includes(task.id)).length;
			record(group, 'Second sync does not duplicate task line', countInFile === 1, `count=${countInFile}`, ['pull_field_mapping.test.ts','sync.test.ts']);

			// no-op sync keeps line stable
			const lineBefore = found2.line;
			await triggerSync(cdp, false);
			await sleep(4000);
			const found3 = await findVaultLineById(cdp, task.id);
			record(group, 'No-op sync preserves vault line', !!lineBefore && found3.line === lineBefore, found3.line === lineBefore ? 'unchanged' : `before=${lineBefore}\nafter=${found3.line}`, ['services/VaultSyncCoordinator.test.ts']);
		} else {
			skip('G12','TickTick task appears in vault after sync','group not selected',['pull_field_mapping.test.ts']);
		}

		// ---------- G1 Won't do ----------
		if (shouldRun('G1')) {
			const group = 'G1';
			const title = safeTitle(group, 'wontdo');
			const task = await tt.createTask(tt.inboxId, title);
			created.push(task);
			const v = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			if (!v.ok) { record(group, 'Won\'t do setup', false, 'task not synced into vault'); }
			else {
				await tt.abandonTask(task.id, task.projectId);
				const w = await triggerSyncAndWait(cdp, false, async () => {
					const f = await findVaultLineById(cdp, task.id);
					return f.line && f.line.includes('- [-]') && (f.line.includes('❌') || f.line.toLowerCase().includes('cancelled::')) ? f : null;
				}, { timeout: 90000, label: 'wont do line' });
				record(group, 'TickTick status -1 renders [-] with cancelled marker', w.ok, w.value?.line || w.error, ['wontDoStatus.test.ts','wontDoStatus.operations.test.ts']);

				// vault -> TickTick reopen
				if (w.ok) {
					const newLine = w.value.line.replace('- [-]', '- [ ]').replace(/\s+❌\s+\d{4}-\d{2}-\d{2}/g, '').replace(/\s+\[cancelled::[^\]]+\]/g, '');
					const content = w.value.content.replace(w.value.line, newLine);
					await writeVaultByCdp(cdp, w.value.file, content);
					await sleep(1500);
					await triggerSync(cdp, false);
					const reopened = await waitFor(async () => {
						const r = await tt.getTask(task.projectId, task.id);
						return (r.ok && r.data?.status === 0) ? r.data : null;
					}, { timeout: 90000, label: 'reopen TT' });
					record(group, 'Vault [ ] reopen updates TickTick status to 0', reopened.ok, reopened.value ? `status=${reopened.value.status}` : reopened.error, ['wontDoStatus.test.ts']);
				}
			}

			// vault -> TickTick abandon
			const title2 = safeTitle(group, 'vault-abandon');
			const task2 = await tt.createTask(tt.inboxId, title2);
			created.push(task2);
			const v2 = await waitForVaultLine(cdp, task2.id, [title2], { timeout: 120000 });
			if (v2.ok) {
				const newLine = v2.value.line.replace('- [ ]', '- [-]');
				await writeVaultByCdp(cdp, v2.value.file, v2.value.content.replace(v2.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const abandoned = await waitFor(async () => {
					const r = await tt.getTask(task2.projectId, task2.id);
					return (r.ok && r.data?.status === -1) ? r.data : null;
				}, { timeout: 90000, label: 'abandon TT' });
				record(group, 'Vault [-] updates TickTick status to -1', abandoned.ok, abandoned.value ? `status=${abandoned.value.status}` : abandoned.error, ['wontDoStatus.operations.test.ts','services/taskModificationDetector.cancelledRepair.test.ts']);
			} else {
				record(group, 'Vault [-] updates TickTick status to -1', false, 'setup failed', ['wontDoStatus.operations.test.ts']);
			}
		}

		// ---------- G2 In progress ----------
		if (shouldRun('G2')) {
			const group = 'G2';
			const title = safeTitle(group, 'inprogress');
			const task = await tt.createTask(tt.inboxId, title);
			created.push(task);
			const v = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			if (v.ok) {
				const newLine = v.value.line.replace('- [ ]', '- [/]');
				await writeVaultByCdp(cdp, v.value.file, v.value.content.replace(v.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const kept = await waitFor(async () => {
					const found = await findVaultLineById(cdp, task.id);
					const r = await tt.getTask(task.projectId, task.id);
					if (found.line?.includes('- [/]') && r.ok && r.data?.status === 0) return { found, tt: r.data };
					return null;
				}, { timeout: 90000, label: 'in-progress preserved' });
				record(group, 'Vault [/] stays open and does not move TickTick to complete', kept.ok, kept.value ? `ttStatus=${kept.value.tt.status} line=${kept.value.found.line}` : kept.error, ['wontDoStatus.test.ts','wontDoStatus.operations.test.ts','pull_field_mapping.test.ts']);
			} else {
				record(group, 'Vault [/] stays open and does not move TickTick to complete', false, 'setup failed', ['wontDoStatus.test.ts']);
			}
		}
		// ---------- G3 Completion dates ----------
		if (shouldRun('G3')) {
			const group = 'G3';
			const title = safeTitle(group, 'completion');
			const completedDate = today(-1);
			const task = await tt.createTask(tt.inboxId, title, { dueDate: isoForDate(today(2)), completedTime: isoForDate(completedDate) });
			created.push(task);
			await tt.completeTask(task.id, task.projectId);
			const got = await triggerSyncAndWait(cdp, false, async () => {
				const f = await findVaultLineById(cdp, task.id);
				const dvOk = f.line && (f.line.includes('[completion::') || f.line.includes('✅') || f.line.includes('❌'));
				return dvOk ? f : null;
			}, { timeout: 120000, label: 'completion marker' });
			record(group, 'Completed task writes completion marker', got.ok, got.value?.line || got.error, ['dateMan_completion_date_209.test.ts','wontDoStatus.test.ts']);

			if (got.ok) {
				const line1 = got.value.line;
				const tt1 = await tt.getTask(task.projectId, task.id);
				await triggerSync(cdp, false);
				await sleep(4000);
				const found = await findVaultLineById(cdp, task.id);
				const tt2 = await tt.getTask(task.projectId, task.id);
				const stable = found.line === line1 && tt1.data?.dueDate === tt2.data?.dueDate;
				record(group, 'Second sync does not push a spurious due-date edit (#209)', stable, `lineStable=${found.line === line1} dueStable=${tt1.data?.dueDate === tt2.data?.dueDate}`, ['dateMan_completion_date_209.test.ts']);
			}

			const title2 = safeTitle(group, 'scheduled');
			const task2 = await tt.createTask(tt.inboxId, title2, { startDate: isoForDate(today(1)), dueDate: isoForDate(today(3)), timeZone: 'UTC' });
			created.push(task2);
			const sch = await waitForVaultLine(cdp, task2.id, [title2], { timeout: 120000 });
			const line = sch.value?.line || '';
			record(group, 'Scheduled and due dates both appear in vault', sch.ok && line.includes(today(1)) && line.includes(today(3)), line, ['dateMan_scheduled.test.ts','dateMan_timezone_drift.test.ts']);
		}

		// ---------- G4 Format ----------
		if (shouldRun('G4')) {
			const group = 'G4';
			const settings0 = await getSettingsFromFile();
			const original = settings0.taskFormat || 'emoji';
			const other = original === 'emoji' ? 'dataview' : 'emoji';
			const marker = (format) => format === 'emoji' ? '📅' : '[due::';
			const title = safeTitle(group, 'format');
			const task = await tt.createTask(tt.inboxId, title, { dueDate: isoForDate(today(2)), repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1', priority: 5 });
			created.push(task);
			const first = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			record(group, `Task writes configured format (${original})`, first.ok && first.value.line.includes(marker(original)), first.value?.line || first.error, ['dataviewFormat.test.ts']);

			try {
				// A settings change alone is not a task update. Change the task in
				// TickTick so the plugin has a reason to rewrite the vault line.
				await setSettingsByFile(cdp, { taskFormat: other });
				await tt.updateTask(task.id, task.projectId, { dueDate: isoForDate(today(4)) });
				const switched = await waitForVaultLine(cdp, task.id, [marker(other), today(4)], { timeout: 120000 });
				record(group, `Switching format converts line to ${other}`, switched.ok, switched.value?.line || switched.error, ['dataviewFormat.test.ts']);

				await setSettingsByFile(cdp, { taskFormat: original });
				await tt.updateTask(task.id, task.projectId, { dueDate: isoForDate(today(5)) });
				const restored = await waitForVaultLine(cdp, task.id, [marker(original), today(5)], { timeout: 120000 });
				record(group, `Switching format back converts line to ${original}`, restored.ok, restored.value?.line || restored.error, ['dataviewFormat.test.ts']);

				// Reading is independent of writing: put the opposite date format
				// on the vault line and make sure the new date reaches TickTick.
				const title2 = safeTitle(group, 'read-other-format');
				const task2 = await tt.createTask(tt.inboxId, title2, { dueDate: isoForDate(today(6)) });
				created.push(task2);
				const v2 = await waitForVaultLine(cdp, task2.id, [title2], { timeout: 120000 });
				if (v2.ok) {
					const otherLine = original === 'emoji'
						? v2.value.line.replace(`📅 ${today(6)}`, `[due:: ${today(7)}]`)
						: v2.value.line.replace(`[due:: ${today(6)}]`, `📅 ${today(7)}`);
					await writeVaultByCdp(cdp, v2.value.file, v2.value.content.replace(v2.value.line, otherLine));
					await sleep(1500);
					await triggerSync(cdp, false);
					const read = await waitFor(async () => {
						const r = await tt.getTask(task2.projectId, task2.id);
						return r.ok && String(r.data?.dueDate || '').startsWith(today(7)) ? r.data : null;
					}, { timeout: 90000, label: 'other date format read' });
					record(group, 'Both formats are read regardless of configured output', read.ok, read.value ? `dueDate=${read.value.dueDate}` : read.error, ['dataviewFormat.test.ts']);
				} else {
					record(group, 'Both formats are read regardless of configured output', false, 'setup failed', ['dataviewFormat.test.ts']);
				}
			} finally {
				await setSettingsByFile(cdp, { taskFormat: original });
			}
		}

		// ---------- G5 Vault-only fields ----------
		if (shouldRun('G5')) {
			const group = 'G5';
			const title = safeTitle(group, 'fields');
			const task = await tt.createTask(tt.inboxId, title, { dueDate: isoForDate(today(2)) });
			created.push(task);
			const format = (await getSettingsFromFile()).taskFormat || 'emoji';
			const emoji = format !== 'dataview';
			const v = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			if (v.ok) {
				const idPart = PREFIX.replace(/-/g, '').slice(0, 8);
				const idNeedle = emoji ? `🆔 ${idPart}` : `[id:: ${idPart}]`;
				const depNeedle = emoji ? '⛔ dep123' : '[dependsOn:: dep123]';
				const finishNeedle = emoji ? '🏁 delete' : '[onCompletion:: delete]';
				const decorations = emoji
					? `🆔 ${idPart} ⛔ dep123 🏁 delete`
					: `[id:: ${idPart}] [dependsOn:: dep123] [onCompletion:: delete]`;
				const decorated = `${v.value.line} ${decorations} [owner:: Sam]`;
				await writeVaultByCdp(cdp, v.value.file, v.value.content.replace(v.value.line, decorated));
				await sleep(1500);

				// Force a real line rewrite. Adding metadata alone may not
				// register as a task update, and a no-op sync intentionally
				// leaves the line untouched.
				await tt.updateTask(task.id, task.projectId, { dueDate: isoForDate(today(3)) });
				await triggerSync(cdp, false);
				const preserved = await waitFor(async () => {
					const f = await findVaultLineById(cdp, task.id);
					const l = f.line || '';
					const all = l.includes(idNeedle) && l.includes(depNeedle) && l.includes(finishNeedle) && l.includes('[owner:: Sam]') && l.includes(today(3));
					const once = (l.match(/\[owner::/g) || []).length === 1 && (l.match(/\[id::|🆔/g) || []).length === 1;
					return all && once ? f : null;
				}, { timeout: 120000, label: 'vault fields preserved' });
				record(group, 'Tasks-only and unknown fields survive a rewrite exactly once', preserved.ok, preserved.value?.line || preserved.error, ['dataviewFormat.test.ts']);

				const ttTask = await tt.getTask(task.projectId, task.id);
				const titleClean = !String(ttTask.data?.title || '').includes('🆔') && !String(ttTask.data?.title || '').includes('[owner::')
					&& !String(ttTask.data?.title || '').includes('[id::');
				record(group, 'Vault-only fields are not sent in TickTick title', titleClean, ttTask.data?.title || 'missing', ['dataviewFormat.test.ts']);
			} else {
				record(group, 'Tasks-only and unknown fields survive a rewrite exactly once', false, 'setup failed', ['dataviewFormat.test.ts']);
			}
		}

		// ---------- G8 Reminders ----------
		if (shouldRun('G8')) {
			const group = 'G8';
			const title = safeTitle(group, 'reminder');
			const task = await tt.createTask(tt.inboxId, title, {
				dueDate: isoForDate(today(2)),
				reminders: [{ trigger: 'TRIGGER:PT30M' }],
			});
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			record(group, 'TickTick reminder renders as ⏰ token', got.ok && (got.value.line || '').includes('⏰ 30m'), got.value?.line || got.error, ['taskParser.reminders.test.ts','reminderConverter.test.ts','api/reminderPayload.test.ts']);

			if (got.ok) {
				const newLine = got.value.line.replace('⏰ 30m', '⏰ 1h');
				await writeVaultByCdp(cdp, got.value.file, got.value.content.replace(got.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const changed = await waitFor(async () => {
					const r = await tt.getTask(task.projectId, task.id);
					const trg = JSON.stringify(r.data?.reminders || []);
					return trg.includes('PT1H') || trg.includes('P0DT1H0M0S') ? r.data : null;
				}, { timeout: 90000, label: 'reminder update' });
				record(group, 'Vault ⏰ edit updates TickTick reminder', changed.ok, changed.value ? JSON.stringify(changed.value.reminders) : changed.error, ['taskParser.reminders.test.ts']);
			}
		}

		// ---------- G9 Recurrence ----------
		if (shouldRun('G9')) {
			const group = 'G9';
			const title = safeTitle(group, 'recurrence');
			const task = await tt.createTask(tt.inboxId, title, { dueDate: isoForDate(today(2)), repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1', repeatFrom: 'DUE_DATE' });
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			const hasRepeat = got.ok && ((got.value.line || '').includes('🔁') || (got.value.line || '').includes('[repeat::'));
			record(group, 'TickTick RRULE renders as Tasks recurrence', hasRepeat, got.value?.line || got.error, ['RecurrenceConverter.test.ts']);

			if (got.ok) {
				const newLine = (got.value.line.replace(/🔁[^📅\[]*?(\s+📅|$)/, '🔁 every week $1') || '').replace(/\[repeat::[^\]]+\]/, '[repeat:: every week]');
				await writeVaultByCdp(cdp, got.value.file, got.value.content.replace(got.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const changed = await waitFor(async () => {
					const r = await tt.getTask(task.projectId, task.id);
					return String(r.data?.repeatFlag || '').includes('FREQ=WEEKLY') ? r.data : null;
				}, { timeout: 90000, label: 'recurrence update' });
				record(group, 'Vault recurrence updates TickTick RRULE', changed.ok, changed.value?.repeatFlag || changed.error, ['RecurrenceConverter.test.ts']);
			}
		}
		// ---------- G14 New file/default folder ----------
		if (shouldRun('G14')) {
			const group = 'G14';
			const title = safeTitle(group, 'placement');
			const task = await tt.createTask(tt.inboxId, title);
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			record(group, 'New TickTick task placed into mapped vault file', got.ok, got.value?.file || got.error, ['NewFileMap.addTask.test.ts','services/updatePathWritesMissingTasks.test.ts']);
		}

		// ---------- G10 Notes ----------
		if (shouldRun('G10')) {
			const group = 'G10';
			const title = safeTitle(group, 'notes');
			const note = `${PREFIX}note line`;
			const task = await tt.createTask(tt.inboxId, title, { content: note });
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			const hasNote = got.ok && (got.value.content || '').includes(note);
			record(group, 'TickTick note appears as vault note line', hasNote, got.value?.line || got.error, ['getNoteString.test.ts','convertTaskToLine.note-first-line.test.ts','convertLineToTask.note-destination.test.ts']);

			if (got.ok && !hasNote) {
				// Note line may be below the task; force a sync and re-check.
				await triggerSync(cdp, false);
				const second = await waitFor(async () => {
					const r = await findVaultLineById(cdp, task.id);
					return (r.content || '').includes(note) ? r : null;
				}, { timeout: 90000, label: 'note line' });
				record(group, 'TickTick note appears after full sync', second.ok, second.value?.line || second.error, ['getNoteString.test.ts']);
			}
		}

		// ---------- G11 Tags ----------
		if (shouldRun('G11')) {
			const group = 'G11';
			const title = safeTitle(group, 'tags');
			const tag = `e2e${RUN_ID}`;
			const task = await tt.createTask(tt.inboxId, title, { tags: [tag] });
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			record(group, 'TickTick tag renders in vault line', got.ok && (got.value.line || '').includes(`#${tag}`), got.value?.line || got.error, ['taskParser.test.ts','services/TagService.test.ts']);

			if (got.ok) {
				const newLine = `${got.value.line.replace(`#${tag}`, `#${tag} #child/deep`)}`;
				await writeVaultByCdp(cdp, got.value.file, got.value.content.replace(got.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const tagged = await waitFor(async () => {
					const r = await tt.getTask(task.projectId, task.id);
					return (r.data?.tags || []).some(t => String(t).includes('deep')) ? r.data : null;
				}, { timeout: 90000, label: 'tag update' });
				record(group, 'Vault tag edit updates TickTick tags', tagged.ok, tagged.value ? JSON.stringify(tagged.value.tags) : tagged.error, ['taskParser.test.ts','services/TagService.test.ts']);
			}
		}

		// ---------- G6 Move / parent ----------
		if (shouldRun('G6')) {
			const group = 'G6';
			const projects = await tt.getProjects();
			const target = (projects.data || []).find(p => p.id !== tt.inboxId && !String(p.name || '').toLowerCase().includes('archiv'));
			const title = safeTitle(group, 'move');
			const task = await tt.createTask(tt.inboxId, title);
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			if (!got.ok) record(group, 'TickTick project move updates vault file', false, 'setup failed', ['taskModificationDetector.move.test.ts']);
			else if (!target) skip(group, 'TickTick project move updates vault file', 'no second project available', ['taskModificationDetector.move.test.ts']);
			else {
				await tt.moveProject(task.id, tt.inboxId, target.id);
				const moved = await triggerSyncAndWait(cdp, false, async () => {
					const f = await findVaultLineById(cdp, task.id);
					const path = await findFileForProject(cdp, target.id);
					return f.line && path && normalizePath(f.file || '').toLowerCase() === normalizePath(path || '').toLowerCase() ? { f, path } : null;
				}, { timeout: 120000, label: 'project move' });
				record(group, 'TickTick project move updates vault file', moved.ok, moved.value ? `${moved.value.f.file} expected ${moved.value.path}` : moved.error, ['taskModificationDetector.move.test.ts']);
			}

			const parentTitle = safeTitle(group, 'parent');
			const childTitle = safeTitle(group, 'child');
			const parent = await tt.createTask(tt.inboxId, parentTitle);
			const child = await tt.createTask(tt.inboxId, childTitle, { parentId: parent.id });
			created.push(parent, child);
			const childGot = await waitForVaultLine(cdp, child.id, [childTitle], { timeout: 120000 });
			record(group, 'TickTick parent-child renders with indentation', childGot.ok && /^\s+[-*]\s/.test(childGot.value.line || ''), childGot.value?.line || childGot.error, ['taskModificationDetector.parent.test.ts']);

			if (childGot.ok) {
				const newLine = childGot.value.line.replace(/^\s+/, '');
				await writeVaultByCdp(cdp, childGot.value.file, childGot.value.content.replace(childGot.value.line, newLine));
				await sleep(1500);
				await triggerSync(cdp, false);
				const reparented = await waitFor(async () => {
					const r = await tt.getTask(child.projectId, child.id);
					return r.data?.parentId == null || r.data?.parentId === '' ? r.data : null;
				}, { timeout: 90000, label: 'parent removal' });
				record(group, 'Vault unindent clears TickTick parent', reparented.ok, reparented.value ? `parentId=${reparented.value.parentId}` : reparented.error, ['taskModificationDetector.parent.test.ts']);
			}
		}

		// ---------- G7 Deletion ----------
		if (shouldRun('G7')) {
			const group = 'G7';
			const title = safeTitle(group, 'deleted');
			const task = await tt.createTask(tt.inboxId, title);
			created.push(task);
			const got = await waitForVaultLine(cdp, task.id, [title], { timeout: 120000 });
			if (!got.ok) record(group, 'TickTick delete removes vault line', false, 'setup failed', ['taskModificationDetector.deleted.test.ts']);
			else {
				await tt.deleteTask(task.id, task.projectId);
				const gone = await triggerSyncAndWait(cdp, false, async () => {
					const f = await findVaultLineById(cdp, task.id);
					return f.local && !f.line ? f : null;
				}, { timeout: 120000, label: 'vault line removed' });
				record(group, 'TickTick delete removes vault line', gone.ok, gone.value?.file || gone.error, ['taskModificationDetector.deleted.test.ts']);
			}

			const title2 = safeTitle(group, 'missingline');
			const task2 = await tt.createTask(tt.inboxId, title2);
			created.push(task2);
			const got2 = await waitForVaultLine(cdp, task2.id, [title2], { timeout: 120000 });
			if (got2.ok) {
				const content = got2.value.content.replace(got2.value.line + '\n', '');
				await writeVaultByCdp(cdp, got2.value.file, content);
				await sleep(1500);
				await triggerSync(cdp, false);
				await sleep(5000);
				const repaired = await findVaultLineById(cdp, task2.id);
				const local = await getLocalTask(cdp, task2.id);
				const ttTask = await tt.getTask(task2.projectId, task2.id);
				record(group, 'Missing vault line repair does not delete the TickTick task', ttTask.ok && ttTask.data?.deleted !== 1, `line=${!!repaired.line} localDeleted=${local?.deleted} ttDeleted=${ttTask.data?.deleted}`, ['services/updatePathWritesMissingTasks.test.ts']);
			}
		}

		// ---------- G13 List lifecycle ----------
		if (shouldRun('G13')) {
			const group = 'G13';
			const vitest = [
				'services/listLifecycle.actions.test.ts',
				'services/listLifecycle.trash.test.ts',
				'services/listLifecycle.restore.test.ts',
				'services/listLifecycle.pause.test.ts',
				'services/ProjectSyncService.test.ts',
				'api/projectLifecycle.test.ts'
			];
			const g13Before = await getSettingsFromFile();
			const archiveFolder = (g13Before.archivedListsFolder || 'Archived').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
			try {
				// The plugin's list actions are exercised directly below. Turning
				// off lifecycle prompts keeps a pre-existing archived list in the
				// vault from blocking the run.
				await setSettingsByFile(cdp, { handleArchivedLists: false, handleDeletedLists: false });

				// --- list created through the plugin: create -> task -> archive -> restore -> pause -> delete
				const name = safeTitle(group, 'managed');
				const createOk = await pluginCall(cdp, `p.listLifecycleService.createList(${JSON.stringify(name)})`, 60000);
				const remoteCreated = await waitFor(async () => {
					const r = await tt.getProjects();
					return (r.data || []).find(p => p.name === name) || null;
				}, { timeout: 90000, label: 'created project' });
				const projectId = remoteCreated.value?.id || null;
				if (projectId) createdProjects.push({ id: projectId, name });
				record(group, 'Plugin creates a list in TickTick', createOk === true && !!projectId, projectId || remoteCreated.error || 'no project returned', vitest);
				if (!projectId) throw new Error('list creation did not return a project id');

				const localCreated = await waitForLocalProject(cdp, projectId, lp => !!lp.project && !lp.deleted, { timeout: 60000 });
				record(group, 'New list is cached locally', localCreated.ok, localCreated.value?.project?.name || localCreated.error, vitest);

				const createdPath = await waitForProjectPath(cdp, projectId, () => true, { timeout: 90000 });
				record(group, 'New list gets a vault file', createdPath.ok, createdPath.value || createdPath.error, vitest);

				const taskTitle = safeTitle(group, 'list-task');
				const task = await tt.createTask(projectId, taskTitle);
				created.push(task);
				const imported = await waitForVaultLine(cdp, task.id, [taskTitle], { timeout: 120000 });
				const inListFile = imported.ok && createdPath.ok
					&& normalizePath(imported.value.file).toLowerCase() === normalizePath(createdPath.value).toLowerCase();
				record(group, 'Task in the new list imports into its own file', inListFile, imported.value ? imported.value.file : imported.error, vitest);

				const archiveOk = await pluginCall(cdp, `p.listLifecycleService.archiveList(${JSON.stringify(projectId)})`, 60000);
				const archivedState = await waitForLocalProject(cdp, projectId, lp => !!lp.archived && !!lp.syncPaused, { timeout: 60000 });
				const archivedPath = await waitForProjectPath(cdp, projectId, p => {
					const normalized = normalizePath(p).toLowerCase();
					return !!archiveFolder && normalized.startsWith(`${archiveFolder.toLowerCase()}/`);
				}, { timeout: 60000 });
				const remoteArchived = await waitFor(async () => {
					const p = await tt.getProjectById(projectId);
					return p && isClosedProject(p) ? p : null;
				}, { timeout: 60000, label: 'remote archived' });
				record(group, 'Archive moves the list file to the archive folder', archiveOk === true && archivedState.ok && archivedPath.ok && remoteArchived.ok, `closed=${remoteArchived.value?.closed} path=${archivedPath.value || archivedPath.error}`, vitest);

				const restoreOk = await pluginCall(cdp, `p.listLifecycleService.restoreList(${JSON.stringify(projectId)})`, 60000);
				const restoredState = await waitForLocalProject(cdp, projectId, lp => !lp.archived && !lp.syncPaused && !lp.deleted, { timeout: 60000 });
				const restoredPath = await waitForProjectPath(cdp, projectId, p => createdPath.ok
					&& normalizePath(p).toLowerCase() === normalizePath(createdPath.value).toLowerCase(), { timeout: 60000 });
				const remoteRestored = await waitFor(async () => {
					const p = await tt.getProjectById(projectId);
					return p && !isClosedProject(p) ? p : null;
				}, { timeout: 60000, label: 'remote restored' });
				record(group, 'Restore puts the list file back and resumes sync', restoreOk === true && restoredState.ok && restoredPath.ok && remoteRestored.ok, restoredPath.value || restoredPath.error, vitest);

				await pluginCall(cdp, `p.listLifecycleService.setListPaused(${JSON.stringify(projectId)}, true)`, 30000);
				const pausedState = await waitForLocalProject(cdp, projectId, lp => !!lp.userPaused, { timeout: 30000 });
				const pausedTitle = safeTitle(group, 'paused-task');
				const pausedTask = await tt.createTask(projectId, pausedTitle);
				created.push(pausedTask);
				await triggerSync(cdp, false);
				await sleep(4000);
				const pausedContent = restoredPath.ok ? (await readVaultByCdp(cdp, restoredPath.value)) || '' : '';
				const pausedNotImported = !pausedContent.includes(pausedTask.id) && !pausedContent.includes(pausedTitle);
				record(group, 'Paused list is left out of a sync', pausedState.ok && pausedNotImported, pausedState.ok ? `imported=${!pausedNotImported}` : pausedState.error, vitest);

				await pluginCall(cdp, `p.listLifecycleService.setListPaused(${JSON.stringify(projectId)}, false)`, 30000);
				const resumedState = await waitForLocalProject(cdp, projectId, lp => !lp.userPaused && !lp.syncPaused, { timeout: 30000 });
				// Changes made while a list is paused are not applied and the delta
				// cursor moves on, so a full sync is the catch-up path after resume.
				await triggerSync(cdp, true);
				const resumedImport = await waitForVaultLine(cdp, pausedTask.id, [pausedTitle], { timeout: 120000 });
				record(group, 'Resumed list syncs again', resumedState.ok && resumedImport.ok, resumedImport.value ? resumedImport.value.file : resumedImport.error, vitest);

				const managedTaskId = task.id;
				const deleteOk = await pluginCall(cdp, `p.listLifecycleService.deleteList(${JSON.stringify(projectId)})`, 60000);
				const localGone = await waitFor(async () => (await getLocalProject(cdp, projectId)) ? null : true, { timeout: 60000, label: 'local list removed' });
				const remoteGone = await waitFor(async () => (await tt.getProjectById(projectId)) ? null : true, { timeout: 60000, label: 'remote list removed' });
				const fileGone = restoredPath.ok
					? await waitFor(async () => !(await vaultPathExists(cdp, restoredPath.value)), { timeout: 60000, label: 'list file removed' })
					: { ok: false, error: 'path unknown' };
				const managedLocal = await getLocalTask(cdp, managedTaskId);
				record(group, 'Delete removes the list, its file and its task records', deleteOk === true && localGone.ok && remoteGone.ok && fileGone.ok && !!managedLocal?.deleted, `deleted=${deleteOk} local=${localGone.ok} remote=${remoteGone.ok} file=${fileGone.ok} taskDeleted=${managedLocal?.deleted}`, vitest);

				// --- list created through the API: project-sync creation + rename paths
				const apiName = safeTitle(group, 'api');
				const apiProject = await tt.createProject(apiName);
				createdProjects.push({ id: apiProject.id, name: apiName });
				const apiImported = await waitForVaultProject(cdp, apiProject.id, { timeout: 120000 });
				record(group, 'List created through the API syncs into the vault', apiImported.ok, apiImported.value?.path || apiImported.error, vitest);

				const apiTaskTitle = safeTitle(group, 'api-task');
				const apiTask = await tt.createTask(apiProject.id, apiTaskTitle);
				created.push(apiTask);
				const apiTaskLine = await waitForVaultLine(cdp, apiTask.id, [apiTaskTitle], { timeout: 120000 });
				record(group, 'Task in an API-created list imports into its file', apiTaskLine.ok, apiTaskLine.value?.file || apiTaskLine.error, vitest);

				const renamed = `${apiName}-renamed`;
				await tt.renameProject(apiProject.id, renamed);
				await triggerSync(cdp, false);
				const renamedPath = await waitForProjectPath(cdp, apiProject.id, p => {
					const normalized = normalizePath(p).toLowerCase();
					return normalized === `${renamed.toLowerCase()}.md` || normalized.endsWith(`/${renamed.toLowerCase()}.md`);
				}, { timeout: 120000 });
				const renamedLocal = await waitForLocalProject(cdp, apiProject.id, lp => lp.project?.name === renamed, { timeout: 120000 });
				const renamedContent = renamedPath.ok ? (await readVaultByCdp(cdp, renamedPath.value)) || '' : '';
				const renamedKeepsTask = renamedContent.includes(apiTask.id) || renamedContent.includes(apiTaskTitle);
				record(group, 'Renaming a list renames its vault file and keeps its tasks', renamedPath.ok && renamedLocal.ok && renamedKeepsTask, renamedPath.value || renamedPath.error, vitest);

				const apiDeleteOk = await pluginCall(cdp, `p.listLifecycleService.deleteList(${JSON.stringify(apiProject.id)})`, 60000);
				const apiGone = await waitFor(async () => {
					const local = await getLocalProject(cdp, apiProject.id);
					const remote = await tt.getProjectById(apiProject.id);
					return !local && !remote ? true : null;
				}, { timeout: 60000, label: 'api list removed' });
				record(group, 'Disposable API list cleans up completely', apiDeleteOk === true && apiGone.ok, apiGone.ok ? 'remote+local removed' : apiGone.error, vitest);
			} catch (e) {
				record(group, 'List lifecycle scenario', false, e.message, vitest);
			} finally {
				await setSettingsByFile(cdp, {
					handleArchivedLists: g13Before.handleArchivedLists,
					handleDeletedLists: g13Before.handleDeletedLists
				}).catch(() => null);
			}
		}

		// ---------- G15 Settings matrix (taskFormat done in G4) ----------
		if (shouldRun('G15')) {
			const after = await getSettingsFromFile();
			const ok = after.taskFormat === settingsBefore.taskFormat;
			record('G15', 'Runner restores mutated settings (taskFormat)', ok, `taskFormat=${after.taskFormat} expected=${settingsBefore.taskFormat}`, ['dataviewFormat.test.ts','getNoteString.test.ts','taskParser.ticktickTag.test.ts']);
		}

		// Mark unit-only files honestly.
		skip('UNIT', 'Pure function, mock, CSS, and DOM unit gates remain in Vitest', 'run npm test for these; not reproducible with meaningful live-data assertions', [
			'wontDoStatus.styles.test.ts','version.test.ts','tasks.test.ts','sync.test.ts','services/TickTickService.test.ts',
			'services/TicktickRestAPI.test.ts','repositories/TaskRepository.test.ts','repositories/TaskCache.test.ts',
			'repositories/FileTaskQueries.test.ts','query/TaskDisplayProcessor.test.ts','services/popoutCompatibility.test.ts','services/atomicFileWrites.test.ts','dexieBundling.test.ts','db/projects.test.ts','conflicts.test.ts','api/reminderPayload.test.ts','api/responseBoundary.test.ts','a11yStyles.test.ts','modals/duplicateSortA11y.test.ts','ui/settingsDefinitions.test.ts'
		]);

		log(`TOTAL results=${results.length} pass=${results.filter(r => r.passed === true).length} fail=${results.filter(r => r.passed === false).length} skip=${results.filter(r => r.passed === null).length}`);
	} finally {
		// Restore only settings the runner intentionally mutates. Do NOT restore
		// the whole data.json: sync updates checkpoint/device state during a run.
		try {
			const dataPath = resolve(PLUGIN_DIR, 'data.json');
			const cur = await readSettingsJson();
			if (cur.taskFormat !== settingsBefore.taskFormat) {
				cur.taskFormat = settingsBefore.taskFormat;
				writeFileSync(dataPath, JSON.stringify(cur, null, 2), 'utf8');
				if (ctx.cdp) await pluginCall(ctx.cdp, `(async()=>{ await p.loadSettings(); return true; })()`).catch(() => null);
			}
		} catch (e) {
			log(`settings restore warn: ${e.message}`);
		}
		if (!KEEP_TASKS) {
			await cleanupTasks(tt, created);
			if (ctx.cdp) {
				await cleanupProjects(ctx.cdp, tt, createdProjects);
				const ids = created.map(t => t.id).filter(Boolean);
				await hardDeleteLocal(ctx.cdp, ids).catch(() => null);
			}
		}
		if (ctx.cdp) ctx.cdp.close();
	}
}

run().catch(e => { log('FATAL ' + (e?.stack || e)); process.exitCode = 1; });
