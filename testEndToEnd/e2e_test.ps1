<#
.SYNOPSIS
  End-to-end integration test for TickTickSync plugin
  Tests real TickTick API vs real Obsidian vault synchronization

.PARAMETER VaultPath
  Path to the test Obsidian vault (default: ../test-vault)
.PARAMETER WaitSeconds
  Max seconds to wait for each sync cycle (default: 60)
.PARAMETER SkipCleanup
  If set, leaves test tasks in place (for debugging)
.PARAMETER SkipVaultTests
  If set, runs only TickTick API tests (no vault modification)
#>

param(
    [string]$VaultPath = (Join-Path $PSScriptRoot "..\..\test-vault"),
    [int]$WaitSeconds = 60,
    [switch]$SkipCleanup,
    [switch]$SkipVaultTests
)

$ErrorActionPreference = "Stop"
$PREFIX = "[E2E]"
$TIMESTAMP = (Get-Date -Format "yyyyMMdd-HHmmss")
$PASSED = 0
$FAILED = 0
$CREATED_TASK_IDS = @()
$TMPDIR = "$env:TEMP\tick_e2e_$(Get-Random)"
$null = New-Item -ItemType Directory -Path $TMPDIR -Force

function Cleanup-Tmp { Remove-Item $TMPDIR -Recurse -Force -ErrorAction SilentlyContinue }

function Write-Pass { Write-Host "[PASS]" -ForegroundColor Green; $script:PASSED++ }
function Write-Fail { Write-Host "[FAIL]" -ForegroundColor Red; $script:FAILED++ }
function Write-Step { Write-Host "`n>>> " -NoNewline; Write-Host $args[0] -ForegroundColor Cyan }
function Write-Info { Write-Host "  " -NoNewline; Write-Host $args[0] -ForegroundColor Gray }

# ============================================================
# 1. LOAD CONFIG
# ============================================================
$dataJson = Join-Path $VaultPath ".obsidian\plugins\tickticksync\data.json"
if (!(Test-Path $dataJson)) { throw "data.json not found at $dataJson" }
$config = Get-Content $dataJson -Raw -Encoding UTF8 | ConvertFrom-Json

$BASE_URL  = "https://api.ticktick.com/api/v2"
$LOGIN_URL = "https://ticktick.com/api/v2"

# Read credentials from .env
$envFile = Join-Path $PSScriptRoot ".env"
if (Test-Path $envFile) {
    Get-Content $envFile | ForEach-Object {
        if ($_ -match "^\s*([A-Za-z_]\w*)\s*=\s*(.+)$") {
            $key = $matches[1]
            $val = $matches[2].Trim("'").Trim('"')
            Set-Variable -Name $key -Value $val -Scope Script
        }
    }
}

$XDEVICE_ID = "66$(-join ((1..22) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) }))"
$XDEVICE = '{"platform":"web","os":"Windows 10","device":"Firefox 117.0","name":"","version":6070,"id":"' + $XDEVICE_ID + '","channel":"website","campaign":"","websocket":""}'

# ============================================================
# 2. LOGIN VIA CURL.EXE (bypasses PowerShell quoting issues)
# ============================================================
$TOKEN = $config.token
$INBOX_ID = $config.inboxID
$COOKIE_STR = ""

$VAULT_DIR = $VaultPath

if ($TICKTICK_USER -and $TICKTICK_PASS) {
    Write-Step "Logging in to TickTick..."
    # Write header file for login
    $loginHdr = Join-Path $TMPDIR "login_headers.txt"
    @"
Content-Type: application/json
x-device: $XDEVICE
X-Requested-With: XMLHttpRequest
"@ | Set-Content -NoNewline -Encoding Ascii $loginHdr

    # Write body file
    $loginBody = Join-Path $TMPDIR "login_body.json"
    @"
{"username":"$TICKTICK_USER","password":"$TICKTICK_PASS"}
"@ | Set-Content -NoNewline -Encoding Ascii $loginBody

    # Response headers file
    $respHeaders = Join-Path $TMPDIR "resp_headers.txt"

    $loginOutput = curl.exe -s -D $respHeaders -X POST "${LOGIN_URL}/user/signon?wc=true&remember=true" -H @$loginHdr -d @$loginBody 2>&1
    $loginJson = $loginOutput | ConvertFrom-Json -ErrorAction SilentlyContinue

    if ($loginJson -and $loginJson.token) {
        $TOKEN = $loginJson.token
        $INBOX_ID = $loginJson.inboxId
        $tokdisp = $TOKEN.Substring(0,10)
        Write-Info "Login OK -- token: ${tokdisp}..., inbox: $INBOX_ID"

        # Parse Set-Cookie from response headers
        $cookies = @()
        foreach ($line in (Get-Content $respHeaders)) {
            if ($line -match '^Set-Cookie:\s*(AWSALB[^;]+)') { $cookies += $matches[1] }
            if ($line -match '^Set-Cookie:\s*(AWSALBCORS[^;]+)') { $cookies += $matches[1] }
        }
        $COOKIE_STR = ($cookies -join '; ') + ';'
        Write-Info "Captured $($cookies.Count) AWS cookies"
    } else {
        Write-Info "Login failed (check .env credentials): $loginOutput"
        Write-Info "Falling back to stored token"
    }
} else {
    Write-Info "No credentials in .env -- using stored token"
    Write-Info "Create testWF\.env with:"
    Write-Info "  TICKTICK_USER='your@email.com'"
    Write-Info "  TICKTICK_PASS='your-password'"
}

# ============================================================
# 3. BUILD API HEADER FILE
# ============================================================
$apiHdr = Join-Path $TMPDIR "api_headers.txt"
@"
Content-Type: application/json
Cookie: t=${TOKEN};${COOKIE_STR}
t: ${TOKEN}
x-device: $XDEVICE
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) TickTickSync-E2E-Test
"@ | Set-Content -NoNewline -Encoding Ascii $apiHdr

function Invoke-TickTick($Method, $Endpoint, $BodyObj) {
    $url = "${BASE_URL}/${Endpoint}"
    $bodyFile = $null
    if ($BodyObj) {
        $bodyFile = Join-Path $TMPDIR "req_body.json"
        $BodyObj | ConvertTo-Json -Depth 10 -Compress | Set-Content -NoNewline -Encoding Ascii $bodyFile
    }
    $bodyArg = if ($bodyFile) { @("-d", "@$bodyFile") } else { @() }
    $result = curl.exe -s @("-X", $Method, $url, "-H", "@$apiHdr") $bodyArg 2>&1
    try { return ($result | ConvertFrom-Json -ErrorAction Stop) } catch { return $null }
}

function New-TestTask($Title, $ProjectId) {
    $task = @{
        id        = $null
        projectId = $ProjectId
        title     = "${PREFIX} ${Title}"
        content   = "E2E test created at ${TIMESTAMP}"
        priority  = 0
        status    = 0
        tags      = @("e2e-test")
    }
    $result = Invoke-TickTick "POST" "task" $task
    if ($result -and $result.id) {
        $script:CREATED_TASK_IDS += @{ id = $result.id; projectId = $result.projectId }
        Write-Info "Created task: $($result.id) -- '$($result.title)'"
    }
    return $result
}

function Remove-TestTask($TaskId, $ProjectId) {
    $payload = @{
        add              = @()
        addAttachments   = @()
        delete           = @(@{ taskId = $TaskId; projectId = $ProjectId })
        deleteAttachments = @()
        updateAttachments = @()
        update           = @()
    }
    $result = Invoke-TickTick "POST" "batch/task" $payload
    if ($result) { Write-Info "Deleted task: $TaskId" }
    return $result
}

function Get-TaskById($TaskId, $ProjectId) {
    return Invoke-TickTick "GET" ("task/${TaskId}?projectID=${ProjectId}") $null
}

# ============================================================
# 4. VAULT FILE OPERATIONS
# ============================================================
$INBOX_FILE = Join-Path $VAULT_DIR "Inbox.md"

function Search-VaultForTask($Title) {
    Get-ChildItem $VAULT_DIR -Recurse -Filter "*.md" | ForEach-Object {
        if ((Get-Content $_.FullName -Raw -Encoding UTF8) -match [regex]::Escape($Title)) {
            return $_.FullName
        }
    }
    return $null
}

function Add-LineToInbox($Line) {
    if (!(Test-Path $INBOX_FILE)) { Set-Content $INBOX_FILE "`n" -Encoding UTF8 }
    Add-Content $INBOX_FILE "${Line}`n" -Encoding UTF8
    Write-Info "Added line to Inbox.md"
}

# ============================================================
# 5. SYNC WAIT
# ============================================================
function Wait-ForSync {
    param([int]$MaxSeconds = $WaitSeconds)
    $interval = [math]::Max(5, $config.automaticSynchronizationInterval / 1000)
    $steps = [math]::Ceiling($MaxSeconds / $interval)
    Write-Info "Waiting up to ${MaxSeconds}s for sync (polling every ${interval}s)..."
    for ($i = 0; $i -le $steps; $i++) {
        if ($i -gt 0) { Start-Sleep $interval }
        Write-Host "." -NoNewline
    }
    Write-Host ""
}

# ============================================================
# 6. TESTS
# ============================================================
Write-Step "=== TickTickSync E2E Test -- $TIMESTAMP ==="
Write-Info "Vault: $VAULT_DIR"
Write-Info "Inbox: $INBOX_ID"
$tokdisp = $TOKEN.Substring(0,10)
Write-Info "Token: ${tokdisp}..."
$syncMs = $config.automaticSynchronizationInterval
Write-Info "Watch interval: ${syncMs}ms (${WaitSeconds}s max wait)"

# --- Test 1: TickTick API CRUD ---
Write-Step "Test 1: TickTick API -- Create, Read, Delete"
try {
    $newTask = New-TestTask "API CRUD test ${TIMESTAMP}" $INBOX_ID
    if ($newTask -and $newTask.id) {
        $fetched = Get-TaskById $newTask.id $newTask.projectId
        if ($fetched -and $fetched.title -like "*${PREFIX}*") {
            Write-Pass
        } else {
            Write-Host "    Response: $($fetched | ConvertTo-Json -Compress)" -ForegroundColor DarkYellow
            Write-Fail
        }
        Remove-TestTask $newTask.id $newTask.projectId
    } else {
        Write-Fail
    }
} catch { Write-Info "EXCEPTION: $_"; Write-Fail }

# --- Test 2: Create in TickTick, verify in vault ---
Write-Step "Test 2: TickTick -> Obsidian -- task appears in vault after sync"
try {
    $testLabel = "Sync to vault ${TIMESTAMP}"
    $newTask = New-TestTask $testLabel $INBOX_ID
    if ($newTask -and $newTask.id) {
        Wait-ForSync
        $searchFor = "${PREFIX} ${testLabel}"
        $foundFile = Search-VaultForTask $searchFor
        if ($foundFile) { Write-Pass; Write-Info "Found in: $foundFile" }
        else { Write-Fail }
    }
} catch { Write-Info "EXCEPTION: $_"; Write-Fail }

# --- Test 3: Create task in vault, verify in TickTick ---
if (!$SkipVaultTests) {
    Write-Step "Test 3: Obsidian -> TickTick -- vault task synced to TickTick"
    try {
        $testTitle = "${PREFIX} From vault ${TIMESTAMP}"
        $testLine = "- [ ] ${testTitle} #e2e-test"
        Add-LineToInbox $testLine
        Wait-ForSync

        $allTasks = Invoke-TickTick "GET" "batch/check/0"
        $found = $false
        if ($allTasks -and $allTasks.syncTaskBean -and $allTasks.syncTaskBean.update) {
            foreach ($t in $allTasks.syncTaskBean.update) {
                if ($t.title -like "${PREFIX}*From vault ${TIMESTAMP}") {
                    $found = $true
                    $script:CREATED_TASK_IDS += @{ id = $t.id; projectId = $t.projectId }
                    Write-Info "Found in TickTick: $($t.id) -- '$($t.title)'"
                    break
                }
            }
        }
        if ($found) { Write-Pass } else { Write-Fail }
    } catch { Write-Info "EXCEPTION: $_"; Write-Fail }
} else { Write-Info "Skipped (SkipVaultTests)" }

# ============================================================
# 7. CLEANUP
# ============================================================
# Vault cleanup
if (!$SkipCleanup) {
    Write-Step "Cleanup: Removing E2E lines from Inbox.md"
    try {
        if (Test-Path $INBOX_FILE) {
            $lines = Get-Content $INBOX_FILE -Encoding UTF8
            $cleaned = $lines | Where-Object { $_ -notlike "*${PREFIX}*" }
            if ($cleaned.Count -ne $lines.Count) {
                $removed = $lines.Count - $cleaned.Count
                Set-Content $INBOX_FILE $cleaned -Encoding UTF8
                Write-Info "Removed $removed E2E lines from Inbox.md"
            } else { Write-Info "No E2E lines found in Inbox.md" }
        }
    } catch { Write-Info "Cleanup vault error: $_" }
} else { Write-Info "SkipCleanup set -- leaving vault E2E lines" }

# TickTick cleanup
if (!$SkipCleanup -and $CREATED_TASK_IDS.Count -gt 0) {
    Write-Step "Cleanup: Deleting test tasks from TickTick"
    foreach ($t in $CREATED_TASK_IDS) {
        try { Remove-TestTask $t.id $t.projectId } catch { Write-Info "Cleanup $($t.id) error: $_" }
    }
} else { Write-Info "SkipCleanup set -- leaving $($CREATED_TASK_IDS.Count) tasks in TickTick" }

Cleanup-Tmp

# ============================================================
# 8. SUMMARY
# ============================================================
Write-Step "=== RESULTS: ${PASSED} passed, ${FAILED} failed ==="
if ($FAILED -gt 0) { exit 1 } else { exit 0 }
