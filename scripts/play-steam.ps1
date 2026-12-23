<#
  play-steam.ps1 - helper for PlaySteam.bat (Steam launcher for the PokeRogue RL training sim).

  1. If 127.0.0.1:8765 is not listening, start the sim server (node scripts\serve.mjs, no --open)
     hidden and wait until the page answers (timeout 120 s). If it is already listening, reuse it.
  2. Open Chrome fullscreen at http://127.0.0.1:8765/ with its own profile
     C:\Users\gavin\.PROJECT\Other\chrome-steam-rl-profile (first-run prompts off).
  3. Stay alive until that Chrome is closed, then stop the server only if this launcher started it.

  -DryRun : do step 1 and the page check, skip Chrome, then clean up as if Chrome had closed.
  Log     : runs\play-steam\play-steam.log
#>
param(
  [switch]$DryRun,
  [int]$TimeoutSec = 120,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
foreach ($a in @($Rest)) { if ($a -match '^(-{1,2}|/)dry-?run$') { $DryRun = $true } }

$ErrorActionPreference = 'Stop'
$Root       = Split-Path -Parent $PSScriptRoot
$Port       = 8765
$Url        = "http://127.0.0.1:$($Port)/"
$Chrome     = 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
$ProfileDir = 'C:\Users\gavin\.PROJECT\Other\chrome-steam-rl-profile'
$LogDir     = Join-Path $Root 'runs\play-steam'
$LogFile    = Join-Path $LogDir 'play-steam.log'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
  Write-Host $line
}

function Get-Listener {
  # Leading comma keeps a single result as an array (functions otherwise unwrap it, and a lone
  # CimInstance has no .Count, which made a running server look absent).
  try { ,@(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop) } catch { ,@() }
}

function Test-Page {
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function Get-ConsoleHandle {
  try {
    if (-not ('PlaySteamWin' -as [type])) {
      Add-Type -Name PlaySteamWin -Namespace '' -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@
    }
    return [PlaySteamWin]::GetConsoleWindow()
  } catch { return [IntPtr]::Zero }
}

$started = $false
$server = $null
$exitCode = 0
$failed = $false
function Fail([string]$msg) {
  Log "ERROR: $msg"
  $script:failed = $true
  $script:exitCode = 1
  $h = Get-ConsoleHandle
  if ($h -ne [IntPtr]::Zero) { [void][PlaySteamWin]::ShowWindow($h, 9) }  # SW_RESTORE
  Write-Host ''
  Write-Host "PokeRogue RL Steam launcher failed: $msg" -ForegroundColor Red
  Write-Host "Log: $LogFile"
}

# Stop only the server tree this launcher started (serve.mjs -> vitest -> game).
function Stop-OwnServer($proc) {
  if (-not $proc) { return }
  Log "Stopping the sim server this launcher started (PID $($proc.Id))."
  try {
    Invoke-WebRequest -Uri ($Url + 'api') -Method Post -Body '{"cmd":"shutdown"}' -ContentType 'application/json' -UseBasicParsing -TimeoutSec 5 | Out-Null
  } catch { }
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and -not $proc.HasExited) { Start-Sleep -Milliseconds 300 }
  if (-not $proc.HasExited -or (Get-Listener).Count -gt 0) {
    & taskkill.exe /PID $proc.Id /T /F 2>&1 | ForEach-Object { Log "  taskkill: $_" }
  }
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and (Get-Listener).Count -gt 0) { Start-Sleep -Milliseconds 300 }
  if ((Get-Listener).Count -gt 0) { Log "WARNING: port $Port is still listening after cleanup." }
  else { Log "Server stopped; port $Port is free." }
}

# Chrome processes that belong to the RL profile.
function Get-ProfileChrome {
  @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($ProfileDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
}

Log ("=== PlaySteam start (dryRun={0}) ===" -f [bool]$DryRun)

# Keep the console from covering Chrome (minimized, not activated; errors restore it).
if (-not $DryRun) {
  $h = Get-ConsoleHandle
  if ($h -ne [IntPtr]::Zero) { [void][PlaySteamWin]::ShowWindow($h, 7) }  # SW_SHOWMINNOACTIVE
}

try {
  if ((Get-Listener).Count -gt 0) {
    Log "Port $Port is already listening; reusing the running sim server (it will not be stopped)."
  } else {
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCmd) { Fail 'Node.js not found on PATH.' }
    elseif (-not (Test-Path (Join-Path $Root 'vendor\pokerogue\node_modules\vitest'))) { Fail 'Game not installed. Run: node scripts\setup.mjs' }
    else {
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
      $out = Join-Path $LogDir "server-$stamp.out.log"
      $err = Join-Path $LogDir "server-$stamp.err.log"
      Log "Port $Port is free; starting the sim server (about 20-30 s). Output: $out"
      $server = Start-Process -FilePath $nodeCmd.Source -ArgumentList 'scripts\serve.mjs' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
      $started = $true
    }
  }

  if (-not $failed) {
    $t0 = Get-Date
    $ready = $false
    while (((Get-Date) - $t0).TotalSeconds -lt $TimeoutSec) {
      if (Test-Page) { $ready = $true; break }
      if ($started -and $server.HasExited) { break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ready) {
      $why = if ($started -and $server.HasExited) { "the sim server exited early (code $($server.ExitCode))" }
             elseif ((Get-Listener).Count -gt 0) { "port $Port is listening but $Url did not answer" }
             else { "the sim server did not come up within $TimeoutSec s" }
      Fail "$why. See the server logs in $LogDir."
    } else {
      Log ("Page {0} answered after {1:N1} s." -f $Url, ((Get-Date) - $t0).TotalSeconds)
    }
  }

  if (-not $failed) {
    if ($DryRun) {
      Log 'Dry run: not opening Chrome.'
    } else {
      if (-not (Test-Path $Chrome)) { Fail "Chrome not found at $Chrome" }
      else {
        New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
        $chromeArgs = '--user-data-dir="' + $ProfileDir + '" --no-first-run --no-default-browser-check --disable-session-crashed-bubble --start-fullscreen ' + $Url
        Log "Launching Chrome: $chromeArgs"
        $cp = Start-Process -FilePath $Chrome -ArgumentList $chromeArgs -PassThru
        # If Chrome hands off to an already-open window of the same profile, our process exits at
        # once; in that case wait on the profile's Chrome processes instead.
        Start-Sleep -Seconds 3
        if ($cp.HasExited) {
          Log 'Chrome launcher process exited quickly; waiting on the profile Chrome processes instead.'
          $deadline = (Get-Date).AddSeconds(20)
          while ((Get-Date) -lt $deadline -and (Get-ProfileChrome).Count -eq 0) { Start-Sleep -Milliseconds 500 }
          if ((Get-ProfileChrome).Count -eq 0) { Log 'WARNING: no Chrome process for the RL profile was found.' }
          while ((Get-ProfileChrome).Count -gt 0) { Start-Sleep -Seconds 1 }
        } else {
          $cp.WaitForExit()
          while ((Get-ProfileChrome).Count -gt 0) { Start-Sleep -Seconds 1 }
        }
        Log 'Chrome closed.'
      }
    }
  }
} catch {
  Log "ERROR: $($_.Exception.Message)"
  $exitCode = 1
} finally {
  if ($started) { Stop-OwnServer $server }
  elseif ((Get-Listener).Count -gt 0) { Log "Leaving the sim server that was already running on port $Port alone." }
  Log "=== PlaySteam end (exit $exitCode) ==="
}
if ($failed -and -not $DryRun) { Start-Sleep -Seconds 15 }
exit $exitCode
