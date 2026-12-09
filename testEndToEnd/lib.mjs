import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, copyFileSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import net from 'net';
import WebSocket from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export const PLUGIN_DIR = resolve('E:\\otherDev\\test-vault\\.obsidian\\plugins\\tickticksync');
export const VAULT_PATH = 'E:\\otherDev\\test-vault';
export const DEBUG_PORT = 9222;
export const LOGFILE = resolve(__dirname, 'e2e_run.log');

// Log to stdout + logfile
export function log(msg) {
  const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
  process.stdout.write(line + '\n');
  try { appendFileSync(LOGFILE, line + '\n'); } catch {}
}

// Read .env credentials
export function readEnv() {
  const text = readFileSync(resolve(__dirname, '.env'), 'utf8');
  const lines = text.trim().split('\n');
  return {
    user: lines[0].split('=', 2)[1].replace(/['"]/g, '').trim(),
    pass: lines[1].split('=', 2)[1].replace(/['"]/g, '').trim()
  };
}

// ============================
// TickTick API Client
// ============================
export class TickTickAPI {
  constructor() {
    this.token = '';
    this.inboxId = '';
    this.cookieJar = {};
  }

  xDevice() {
    const h = '0123456789abcdef';
    let id = '66';
    for (let i = 0; i < 22; i++) id += h[Math.floor(Math.random() * 16)];
    return JSON.stringify({ platform: 'web', os: 'Windows 10', device: 'Firefox 117.0', name: '', version: 6070, id, channel: 'website', campaign: '', websocket: '' });
  }

  parseSetCookie(setCookies) {
    if (!setCookies || !setCookies.length) return;
    for (const entry of setCookies) {
      const parts = entry.split(';')[0].trim();
      const eq = parts.indexOf('=');
      if (eq > 0) this.cookieJar[parts.substring(0, eq)] = parts.substring(eq + 1);
    }
  }

  async fetch(method, url, body) {
    const headers = { 'Content-Type': 'application/json', 'x-device': this.xDevice(), 'X-Requested-With': 'XMLHttpRequest' };
    if (this.token) headers['t'] = this.token;
    const c = Object.entries(this.cookieJar).map(([k, v]) => k + '=' + v).join('; ');
    if (c) headers['Cookie'] = c;
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    this.parseSetCookie(res.headers.getSetCookie());
    const text = await res.text();
    try { return { status: res.status, data: JSON.parse(text), ok: res.ok }; }
    catch { return { status: res.status, data: text, ok: false }; }
  }

  async login(user, pass) {
    const res = await this.fetch('POST', 'https://ticktick.com/api/v2/user/signon?wc=true&remember=true', { username: user, password: pass });
    if (!res.ok || !res.data?.token) throw new Error('Login failed: ' + JSON.stringify(res.data));
    this.token = res.data.token;
    this.inboxId = res.data.inboxId;
    log('[API] Login OK: inboxId=' + this.inboxId);
  }

  async getProjects() {
    return this.fetch('GET', 'https://api.ticktick.com/api/v2/projects');
  }

  async createTask(projectId, title, opts = {}) {
    const oid = opts.id || [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
    const modTime = new Date().toISOString().replace('Z', '+0000');
    const body = {
      id: oid, projectId, title, content: opts.content || 'E2E test task',
      desc: '', startDate: null, dueDate: null, timeZone: 'America/Chicago',
      isAllDay: true, reminder: null, reminders: [], repeatFlag: null,
      priority: opts.priority != null ? opts.priority : 0,
      status: opts.status != null ? opts.status : 0,
      items: opts.items || [], progress: 0,
      modifiedTime: modTime, deleted: 0, assignee: null,
      isDirty: true, local: true, remindTime: null, tags: opts.tags || [],
      childIds: opts.childIds || [], parentId: opts.parentId || null
    };
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/task', body);
    if (!res.ok) { log('[API] createTask FAILED: ' + JSON.stringify(res.data).substring(0, 200)); return null; }
    return res.data;
  }

  async updateTask(taskData) {
    const modTime = new Date().toISOString().replace('Z', '+0000');
    const body = {
      add: [], addAttachments: [], delete: [], deleteAttachments: [],
      updateAttachments: [], update: [{ ...taskData, modifiedTime: modTime }]
    };
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/task', body);
    if (!res.ok) { log('[API] updateTask FAILED: ' + JSON.stringify(res.data).substring(0, 200)); return null; }
    return res.data;
  }

  async batchTask(updates = [], deletes = []) {
    const modTime = new Date().toISOString().replace('Z', '+0000');
    const body = {
      add: [], addAttachments: [], delete: [],
      deleteAttachments: [], updateAttachments: [],
      update: updates.map(u => ({ ...u, modifiedTime: modTime }))
    };
    if (deletes.length > 0) body.delete = deletes;
    return this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/task', body);
  }

  async deleteTask(taskId, projectId) {
    const modTime = new Date().toISOString().replace('Z', '+0000');
    const body = {
      add: [], addAttachments: [], delete: [{ taskId, projectId }],
      deleteAttachments: [], updateAttachments: [], update: []
    };
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/task', body);
    if (!res.ok) log('[API] deleteTask WARN: ' + JSON.stringify(res.data).substring(0, 200));
    else log('[API] deleteTask OK: ' + taskId);
    return res.ok;
  }

  async closeTask(taskId, projectId) {
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/task/' + taskId + '/close', {});
    if (!res.ok) log('[API] closeTask WARN: ' + JSON.stringify(res.data).substring(0, 200));
    return res.ok;
  }

  async getUpdatedTasks(since = 0) {
    return this.fetch('GET', 'https://api.ticktick.com/api/v2/batch/check/' + since);
  }

  async getTaskDetails(taskId, projectId) {
    return this.fetch('GET', 'https://api.ticktick.com/api/v2/task/' + projectId + '/' + taskId);
  }

  async moveTaskProject(taskId, fromProjectId, toProjectId) {
    const body = [{ fromProjectId, toProjectId, taskId, sortOrder: -1 }];
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/taskProject', body);
    if (!res.ok) log('[API] moveTaskProject WARN: ' + JSON.stringify(res.data).substring(0, 200));
    return res.ok;
  }

  async moveTaskParent(taskId, parentId, projectId) {
    const body = [{ parentId, projectId, taskId }];
    const res = await this.fetch('POST', 'https://api.ticktick.com/api/v2/batch/taskParent', body);
    if (!res.ok) log('[API] moveTaskParent WARN: ' + JSON.stringify(res.data).substring(0, 200));
    return res.ok;
  }
}

// ============================
// CDP / Obsidian helpers
// ============================

export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => { server.close(); resolve(true); });
    server.listen(port, '127.0.0.1');
  });
}

export async function getCdpPages() {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:' + DEBUG_PORT + '/json', r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

export function killObsidian() {
  try { execSync('taskkill /F /IM Obsidian.exe 2>nul', { stdio: 'ignore' }); } catch {}
}

export function cleanIndexedDB() {
  const dbPath = process.env.APPDATA + '\\Obsidian\\IndexedDB';
  try {
    const files = execSync('dir "' + dbPath + '" /b 2>nul', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (files) {
      for (const f of files.split('\n').filter(Boolean)) execSync('del /f /q "' + dbPath + '\\' + f + '" 2>nul', { stdio: 'ignore' });
      log('[CLEAN] IndexedDB cleared');
    } else log('[CLEAN] IndexedDB was empty');
  } catch { log('[CLEAN] IndexedDB dir not found'); }
}

export async function launchObsidian() {
  killObsidian();
  for (let i = 0; i < 30; i++) {
    if (await isPortFree(DEBUG_PORT)) break;
    await new Promise(r => setTimeout(r, 1000));
  }
  cleanIndexedDB();
  const obsidian = spawn('C:\\Program Files\\Obsidian\\Obsidian.exe', [
    '--vault-path=' + VAULT_PATH, '--remote-debugging-port=' + DEBUG_PORT
  ], { detached: true, stdio: 'ignore' });
  obsidian.unref();
  log('[OBS] Launched PID: ' + obsidian.pid);
  return obsidian;
}

export async function waitForObsidianPage(timeout = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const pages = await getCdpPages();
      if (Array.isArray(pages)) {
        const p = pages.find(p => p.url && (p.url.includes('obsidian.md/index') || p.url.includes('app://obsidian.md')));
        if (p) return p;
      }
    } catch {}
    if (Math.round((Date.now() - start) / 1000) % 15 === 0) {
      log('[OBS] Waiting for page... ' + Math.round((Date.now() - start) / 1000) + 's');
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('Timeout waiting for Obsidian page');
}

// Build + deploy plugin
export function buildDeployPlugin() {
  log('[BUILD] Building plugin...');
  execSync('npm run build', { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const f of ['main.js', 'styles.css', 'manifest.json']) {
    copyFileSync(resolve(ROOT, 'dist', f), resolve(PLUGIN_DIR, f));
  }
  log('[BUILD] Deployed to ' + PLUGIN_DIR);
}

// Write plugin data.json
export function writeDataJson(data) {
  if (!existsSync(PLUGIN_DIR)) mkdirSync(PLUGIN_DIR, { recursive: true });
  writeFileSync(resolve(PLUGIN_DIR, 'data.json'), JSON.stringify(data, null, 2), 'utf8');
  log('[CONFIG] data.json written');
}

// ============================
// CDP Session
// ============================
export class CDPSession {
  constructor(pageWsUrl) {
    this.pageWsUrl = pageWsUrl;
    this.ws = null;
    this.wsId = 1000;
    this.logs = [];
    this._pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.pageWsUrl);
    await new Promise((res, rej) => {
      this.ws.on('open', res);
      this.ws.on('error', (err) => rej(err));
      setTimeout(() => rej('WS connect timeout'), 10000);
    });
    this.wsId = 1000;
    this.logs = [];

    // Set up message routing: responses by id go to active callbacks, events go to handlers
    this._pending = new Map();
    this._onEvent = null;

    this.ws.on('message', data => {
      try {
        const m = JSON.parse(data);
        if (m.id && this._pending.has(m.id)) {
          const cb = this._pending.get(m.id);
          this._pending.delete(m.id);
          cb(m.result);
        } else if (m.method === 'Runtime.consoleAPICalled') {
          let args = '';
          for (const a of m.params.args) {
            if (args) args += ' ';
            if (a.type === 'string') args += a.value || '';
            else if (a.type === 'object') args += a.description || '';
            else if (a.type === 'number') args += a.value;
            else if (a.type === 'boolean') args += a.value;
            else args += a.description || '';
          }
          this.logs.push({ ts: Date.now(), text: args });
        }
      } catch {}
    });
    this.ws.on('error', () => {});
    this.ws.on('close', () => {
      // Reject all pending
      for (const [id, cb] of this._pending) cb({ error: 'WS closed' });
      this._pending.clear();
    });

    await this.send('Runtime.enable');
    log('[CDP] Connected + console monitoring enabled');
  }

  async send(method, params = {}) {
    const id = this.wsId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject('CDP timeout: ' + method);
      }, 30000);
      this._pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  // Evaluate JS in Obsidian page context
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r?.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown error';
      log('[CDP] evaluate exception: ' + desc);
      return null;
    }
    return r?.result?.value;
  }

  // Read Dexie state via IndexedDB directly
  async checkDexie(searchTitle) {
    const sanitizedTitle = searchTitle.replace(/['\\]/g, '');
    const expr =
      '(async()=>{var r={};try{' +
      'var db=await new Promise(function(res,rej){' +
        'var req=indexedDB.open("test-vaultTickTickSync");' +
        'req.onupgradeneeded=function(){rej("DB needs upgrade")};' +
        'req.onsuccess=function(){res(req.result)};' +
        'req.onerror=function(){rej(req.error&&req.error.message?req.error.message:req.error||"indexedDB open failed")};' +
      '});' +
      'r.dbOk=true;' +
      'try{r.meta=await new Promise(function(res){var tx=db.transaction("meta","readonly");var x=tx.objectStore("meta").get("sync");x.onsuccess=function(){res(x.result)};x.onerror=function(){res(null)}})}catch(m){r.meta=null}' +
      'try{r.taskCount=await new Promise(function(res){var tx=db.transaction("tasks","readonly");var x=tx.objectStore("tasks").count();x.onsuccess=function(){res(x.result)};x.onerror=function(){res(0)}})}catch(tc){r.taskCount=-1}' +
      'try{var all=await new Promise(function(res){var tx=db.transaction("tasks","readonly");var x=tx.objectStore("tasks").getAll();x.onsuccess=function(){res(x.result)};x.onerror=function(){res([])}});' +
      'r.testTasks=all?all.filter(function(t){return t&&t.task&&t.task.title&&t.task.title.indexOf("' + sanitizedTitle + '")>=0}).map(function(t){return{id:t.taskId,localId:t.localId,title:t.task.title,status:t.task.status,projectId:t.task.projectId,parentId:t.task.parentId,file:t.file,deleted:t.task.deleted}}):[];' +
      'r.found=r.testTasks.length}catch(ge){r.testTasks=[];r.found=0}' +
      'db.close();return JSON.stringify(r);' +
      '}catch(e){var msg=e&&e.message?e.message:e;return JSON.stringify({dbOk:false,error:msg})}})()';
    const val = await this.evaluate(expr);
    if (!val) return { dbOk: false, found: 0, error: 'CDP evaluate returned no value' };
    try { return JSON.parse(val); }
    catch (e) { return { dbOk: false, found: 0, error: 'JSON parse error: ' + e.message, raw: val }; }
  }

  // Call a plugin method by name with optional args
  async pluginCall(methodExpr) {
    const expr = '(async()=>{try{' +
      'const p=app.plugins.getPlugin("tickticksync");' +
      'if(!p)return JSON.stringify({error:"plugin not found"});' +
      'const result=await ' + methodExpr + ';' +
      'return JSON.stringify({ok:true,result:result!==undefined?((typeof result==="object")?result:result):"void"});' +
      '}catch(e){return JSON.stringify({error:e.message})}})()';
    const val = await this.evaluate(expr);
    return JSON.parse(val || '{}');
  }

  async triggerSync(fullSync = true) {
    const expr = '(async()=>{try{' +
      'const p=app.plugins.getPlugin("tickticksync");' +
      'if(!p)return JSON.stringify({error:"plugin not found"});' +
      'p.service.synchronization(' + fullSync + ').catch(()=>{});' +
      'return JSON.stringify({ok:true, triggered:true});' +
      '}catch(e){return JSON.stringify({error:e.message})}})()';
    const val = await this.evaluate(expr);
    return JSON.parse(val || '{}');
  }

  async getPluginTask(taskId) {
    const expr = '(async()=>{try{const p=app.plugins.getPlugin("tickticksync");' +
      'const t=await p.taskRepository.loadTaskById("' + taskId.replace(/'/g, '') + '");' +
      'return JSON.stringify(t||null);}catch(e){return JSON.stringify({error:e.message})}})()';
    const val = await this.evaluate(expr);
    return JSON.parse(val || 'null');
  }

  close() {
    if (this.ws) { try { this.ws.close(); } catch {} }
  }

  getRecentLogs(filter) {
    const filtered = filter ? this.logs.filter(l => l.text.toLowerCase().includes(filter.toLowerCase())) : this.logs;
    return filtered.slice(-30).map(l => l.text);
  }
}

// ============================
// Test helpers
// ============================
let testCounter = 0;
const allResults = [];

export function generateTestId(label) {
  testCounter++;
  const ts = new Date().toISOString().replace(/[:-]/g, '').substring(0, 15);
  return { testId: 'E2E-' + ts + '-' + label, label, counter: testCounter };
}

export function recordResult(label, passed, detail = '') {
  allResults.push({ label, passed, detail });
  const icon = passed ? 'PASS' : 'FAIL';
  log('\n  [' + icon + '] ' + label + (detail ? ': ' + detail : ''));
}

export function printSummary() {
  const passed = allResults.filter(r => r.passed).length;
  const total = allResults.length;
  log('\n========================================');
  log('  RESULTS: ' + passed + '/' + total + ' passed');
  log('========================================');
  for (const r of allResults) {
    log('  ' + (r.passed ? 'PASS' : 'FAIL') + ' | ' + r.label + (r.detail ? ' | ' + r.detail : ''));
  }
  log('========================================\n');
  return passed === total;
}
