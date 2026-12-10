// Node.js CDP capture script
// Connects to Obsidian's DevTools via CDP and captures console output

const http = require('http');
const DEBUG_PORT = 9222;

async function getPageTargets() {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${DEBUG_PORT}/json`, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

async function captureConsole(durationMs = 15000) {
    const pages = await getPageTargets();
    const obsidianPage = pages.find(p =>
        p.url && p.url.includes('obsidian.md/index')
    );
    if (!obsidianPage) {
        console.log('ERROR: No Obsidian page found');
        return [];
    }
    console.log(`Connecting to: ${obsidianPage.title}`);
    const ws = new WebSocket(obsidianPage.webSocketDebuggerUrl);
    const messages = [];
    let msgId = 1;
    await new Promise((resolve, reject) => {
        ws.onopen = () => {
            console.log('CDP connected');
            ws.send(JSON.stringify({ id: msgId++, method: 'Runtime.enable' }));
            ws.send(JSON.stringify({ id: msgId++, method: 'Console.enable' }));
            ws.send(JSON.stringify({ id: msgId++, method: 'Log.enable' }));
            console.log(`Capturing for ${durationMs}ms...`);
            resolve();
        };
        ws.onerror = reject;
    });
    ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Runtime.consoleAPICalled') {
            const args = msg.params.args.map(a => a.value || a.description || JSON.stringify(a)).join(' ');
            messages.push(`[console.${msg.params.type}] ${args}`);
        } else if (msg.method === 'Log.entryAdded') {
            const e = msg.params.entry;
            messages.push(`[log.${e.level}] ${e.text}${e.stackTrace ? ' | ' + e.stackTrace.callFrames.map(f => f.functionName || '<anonymous>').join(' -> ') : ''}`);
        } else if (msg.method === 'Console.messageAdded') {
            const e = msg.params.message;
            messages.push(`[console.${e.level}] ${e.text}`);
        }
    };
    return new Promise((resolve) => {
        setTimeout(() => {
            ws.close();
            resolve(messages);
        }, durationMs);
    });
}

captureConsole(30000).then((msgs) => {
    console.log(`\n=== CAPTURED ${msgs.length} MESSAGES ===`);
    for (const m of msgs) {
        console.log(m);
    }
    process.exit(0);
}).catch(err => {
    console.error('Error:', err);
    process.exit(1);
});
