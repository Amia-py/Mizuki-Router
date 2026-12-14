# Start the Mizuki-Router and point Codex / Claude Code at it.
# Both clients keep a timestamped config backup.
$ErrorActionPreference = 'Stop'
$router = Split-Path -Parent $PSScriptRoot
$log = Join-Path $router 'router.log'

Write-Host '1/3 starting Mizuki-Router on :8899...'
Get-CimInstance Win32_Process | Where-Object {
  ($_.CommandLine -match 'dist-lite[\\/]router-lite\.exe|Mizuki-Router[\\/]router\.cjs') -and $_.ProcessId -ne $PID
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
$lite = Join-Path $router 'dist-lite\router-lite.exe'
if (Test-Path -LiteralPath $lite) {
  # Lite：Go 单文件核心，四个协议后端仍走 ../backends 的 Node 适配器。
  Start-Process -FilePath $lite -WorkingDirectory (Split-Path -Parent $lite) -WindowStyle Hidden
} else {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c',('D:\nodejs\node.exe ' + (Join-Path $router 'router.cjs') + ' 2> ' + $log) -WindowStyle Hidden
}
Start-Sleep -Seconds 4
$health = Invoke-RestMethod -Uri 'http://127.0.0.1:8899/health' -TimeoutSec 20
$ready = @($health.backends | Where-Object { $_.enabled -and $_.tokenPresent }).Count
Write-Host "router OK, ready backends=$ready, virtual models=$($health.virtualModels -join ',')"

Write-Host '2/3 configuring Codex (~/.codex/config.toml)...'
$codexCfg = Join-Path $env:USERPROFILE '.codex\config.toml'
if (Test-Path $codexCfg) {
  Copy-Item $codexCfg "$codexCfg.bak-mizuki-router-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
  $lines = Get-Content $codexCfg
  $inWorkbuddy = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\[model_providers\.workbuddy\]') { $inWorkbuddy = $true }
    elseif ($lines[$i] -match '^\[') { $inWorkbuddy = $false }
    if ($lines[$i] -match '^model\s*=') { $lines[$i] = 'model = "auto"' }
    if ($inWorkbuddy -and $lines[$i] -match '^base_url\s*=') { $lines[$i] = 'base_url = "http://127.0.0.1:8899/v1"' }
  }
  $lines | Set-Content $codexCfg -Encoding utf8
  Write-Host "Codex: model=auto, provider workbuddy -> http://127.0.0.1:8899/v1"
}

Write-Host '3/3 configuring Claude Code (~/.claude/settings.json)...'
$claudeCfg = Join-Path $env:USERPROFILE '.claude\settings.json'
if (Test-Path $claudeCfg) {
  Copy-Item $claudeCfg "$claudeCfg.bak-mizuki-router-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
  $json = Get-Content $claudeCfg -Raw | ConvertFrom-Json
  if (-not $json.PSObject.Properties['env']) { $json | Add-Member -NotePropertyName 'env' -NotePropertyValue (New-Object PSObject) }
  $e = $json.env
  $envMap = [ordered]@{
    ANTHROPIC_BASE_URL             = 'http://127.0.0.1:8899'
    ANTHROPIC_AUTH_TOKEN           = 'workbuddy'
    ANTHROPIC_MODEL                = 'auto'
    ANTHROPIC_DEFAULT_OPUS_MODEL   = 'reasoning'
    ANTHROPIC_DEFAULT_SONNET_MODEL = 'auto'
    ANTHROPIC_DEFAULT_HAIKU_MODEL  = 'fast'
  }
  foreach ($k in $envMap.Keys) {
    if ($e.PSObject.Properties[$k]) { $e.$k = $envMap[$k] }
    else { $e | Add-Member -NotePropertyName $k -NotePropertyValue $envMap[$k] }
  }
  $json | ConvertTo-Json -Depth 30 | Set-Content $claudeCfg -Encoding utf8
  Write-Host 'Claude Code: ANTHROPIC_BASE_URL -> http://127.0.0.1:8899, model=auto'
}

Write-Host ''
Write-Host 'Done. Restart Codex / Claude Code to pick up the new endpoint.'
Write-Host 'Check status: Invoke-RestMethod http://127.0.0.1:8899/health'
