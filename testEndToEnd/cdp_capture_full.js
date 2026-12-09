// CDP capture - captures ALL console output from the plugin
const http = require('http');
const DEBUG_PORT = 9222;
const fs = require('fs');

async function getPageTargets() {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${DEBUG_PORT}/json`, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
            });
        }).on('error', (e) => { /* port not open yet, retry */ resolve([]); });
    });
}

async function waitForObsidian(maxWaitMs = 60000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        const pages = await getPageTargets();
        const obsidianPage = pages.find(p =>
            p.url && p.url.includes('obsidian.md/index')
        );
        if (obsidianPage) return obsidianPage;
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Obsidian did not start within ' + maxWaitMs + 'ms');
}

async function captureConsole(durationMs = 120000, logFile) {
    const obsidianPage = await waitForObsidian(60000);
    console.log(`Connected to: ${obsidianPage.title}`);

    const ws = new WebSocket(obsidianPage.webSocketDebuggerUrl);
    const messages = [];
    let msgId = 1;

    await new Promise((resolve, reject) => {
        ws.onopen = () => {
            ws.send(JSON.stringify({ id: msgId++, method: 'Runtime.enable' }));
            ws.send(JSON.stringify({ id: msgId++, method: 'Console.enable' }));
            ws.send(JSON.stringify({ id: msgId++, method: 'Log.enable' }));
            console.log('CDP connected, capturing...');
            resolve();
        };
        ws.onerror = reject;
        setTimeout(() => reject(new Error('WebSocket timeout')), 10000);
    });

    ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        let line = null;
        if (msg.method === 'Runtime.consoleAPICalled') {
            const args = msg.params.args.map(a => a.value || a.description || JSON.stringify(a)).join(' ');
            line = `[console.${msg.params.type}] ${args}`;
        } else if (msg.method === 'Log.entryAdded') {
            const e = msg.params.entry;
            line = `[log.${e.level}] ${e.text}`;
        } else if (msg.method === 'Console.messageAdded') {
            const e = msg.params.message;
            line = `[console.${e.level}] ${e.text}`;
        }
        if (line && (line.includes('TickTick') || line.includes('ttsync') || line.includes('error') || line.includes('Error') || line.includes('fail'))) {
            messages.push(line);
            console.log(line);
            if (logFile) fs.appendFileSync(logFile, line + '\n');
        }
    };

    return new Promise((resolve) => {
        setTimeout(() => {
            ws.close();
            resolve(messages);
        }, durationMs);
    });
}

const duration = parseInt(process.argv[2] || '120000');
const logFile = process.argv[3] || null;

captureConsole(duration, logFile).then((msgs) => {
    console.log(`\n=== CAPTURED ${msgs.length} TICKTICK MESSAGES ===`);
    process.exit(0);
}).catch(err => {
    console.error('Error:', err);
    process.exit(1);
});
