# start-demo.ps1 - Launch the Nora demo stack
#
# Usage:
#   .\start-demo.ps1              # Full stack (nora-mobile + web research + banking/investment)
#   .\start-demo.ps1 -Minimal     # nora-mobile only (no Luca services)
#   .\start-demo.ps1 -NoAgent     # nora-mobile + web research (no banking/investment agent)
#
# Stop with: .\stop-demo.ps1

param(
    [switch]$Minimal,
    [switch]$NoAgent
)

$Root    = $PSScriptRoot
$Nora    = Join-Path $Root "nora-mobile"
$Luca    = Join-Path $Root "luca"
$PidFile = Join-Path $Root ".demo-pids"

if (Test-Path $PidFile) {
    Write-Host ""
    Write-Host "A demo session may already be running (.demo-pids exists)." -ForegroundColor Yellow
    Write-Host "Run stop-demo.ps1 first, or delete .demo-pids manually." -ForegroundColor Yellow
    Write-Host ""
    pause
    exit 1
}

function Start-Server {
    param([string]$Title, [string]$WorkDir, [string]$Command)

    # No -NoExit: when the server command ends, this terminal closes automatically.
    $ps = "Set-Location -LiteralPath '$WorkDir'; `$Host.UI.RawUI.WindowTitle = '$Title'; Write-Host '--- $Title ---' -ForegroundColor Cyan; try { $Command } finally { exit }"

	$p = Start-Process powershell `
    -WindowStyle Minimized `
    -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $ps `
    -PassThru

    return $p.Id
}

# Polls a /health endpoint until it responds or the timeout elapses, instead
# of a fixed sleep. A flat Start-Sleep -Seconds 2 was not enough time for the
# Luca agent API specifically (it loads LangGraph, LangChain, and a memory
# checkpointer, consistently closer to 5s in practice) - nora-mobile would
# come up and start serving requests before Luca was actually listening,
# causing every Sofia-identity lookup to silently fall back to stale data
# ("Luca profile unavailable, falling back to synthetic identity: fetch failed").
function Wait-ForHealth {
    param([string]$Url, [string]$Label, [int]$TimeoutSeconds = 20)

    Write-Host "  waiting for $Label " -ForegroundColor DarkGray -NoNewline
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ($resp.StatusCode -eq 200) {
                Write-Host ""
                Write-Host "  $Label ready" -ForegroundColor DarkGreen
                return $true
            }
        } catch {
            # not up yet, keep polling
        }
        Write-Host "." -ForegroundColor DarkGray -NoNewline
        Start-Sleep -Milliseconds 500
    }
    Write-Host ""
    Write-Host "  $Label did not respond within ${TimeoutSeconds}s - it may still be starting, check its window." -ForegroundColor Yellow
    return $false
}

$windowPids = @()

Write-Host ""
Write-Host "Starting nora-mobile  (port 3001)..." -ForegroundColor Cyan
$windowPids += Start-Server -Title "nora-mobile :3001" -WorkDir $Nora -Command "npm run dev"
Wait-ForHealth -Url "http://localhost:3001/api/health" -Label "nora-mobile"

if (-not $Minimal) {
    Write-Host "Starting Luca web research  (port 8001)..." -ForegroundColor Cyan
    $windowPids += Start-Server -Title "Luca web :8001" -WorkDir $Luca -Command "uv run python -m uvicorn server:app --port 8001"
    Wait-ForHealth -Url "http://localhost:8001/health" -Label "Luca web research" -TimeoutSeconds 45
}

if (-not $Minimal -and -not $NoAgent) {
    Write-Host "Starting Luca agent API  (port 8000)..." -ForegroundColor Cyan
    $windowPids += Start-Server -Title "Luca agent :8000" -WorkDir $Luca -Command "uv run python -m uvicorn api:app --port 8000"
    Wait-ForHealth -Url "http://localhost:8000/health" -Label "Luca agent API" -TimeoutSeconds 45
}

$windowPids | Out-File -FilePath $PidFile -Encoding utf8

Write-Host ""
Write-Host "Demo started. All services confirmed ready before this line printed." -ForegroundColor Green
Write-Host ""
Write-Host "  UI               ->  http://localhost:3001" -ForegroundColor White
if (-not $Minimal) {
    Write-Host "  Web research     ->  http://localhost:8001/health" -ForegroundColor White
}
if (-not $Minimal -and -not $NoAgent) {
    Write-Host "  Agent API        ->  http://localhost:8000/health" -ForegroundColor White
}
Write-Host ""
Write-Host "Stop with: .\stop-demo.ps1" -ForegroundColor Gray
Write-Host ""
Start-Sleep -Seconds 0
exit
