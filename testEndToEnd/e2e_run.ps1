# TickTickSync E2E Test Runner
# - Created test task BEFORE starting Obsidian
# - Checks Dexie indexedDB via CDP to verify the task was pulled by initial sync
# - Does NOT rely on vault file creation (which can block)

param (
    [int]$WaitSeconds = 150
)

$ErrorActionPreference = 'SilentlyContinue'
$pluginDir = "E:\otherDev\test-vault\.obsidian\plugins\tickticksync"
$vaultPath = "E:\otherDev\test-vault"
$taskIdFile = "$env:TEMP\_e2e_last_test.json"

# 1. Kill existing Obsidian
Write-Host "[*] Killing Obsidian..."
Get-Process -Name Obsidian -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 3

# 2. Clean IndexedDB
Write-Host "[*] Cleaning IndexedDB..."
@(
    "$env:LOCALAPPDATA\obsidian.md\Local Storage\leveldb"
) | ForEach-Object {
    if (Test-Path $_) { Remove-Item "$_\*" -Recurse -Force }
}

# 3. Login + create test task BEFORE starting Obsidian
Write-Host "[*] Login + create test task..."
$envContent = Get-Content "$PSScriptRoot\.env"
$user = ($envContent[0] -split '=', 2)[1].Trim("'").Trim('"')
$pass = ($envContent[1] -split '=', 2)[1].Trim("'").Trim('"')
$xdevid = "66$(-join ((1..22) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) }))"
$xdev = '{"platform":"web","os":"Windows 10","device":"Firefox 117.0","name":"","version":6070,"id":"'+$xdevid+'","channel":"website","campaign":"","websocket":""}'
$hdr = "$env:TEMP\_lh.txt"; $bdy = "$env:TEMP\_lb.json"
@("Content-Type: application/json","x-device: $xdev","X-Requested-With: XMLHttpRequest") -join "`r`n" | Set-Content -NoNewline -Encoding Ascii $hdr
@('{"username":"' + $user + '","password":"' + $pass + '"}') | Set-Content -NoNewline -Encoding Ascii $bdy
$login = curl.exe -s -X POST "https://ticktick.com/api/v2/user/signon?wc=true&remember=true" -H "@$hdr" -d "@$bdy" 2>&1 | ConvertFrom-Json
$token = $login.token; $inboxId = $login.inboxId
$testId = "E2E-$(Get-Date -Format 'yyyyMMddHHmmss')"
$taskBody = '{"projectId":"' + $inboxId + '","title":"' + $testId + '","content":"E2E test"}'
$createHdr = "$env:TEMP\_create_hdr.txt"
@("Content-Type: application/json","x-device: $xdev","Cookie: t=$token","t: $token") -join "`r`n" | Set-Content -NoNewline -Encoding Ascii $createHdr
$task = curl.exe -s -X POST "https://api.ticktick.com/api/v2/task" -H "@$createHdr" -d $taskBody 2>&1 | ConvertFrom-Json
Write-Host "   Task: $testId (API id=$($task.id))"

# 4. Write data.json
Write-Host "[*] Writing data.json..."
@'
{"baseURL":"ticktick.com","automaticSynchronizationInterval":120,"enableFullVaultSync":false,"tagAndOr":1,"debugMode":true,"logLevel":"debug","SyncProject":"","SyncTag":"","defaultProjectId":"__INBOX__","defaultProjectName":"Inbox","TickTickTasksFilePath":"/","keepProjectFolders":false,"syncNotes":true,"noteDelimiter":"---","fileLinksInTickTick":"taskLink","taskLinksInObsidian":"taskLink","bkupFolder":"/","devices":[{"deviceId":"e2etest-device","deviceLabel":"E2E-Test"}],"inboxID":"__INBOX__","inboxName":"Inbox","checkPoint":0,"skipBackup":true,"vaultName":"test-vault","deviceId":"e2etest-device","deviceLabel":"E2E-Test","token":"__TOKEN__","version":"1.1.17"}
'@ -replace '__TOKEN__', $token -replace '__INBOX__', $inboxId | Set-Content -Encoding Ascii "$pluginDir\data.json"

# 5. Build + deploy
Write-Host "[*] Building plugin..."
Push-Location "E:\otherDev\TickTickSync"
& npm run build 2>&1 | Out-Null
Copy-Item "dist\main.js" "$pluginDir\main.js" -Force
Copy-Item "dist\styles.css" "$pluginDir\styles.css" -Force
Copy-Item "dist\manifest.json" "$pluginDir\manifest.json" -Force
Pop-Location

# 6. Start CDP in bg + Obsidian
Write-Host "[*] Starting CDP + Obsidian..."
$cdpOut = "$env:TEMP\_e2e_cdp_out.txt"
$cdpJob = Start-Process -NoNewWindow -FilePath "node" -ArgumentList "$PSScriptRoot\cdp_evaluator.js $testId" -RedirectStandardOutput $cdpOut -PassThru
Start-Sleep 5
Start-Process "C:\Program Files\Obsidian\Obsidian.exe" -ArgumentList "--vault-path=`"$vaultPath`" --remote-debugging-port=9222"

# 7. Wait
Write-Host "[*] Waiting $WaitSeconds seconds..."
for ($i = 1; $i -le $WaitSeconds; $i += 15) {
    Start-Sleep 15
    Write-Host "   ... $(Get-Date -Format 'HH:mm:ss')"
    if ($cdpJob.HasExited) { Write-Host "   CDP job finished early"; break }
}

# 8. Collect results
Write-Host "[*] Collecting results..."
if (!$cdpJob.HasExited) { Stop-Process -Id $cdpJob.Id -Force; Start-Sleep 2 }
$cdpOutput = Get-Content $cdpOut -Raw
Write-Host "`n=== CDP OUTPUT ==="
Write-Host $cdpOutput

# Determine pass/fail
if ($cdpOutput -match 'TEST_RESULT=PASS') {
    Write-Host "`n>>> E2E TEST: PASS <<<" -ForegroundColor Green
} elseif ($cdpOutput -match 'TEST_RESULT=FAIL') {
    Write-Host "`n>>> E2E TEST: FAIL <<<" -ForegroundColor Red
} else {
    Write-Host "`n>>> E2E TEST: INCONCLUSIVE <<<" -ForegroundColor Yellow
}

# Save test task info for cleanup
@"
{"testId":"$testId","taskId":"$($task.id)","projectId":"$inboxId"}
"@ | Set-Content -Encoding Ascii $taskIdFile

# Clean temp files
Remove-Item $hdr,$bdy,$createHdr -ErrorAction SilentlyContinue

Write-Host "`nTest ID: $testId"
Write-Host "Details in: $cdpOut"
