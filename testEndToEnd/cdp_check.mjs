import http from 'http';
import WebSocket from 'ws';

async function getPages() {
  return new Promise((res, rej) => {
    http.get('http://127.0.0.1:9222/json', r => {
      let d = '';
      r.on('data', c => (d += c));
      r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

function cdpCall(ws, id, method, params) {
  return new Promise((res, rej) => {
    const handler = data => {
      try {
        const m = JSON.parse(data);
        if (m.id === id) { ws.removeListener('message', handler); if (m.error) rej(JSON.stringify(m.error)); else res(m.result); }
      } catch {}
    };
    ws.on('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { ws.removeListener('message', handler); rej('timeout'); }, 10000);
  });
}

async function main() {
  const pages = await getPages();
  const p = pages.find(p => p.url && p.url.includes('obsidian.md/index'));
  if (!p) { console.log('ERROR: No Obsidian page found'); process.exit(1); }
  console.log('Page: ' + p.title);
  const ws = new WebSocket(p.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); setTimeout(() => rej('timeout'), 10000); });
  console.log('CDP connected');
  await cdpCall(ws, 1, 'Runtime.enable', {});
  
  const expr = '(async() => { try { const db = await new Promise((res,rej) => { const x = indexedDB.open("test-vaultTickTickSync"); x.onsuccess = () => res(x.result); x.onerror = () => rej(x.error); }); const tTx = db.transaction("tasks","readonly"); const cnt = await new Promise(res => { const x = tTx.objectStore("tasks").count(); x.onsuccess = () => res(x.result); }); const all = await new Promise(res => { const x = tTx.objectStore("tasks").getAll(); x.onsuccess = () => res(x.result); }); const meta = await new Promise(res => { const mTx = db.transaction("meta","readonly"); const x = mTx.objectStore("meta").get("sync"); x.onsuccess = () => res(x.result); x.onerror = () => res(null); }); const testTasks = all.filter(t => t.task && t.task.title && t.task.title.startsWith("E2E-")).map(t => ({id: t.taskId, title: t.task.title})); db.close(); return JSON.stringify({cnt, testTasks: testTasks, meta: meta ? {lastFullSync: meta.lastFullSync, lastDeltaSync: meta.lastDeltaSync, lastPush: meta.lastPush} : null}); } catch(e) { return JSON.stringify({error: e.message}); } })()';
  
  const r = await cdpCall(ws, 2, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  const val = r.result ? r.result.value : null;
  console.log('Dexie state:');
  console.log(val);
  ws.close();
}

main().catch(e => console.error('Error:', e.message || e));
