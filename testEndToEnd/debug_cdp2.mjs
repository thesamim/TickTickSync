import http from 'http';
import WebSocket from 'ws';

const pages = await new Promise((res) => { http.get('http://127.0.0.1:9222/json', r => { let d=''; r.on('data',c=>d+=c); r.on('end',() => res(JSON.parse(d))); }); });
const p = pages.find(p => p.url && p.url.includes('obsidian.md/index'));
console.log('Page:', p?.title?.substring(0,50));

const ws = new WebSocket(p.webSocketDebuggerUrl);
await new Promise((res) => { ws.on('open', res); });
let id=0;
const pending = new Map();
ws.on('message', d => {
  try {
    const m = JSON.parse(d);
    if (m.id && pending.has(m.id)) {
      const cb = pending.get(m.id);
      pending.delete(m.id);
      cb(m.result);
    }
  } catch {}
});
function send(method, params) {
  return new Promise((res, rej) => {
    const nid = ++id;
    const timer = setTimeout(() => { pending.delete(nid); rej('TIMEOUT: ' + method); }, 20000);
    pending.set(nid, r => { clearTimeout(timer); res(r); });
    ws.send(JSON.stringify({ id: nid, method, params }));
  });
}

await send('Runtime.enable');
console.log('Runtime.enable OK');

const expr = '(async()=>{try{const p=app.plugins.getPlugin("tickticksync");if(!p)return JSON.stringify({error:"plugin not found"});const result=await p.taskRepository.loadAllTasks();return JSON.stringify({ok:true,result:result!==undefined?((typeof result==="object")?result:result):"void"});}catch(e){return JSON.stringify({error:e.message})}})()';
console.log('Expression length:', expr.length);
const r0 = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
console.log('Result:', JSON.stringify(r0?.result?.value)?.substring(0,300));

ws.close();
