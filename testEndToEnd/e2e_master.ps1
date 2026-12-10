# TickTickSync E2E Master Test
# Cleans state, creates test task, starts Obsidian, captures CDP, analyzes results

param (
    [string]$EnvFile = "$PSScriptRoot\.env",
    [string]$VaultPath = "E:\otherDev\test-vault",
    [int]$WaitTime = 120
)

$ErrorActionPreference = "Stop"
$testPass = $true
$pluginDir = "$VaultPath\.obsidian\plugins\tickticksync"

Write-Host "=== TickTickSync E2E Test ===" -ForegroundColor Cyan
Write-Host ""

# 1. Kill any existing Obsidian
Write-Host "[1/7] Killing Obsidian..."
Get-Process -Name Obsidian -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 3

# 2. Reset IndexedDB
Write-Host "[2/7] Resetting IndexedDB..."
$idbPaths = @(
    "$env:LOCALAPPDATA\obsidian.md\Local Storage\leveldb",
    "$env:APPDATA\Obsidian\IndexedDB"
)
foreach ($p in $idbPaths) {
    if (Test-Path $p) { Remove-Item "$p\*" -Recurse -Force -ErrorAction SilentlyContinue }
}

# 3. Login to TickTick and create test task
Write-Host "[3/7] Login + create test task..."
$content = Get-Content $EnvFile
$user = ($content[0] -split '=', 2)[1].Trim("'").Trim('"')
$pass = ($content[1] -split '=', 2)[1].Trim("'").Trim('"')
$xdevid = "66$(-join ((1..22) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) }))"
$xdev = '{"platform":"web","os":"Windows 10","device":"Firefox 117.0","name":"","version":6070,"id":"'+$xdevid+'","channel":"website","campaign":"","websocket":""}'
$hdr = "$env:TEMP\_e2e_lh.txt"
$bdy = "$env:TEMP\_e2e_lb.json"
@"
Content-Type: application/json
x-device: $xdev
X-Requested-With: XMLHttpRequest
"@ | Set-Content -NoNewline -Encoding Ascii $hdr
@"
{"username":"$user","password":"$pass"}
"@ | Set-Content -NoNewline -Encoding Ascii $bdy
$login = curl.exe -s -X POST "https://ticktick.com/api/v2/user/signon?wc=true&remember=true" -H "@$hdr" -d "@$bdy" 2>&1 | ConvertFrom-Json
$token = $login.token
$inboxId = $login.inboxId
Write-Host "  Logged in, token: $($token.Substring(0,10))..."

# Create test task BEFORE starting Obsidian
$testId = "E2E-$(Get-Date -Format 'yyyyMMddHHmmss')"
$taskBody = @"
{"projectId":"$inboxId","title":"$testId","content":"E2E auto test - delete if seen"}
"@
@"
Content-Type: application/json
x-device: $xdev
Cookie: t=$token
t: $token
"@ | Set-Content -NoNewline -Encoding Ascii "$env:TEMP\_e2e_create_hdr.txt"
$task = curl.exe -s -X POST "https://api.ticktick.com/api/v2/task" -H "@$env:TEMP\_e2e_create_hdr.txt" -d $taskBody 2>&1 | ConvertFrom-Json
# Verify in TickTick
$verify = curl.exe -s "https://api.ticktick.com/api/v2/task/$inboxId/$($task.id)" -H "@$env:TEMP\_e2e_create_hdr.txt" 2>&1 | ConvertFrom-Json
if ($verify.title -ne $testId) { Write-Host "  WARN: Task verification failed" -ForegroundColor Yellow }
Write-Host "  Created test task: $testId (id=$($task.id))"

# 4. Write clean data.json
Write-Host "[4/7] Writing data.json..."
@"
{"baseURL":"ticktick.com","automaticSynchronizationInterval":15,"enableFullVaultSync":false,"tagAndOr":1,"debugMode":true,"logLevel":"debug","SyncProject":"","SyncTag":"","defaultProjectId":"$inboxId","defaultProjectName":"Inbox","TickTickTasksFilePath":"/","keepProjectFolders":false,"syncNotes":true,"noteDelimiter":"---","fileLinksInTickTick":"taskLink","taskLinksInObsidian":"taskLink","bkupFolder":"/","devices":[{"deviceId":"e2etest-device","deviceLabel":"E2E-Test"}],"inboxID":"$inboxId","inboxName":"Inbox","checkPoint":0,"skipBackup":true,"vaultName":"test-vault","deviceId":"e2etest-device","deviceLabel":"E2E-Test","token":"$token","version":"1.1.17"}
"@ | Set-Content -Encoding Ascii "$pluginDir\data.json"

# 5. Build and deploy plugin
Write-Host "[5/7] Building plugin..."
Push-Location "E:\otherDev\TickTickSync"
& npm run build 2>&1 | Out-Null
Copy-Item "dist\main.js" "$pluginDir\main.js" -Force
Copy-Item "dist\styles.css" "$pluginDir\styles.css" -Force
Copy-Item "dist\manifest.json" "$pluginDir\manifest.json" -Force
Pop-Location
Write-Host "  Deployed fresh build"

# 6. Start Obsidian with CDP
Write-Host "[6/7] Starting Obsidian..."
$logFile = "$env:TEMP\_e2e_capture.log"
$cdpJs = "$PSScriptRoot\cdp_evaluator.js"

# Write the CDP evaluator script
@"
const http = require('http');
const DEBUG_PORT = 9222;
const fs = require('fs');
const TEST_ID = '$testId';

async function waitForObsidian(maxWaitMs = 60000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        try {
            const pages = JSON.parse(await new Promise((resolve, reject) => {
                http.get('http://127.0.0.1:9222/json', res => {
                    let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
                }).on('error', reject);
            }));
            const p = pages.find(p => p.url && p.url.includes('obsidian.md/index'));
            if (p) return p;
        } catch (e) {}
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Obsidian did not start');
}

async function cdpEvaluate(wsUrl, expression) {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    return new Promise((resolve, reject) => {
        ws.onopen = () => ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
        ws.onmessage = (event) => {
            const msg = JSON.parse(event.data);
            if (msg.id === id) {
                ws.close();
                if (msg.error) reject(msg.error);
                else resolve(msg.result);
            }
        };
        ws.onerror = reject;
    });
}

async function run() {
    const page = await waitForObsidian(120000);
    const wsUrl = page.webSocketDebuggerUrl;
    console.log('Connected: ' + page.title);

    // Wait for plugin init
    console.log('Waiting 60s for plugin init...');
    await new Promise(r => setTimeout(r, 60000));

    // Evaluate Dexie state
    console.log('Checking Dexie state...');
    try {
        const result = await cdpEvaluate(wsUrl, \`
            (async () => {
                try {
                    const db = await new Promise((resolve, reject) => {
                        const req = indexedDB.open('test-vaultTickTickSync');
                        req.onsuccess = () => resolve(req.result);
                        req.onerror = () => reject(req.error);
                    });
                    const tx = db.transaction('meta', 'readonly');
                    const store = tx.objectStore('meta');
                    const meta = await new Promise((resolve, reject) => {
                        const req = store.get('sync');
                        req.onsuccess = () => resolve(req.result);
                        req.onerror = () => reject(req.error);
                    });
                    const tx2 = db.transaction('tasks', 'readonly');
                    const store2 = tx2.objectStore('tasks');
                    const count = await new Promise((resolve, reject) => {
                        const req = store2.count();
                        req.onsuccess = () => resolve(req.result);
                        req.onerror = () => reject(req.error);
                    });
                    const tx3 = db.transaction('tasks', 'readonly');
                    const store3 = tx3.objectStore('tasks');
                    const tasks = await new Promise((resolve, reject) => {
                        const req = store3.getAll();
                        req.onsuccess = () => resolve(req.result);
                        req.onerror = () => reject(req.error);
                    });
                    const foundTasks = tasks.filter(t => t.task && t.task.title && t.task.title.includes('$testId'));
                    const foundProjects = !!meta ? 'meta found' : 'meta missing';
                    const projects = 0;
                    try {
                        const tx4 = db.transaction('projects', 'readonly');
                        const store4 = tx4.objectStore('projects');
                        const projCount = await new Promise((resolve, reject) => {
                            const req = store4.count();
                            req.onsuccess = () => resolve(req.result);
                            req.onerror = () => reject(req.error);
                        });
                        projects = projCount;
                    } catch(e) {}
                    return JSON.stringify({
                        metaCheckpoint: meta ? (meta.lastFullSync || 0) : 0,
                        taskCount: count,
                        foundTestTasks: foundTasks.length,
                        projectsCount: projects,
                        dbExists: true
                    });
                } catch (e) {
                    return JSON.stringify({ error: e.message, dbExists: false });
                }
            })()
        \`);
        if (result && result.result && result.result.value) {
            const data = JSON.parse(result.result.value);
            if (data.error) {
                console.log('ERROR: ' + data.error);
            } else {
                console.log('Dexie state:');
                console.log('  metaCheckpoint=' + data.metaCheckpoint);
                console.log('  taskCount=' + data.taskCount);
                console.log('  foundTestTasks=' + data.foundTestTasks);
                console.log('  projectsCount=' + data.projectsCount);
                console.log('  dbExists=' + data.dbExists);
                if (data.foundTestTasks > 0) {
                    console.log('RESULT: PASS (task found in Dexie)');
                } else {
                    console.log('RESULT: FAIL (test task not found in Dexie)');
                }
            }
        }
    } catch (e) {
        console.log('CDP evaluate error: ' + e.message);
    }

    // Also capture console logs
    console.log('Capturing console for 30s...');
    const ws2 = new WebSocket(wsUrl);
    let msgId = 100;
    const logs = [];
    await new Promise((resolve, reject) => {
        ws2.onopen = () => {
            ws2.send(JSON.stringify({ id: msgId++, method: 'Runtime.enable' }));
            ws2.send(JSON.stringify({ id: msgId++, method: 'Console.enable' }));
            resolve();
        };
        ws2.onerror = reject;
    });
    ws2.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Runtime.consoleAPICalled') {
            const args = msg.params.args.map(a => a.value || a.description || '').join(' ');
            console.log('[console.' + msg.params.type + '] ' + args);
        }
    };
    await new Promise(r => setTimeout(r, 30000));
    ws2.close();
    console.log('Done.');
}

run().catch(console.error);
"@ | Set-Content -Encoding Ascii $cdpJs

# Start CDP node script in background, then start Obsidian
$cdpJob = Start-Process -NoNewWindow -FilePath "node" -ArgumentList $cdpJs -PassThru
Start-Sleep 5
Start-Process "C:\Program Files\Obsidian\Obsidian.exe" -ArgumentList "--vault-path=`"$VaultPath`" --remote-debugging-port=9222"

# Wait for the CDP job
Write-Host "  Waiting $WaitTime s for test..."
Start-Sleep $WaitTime
if (!$cdpJob.HasExited) { Stop-Process -Id $cdpJob.Id -Force }

# 7. Final checks
Write-Host "[7/7] Final checks..."
Start-Sleep 2

# Check data.json
$cfg = Get-Content "$pluginDir\data.json" -Raw | ConvertFrom-Json
$cfgCheck = if ($cfg.checkPoint -gt 0) { "YES (checkPoint=$($cfg.checkPoint))" } else { "NO (checkPoint=$($cfg.checkPoint))" }
Write-Host "  checkpoint updated: $cfgCheck"

# Check vault files
$foundFile = Get-ChildItem $VaultPath -Filter "*TEST*" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if ($foundFile) {
    Write-Host "  vault file created: $($foundFile.Name)"
    $testPass = $false  # weird - found a file but with wrong naming
} else {
    Write-Host "  vault file for test task: NOT FOUND"
}

# Clean up
Remove-Item $hdr, $bdy, "$env:TEMP\_e2e_create_hdr.txt", $cdpJs -ErrorAction SilentlyContinue

# Summary
Write-Host ""
Write-Host "=== SUMMARY ===" -ForegroundColor Cyan
Write-Host "Test ID: $testId"
Write-Host "See $logFile for CDP output"

if ($testPass) { Write-Host "RESULT: PASS" -ForegroundColor Green }
else { Write-Host "RESULT: FAIL" -ForegroundColor Red }

# Save test task info for cleanup
@"
{"testId":"$testId","taskId":"$($task.id)","projectId":"$inboxId"}
"@ | Set-Content -Encoding Ascii "$env:TEMP\_e2e_last_test.json"
