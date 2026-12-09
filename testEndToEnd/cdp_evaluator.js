// CDP Evaluator - uses 'ws' package explicitly
const http = require('http');
const WebSocket = require('ws');
const DEBUG_PORT = 9222;
const TEST_ID = process.argv[2] || 'UNSET';

async function getPages() {
    return new Promise((resolve, reject) => {
        http.get('http://127.0.0.1:' + DEBUG_PORT + '/json', (res) => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

async function waitForObsidian() {
    const start = Date.now();
    while (Date.now() - start < 120000) {
        try {
            const pages = await getPages();
            const p = pages.find(p => p.url && p.url.includes('obsidian.md/index'));
            if (p) return p;
        } catch (e) { /* port not open yet */ }
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Timeout waiting for Obsidian');
}

function connectCDP(wsUrl) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timeout = setTimeout(() => { ws.close(); reject('Connection timeout'); }, 15000);
        ws.on('open', () => {
            clearTimeout(timeout);
            resolve(ws);
        });
        ws.on('error', (err) => {
            clearTimeout(timeout);
            reject(err.message || 'WS connection failed');
        });
    });
}

let msgCounter = 1;

function cdpCall(ws, method, params = {}) {
    const id = msgCounter++;
    return new Promise((resolve, reject) => {
        const handler = (data) => {
            try {
                const msg = JSON.parse(data);
                if (msg.id === id) {
                    ws.removeListener('message', handler);
                    if (msg.error) reject(JSON.stringify(msg.error));
                    else resolve(msg.result);
                }
            } catch (e) { /* ignore */ }
        };
        ws.on('message', handler);
        ws.send(JSON.stringify({ id, method, params }));
        setTimeout(() => {
            ws.removeListener('message', handler);
            reject('CDP timeout: ' + method);
        }, 30000);
    });
}

async function evaluateJS(ws, expr) {
    const result = await cdpCall(ws, 'Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true
    });
    if (result.exceptionDetails) {
        var desc = result.exceptionDetails.exception ? result.exceptionDetails.exception.description : result.exceptionDetails.text;
        console.log('  CDP exception: ' + (desc || 'unknown'));
        return null;
    }
    return result.result ? result.result.value : null;
}

async function main() {
    console.log('WAITING for Obsidian...');
    const page = await waitForObsidian();
    console.log('CONNECTING to CDP...');
    const ws = await connectCDP(page.webSocketDebuggerUrl);
    console.log('CONNECTED: ' + page.title);

    await cdpCall(ws, 'Runtime.enable');
    await cdpCall(ws, 'Console.enable');

    // Live console capture
    const liveLogs = [];
    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data);
            if (msg.method === 'Runtime.consoleAPICalled') {
                const args = msg.params.args.map(a => a.value || a.description || '').join(' ');
                liveLogs.push({ ts: Date.now(), type: msg.params.type, text: args });
            }
        } catch (e) { /* ignore */ }
    });

    console.log('WAITING 90s for plugin init + sync...');
    await new Promise(r => setTimeout(r, 90000));

    // Check Dexie
    console.log('CHECKING Dexie...');
    try {
        var checkExpr = [
            '(async function(){var r={};try{',
            'var db=await new Promise(function(res,rej){',
            'var req=indexedDB.open("test-vaultTickTickSync");',
            'req.onupgradeneeded=function(){rej("DB needs upgrade")};',
            'req.onsuccess=function(){res(req.result)};',
            'req.onerror=function(){rej(req.error&&req.error.message?req.error.message:req.error||"indexedDB open failed")};',
            '});',
            'r.dbOk=true;',
            'try{r.meta=await new Promise(function(res){var tx=db.transaction("meta","readonly");var x=tx.objectStore("meta").get("sync");x.onsuccess=function(){res(x.result)};x.onerror=function(){res(null)}})}catch(m){r.meta=null}',
            'try{r.taskCount=await new Promise(function(res){var tx=db.transaction("tasks","readonly");var x=tx.objectStore("tasks").count();x.onsuccess=function(){res(x.result)};x.onerror=function(){res(0)}})}catch(tc){r.taskCount=0}',
            'try{r.projectCount=await new Promise(function(res){var tx=db.transaction("projects","readonly");var x=tx.objectStore("projects").count();x.onsuccess=function(){res(x.result)};x.onerror=function(){res(0)}})}catch(pc){r.projectCount=0}',
            'try{var all=await new Promise(function(res){var tx=db.transaction("tasks","readonly");var x=tx.objectStore("tasks").getAll();x.onsuccess=function(){res(x.result)};x.onerror=function(){res([])}});',
            'r.testTasks=all?all.filter(function(t){return t&&t.task&&t.task.title&&t.task.title.indexOf("' + TEST_ID + '")>=0}).map(function(t){return{id:t.taskId,title:t.task.title}}):[];',
            'r.found=r.testTasks.length}catch(ge){r.testTasks=[];r.found=0}',
            'db.close();return JSON.stringify(r);',
            '}catch(e){var msg=e&&e.message?e.message:e;return JSON.stringify({dbOk:false,error:msg})}})()'
        ].join('');
        var raw = await evaluateJS(ws, checkExpr);
        var data = JSON.parse(raw || '{}');
        if (data.error) console.log('  ERROR: ' + data.error);
        console.log('  dbOk: ' + data.dbOk);
        if (data.meta) { console.log('  lastFullSync: ' + data.meta.lastFullSync); console.log('  lastDeltaSync: ' + data.meta.lastDeltaSync); }
        console.log('  taskCount: ' + data.taskCount);
        console.log('  projectCount: ' + data.projectCount);
        console.log('  foundTestTasks: ' + data.found);
        if (data.found > 0) console.log('  testTasks: ' + JSON.stringify(data.testTasks));

        if (data.found > 0) {
            console.log('TEST_RESULT=PASS');
        } else if (data.dbOk === false) {
            console.log('TEST_RESULT=FAIL (no dexie DB)');
        } else {
            console.log('TEST_RESULT=FAIL');
        }
    } catch (e) {
        console.log('EVAL ERROR: ' + (e.message || e));
        console.log('TEST_RESULT=FAIL');
    }

    // Show last sync-related logs
    console.log('\n=== RECENT SYNC LOGS ===');
    const syncLogs = liveLogs.filter(function(l) { return l.text.indexOf('synchronization') >= 0 || l.text.indexOf('[TickTickSync]') >= 0 || l.text.indexOf('pulled') >= 0; });
    syncLogs.slice(-15).forEach(function(l) { console.log('  [' + l.type + '] ' + l.text); });

    // Wait for vault sync
    console.log('\nWAITING 45s more...');
    await new Promise(r => setTimeout(r, 45000));

    const moreLogs = liveLogs.filter(function(l) { return l.text.indexOf('scheduled synchronization task completed') >= 0 || l.text.indexOf('[TickTickSync] sync:end') >= 0; });
    console.log('Completed syncs: ' + moreLogs.length);

    ws.close();
    console.log('DONE');
    process.exit(0);
}

main().catch(function(err) {
    console.log('FATAL: ' + (err.message || String(err)));
    console.log('TEST_RESULT=FAIL');
    process.exit(1);
});
