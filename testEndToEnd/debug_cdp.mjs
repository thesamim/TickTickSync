import http from 'http';
import WebSocket from 'ws';

const pages = await new Promise((res) => { http.get('http://127.0.0.1:9222/json', r => { let d=''; r.on('data',c=>d+=c); r.on('end',() => res(JSON.parse(d))); }); });
const p = pages.find(p => p.url && p.url.includes('obsidian.md/index'));
console.log('Page:', p?.title?.substring(0,50));

const ws = new WebSocket(p.webSocketDebuggerUrl);
await new Promise((res) => { ws.on('open', res); });
let id=0;
function cdp(method,params) {
  return new Promise((res,rej) => {
    const nid = ++id;
    const h = d => { try { const m = JSON.parse(d); if(m.id===nid) { ws.removeListener('message',h); res(m); } } catch {} };
    ws.on('message', h);
    ws.send(JSON.stringify({id:nid,method,params}));
    setTimeout(() => { ws.removeListener('message', h); rej('CDP timeout: ' + method); }, 15000);
  });
}
await cdp('Runtime.enable');

// Test async IIFE with awaitPromise
const r1 = await cdp('Runtime.evaluate', { expression: '(async() => { return 42; })()', returnByValue: true, awaitPromise: true });
console.log('Test1 (simple async):', JSON.stringify(r1?.result?.result?.value));

// Test pluginCall
const expr2 = '(async()=>{try{const p=app.plugins.getPlugin("tickticksync");if(!p)return JSON.stringify({error:"not found"});const result=await p.taskRepository.loadAllTasks();return JSON.stringify({ok:true,result:result!==undefined?((typeof result==="object")?result:result):"void"});}catch(e){return JSON.stringify({error:e.message})}})()';
const r2 = await cdp('Runtime.evaluate', { expression: expr2, returnByValue: true, awaitPromise: true });
console.log('Test2 (plugin call):', JSON.stringify(r2?.result?.result?.value)?.substring(0, 500));

ws.close();
