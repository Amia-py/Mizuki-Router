$ErrorActionPreference = 'SilentlyContinue'

# 1) router process alive check
$ok = $false
try { $r = Invoke-RestMethod 'http://127.0.0.1:8899/health' -TimeoutSec 3; $ok = [bool]$r.ok } catch {}
if (-not $ok) {
  $proc = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'dist-lite[\\/]router-lite\.exe|Mizuki-Router[\\/]router\.cjs' }
  if (-not $proc) {
    $lite = 'D:\KaiFa\wb-proxy\Mizuki-Router\dist-lite\router-lite.exe'
    if (Test-Path -LiteralPath $lite) {
      Start-Process -FilePath $lite -WorkingDirectory (Split-Path -Parent $lite) -WindowStyle Hidden
    } else {
      Start-Process -FilePath 'D:\nodejs\node.exe' -ArgumentList 'D:\KaiFa\wb-proxy\Mizuki-Router\router.cjs' -WorkingDirectory 'D:\KaiFa\wb-proxy\Mizuki-Router' -WindowStyle Hidden
    }
  }
  return
}

# 2) backend health maintenance: auto-recover drained backends once cooldown expires.
#    Prevents the case where all backends are drained and Claude Code gets empty responses.
try {
  $h = Invoke-RestMethod 'http://127.0.0.1:8899/health' -TimeoutSec 5
  $now = [DateTime]::UtcNow
  foreach ($b in $h.backends) {
    if (-not $b.enabled) { continue }
    if ($b.status -ne 'drained') { continue }
    $due = $true
    if ($b.drainedUntil) {
      try { $due = ([DateTime]::Parse($b.drainedUntil)).ToUniversalTime() -le $now }
      catch { $due = $true }
    }
    if ($due) {
      $body = '{ "id": "' + $b.id + '" }'
      Invoke-RestMethod 'http://127.0.0.1:8899/admin/recover' -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 5 | Out-Null
    }
  }
} catch {}
