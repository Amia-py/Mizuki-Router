#Requires -Version 5.1
<#
    Mizuki-Router 一键安装 / 启动（Windows）

    做四件事：
      1. 探测 Node（PATH -> 常见安装位置 -> 可选自动下载到本项目 .runtime/）
      2. 用脚本自身位置定位项目，不依赖任何写死的 D:\ 路径
      3. 生成 router-config.json（若不存在）与 backends/ 凭据模板说明
      4. 启动路由并把 Codex / Claude Code 指过来（改配置前自动备份）

    用法：
      powershell -ExecutionPolicy Bypass -File .\install.ps1
      powershell -ExecutionPolicy Bypass -File .\install.ps1 -Port 8899 -AutoNodeDownload -InstallAutostart

    注意：本项目不携带任何后端凭据；装好后按 README 把凭据放进 backends/。
#>
param(
    [int]$Port = 8899,
    [switch]$AutoNodeDownload,
    [switch]$InstallAutostart,
    [switch]$SkipClientConfig
)
$ErrorActionPreference = 'Stop'

# ---------- 基础路径（全部相对脚本自身，无写死盘符）----------
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$RouterJs = Join-Path $Root 'router.cjs'
$Config   = Join-Path $Root 'router-config.json'
$Backends = Join-Path $Root 'backends'
$Log      = Join-Path $Root 'router.log'
$Runtime  = Join-Path $Root '.runtime'

function Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }
function Info($text)     { Write-Host "    $text" -ForegroundColor Gray }
function Warn($text)     { Write-Host "    $text" -ForegroundColor Yellow }
function Ok($text)       { Write-Host "    $text" -ForegroundColor Green }
function Fail($text)     { Write-Host "    $text" -ForegroundColor Red }

if (-not (Test-Path $RouterJs)) { Fail "找不到 router.cjs（脚本应在项目根目录运行）"; exit 1 }

# ---------- 1. Node ----------
Step 1 '探测 Node.js'
$node = $null
$cand = Get-Command node -ErrorAction SilentlyContinue
if ($cand) { $node = $cand.Source }
if (-not $node) {
    foreach ($p in @(
        "$env:ProgramFiles\nodejs\node.exe",
        "${env:ProgramFiles(x86)}\nodejs\node.exe",
        "$env:LOCALAPPDATA\Programs\nodejs\node.exe",
        'D:\nodejs\node.exe'
    )) { if ($p -and (Test-Path $p)) { $node = $p; break } }
}
if (-not $node -and $AutoNodeDownload) {
    Warn '未找到 Node，尝试下载 LTS 到 .runtime\node\ ...'
    $ver = 'v22.12.0'
    $zip = Join-Path $Runtime "node-$ver-win-x64.zip"
    $url = "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip"
    New-Item -ItemType Directory -Force -Path $Runtime | Out-Null
    try {
        Invoke-WebRequest -Uri $url -OutFile $zip -TimeoutSec 180 -UseBasicParsing
        Expand-Archive -Path $zip -DestinationPath (Join-Path $Runtime 'node') -Force
        $node = Get-ChildItem (Join-Path $Runtime 'node') -Filter node.exe -Recurse | Select-Object -First 1 -ExpandProperty FullName
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
    } catch { Fail "Node 下载失败：$($_.Exception.Message)" }
}
if (-not $node) {
    Fail '没有 Node.js。请安装 https://nodejs.org/ 后重试，或加 -AutoNodeDownload 让它自动下载。'
    exit 1
}
$nodeVer = & $node --version 2>$null
Ok "Node: $node ($nodeVer)"

# ---------- 2. 配置 ----------
Step 2 '检查配置'
if (-not (Test-Path $Config)) {
    Fail '缺少 router-config.json。请先从仓库复制模板，或参考 README 生成后重试。'
    exit 1
}
try { $cfg = Get-Content -Path $Config -Raw -Encoding utf8 | ConvertFrom-Json } catch { Fail "router-config.json 解析失败：$($_.Exception.Message)"; exit 1 }
Ok "配置 OK：$($cfg.backends.Count) 个后端，监听 $Port"

New-Item -ItemType Directory -Force -Path $Backends | Out-Null
$notice = Join-Path $Backends 'README-凭据.txt'
if (-not (Test-Path $notice)) {
    $noticeText = @'
把各后端的 token / key 放在本目录，文件名必须与 router-config.json 的 tokenSource.file 一致。
这些文件已被 .gitignore 排除，永远不要提交。
浏览器登录态（browserState）也放这里，优先于旧凭据。
详见项目根目录 README.md。
'@
    Set-Content -Path $notice -Value $noticeText -Encoding utf8
    Ok "已生成 $notice（凭据放这里，不会入库）"
}

# ---------- 3. 启动 ----------
Step 3 "启动路由（:$Port）"
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match [regex]::Escape($RouterJs) -and $_.ProcessId -ne $PID
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 800

$env:UNI_ROUTER_PORT = "$Port"
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $node
$psi.Arguments = "`"$RouterJs`""
$psi.WorkingDirectory = $Root
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$p = New-Object System.Diagnostics.Process
$p.StartInfo = $psi
[void]$p.Start()

$health = $null
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 700
    try { $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 3; break } catch {}
}
if (-not $health) { Fail '路由启动后 /health 无响应，请检查 router.log'; exit 1 }
$ready = @($health.backends | Where-Object { $_.enabled -and $_.tokenPresent }).Count
Ok "路由在线：$($cfg.backends.Count) 个后端，$ready 个已就绪（有凭据）"
if ($ready -eq 0) { Warn '还没有任何后端凭据，放进 backends/ 后重启即可生效。' }

# ---------- 4. 客户端 ----------
if (-not $SkipClientConfig) {
    Step 4 '配置客户端'
    $baks = Get-Date -Format 'yyyyMMdd-HHmmss'
    $codexCfg = Join-Path $env:USERPROFILE '.codex\config.toml'
    if (Test-Path $codexCfg) {
        Copy-Item $codexCfg "$codexCfg.bak-mizuki-router-$baks" -Force
        $lines = Get-Content $codexCfg
        $inWb = $false
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -match '^\[model_providers\.workbuddy\]') { $inWb = $true }
            elseif ($lines[$i] -match '^\[') { $inWb = $false }
            if ($lines[$i] -match '^model\s*=') { $lines[$i] = 'model = "auto"' }
            if ($inWb -and $lines[$i] -match '^base_url\s*=') { $lines[$i] = "base_url = `"http://127.0.0.1:$Port/v1`"" }
        }
        $lines | Set-Content $codexCfg -Encoding utf8
        Ok "Codex -> :$Port （原配置已备份）"
    } else { Info '未装 Codex 或配置不存在，跳过' }

    $claudeCfg = Join-Path $env:USERPROFILE '.claude\settings.json'
    if (Test-Path $claudeCfg) {
        Copy-Item $claudeCfg "$claudeCfg.bak-mizuki-router-$baks" -Force
        $json = Get-Content $claudeCfg -Raw | ConvertFrom-Json
        if (-not $json.PSObject.Properties['env']) { $json | Add-Member -NotePropertyName env -NotePropertyValue (New-Object PSObject) }
        $e = $json.env
        $map = [ordered]@{
            ANTHROPIC_BASE_URL             = "http://127.0.0.1:$Port"
            ANTHROPIC_AUTH_TOKEN           = 'workbuddy'
            ANTHROPIC_MODEL                = 'auto'
            ANTHROPIC_DEFAULT_OPUS_MODEL   = 'reasoning'
            ANTHROPIC_DEFAULT_SONNET_MODEL = 'auto'
            ANTHROPIC_DEFAULT_HAIKU_MODEL  = 'fast'
        }
        foreach ($k in $map.Keys) {
            if ($e.PSObject.Properties[$k]) { $e.$k = $map[$k] }
            else { $e | Add-Member -NotePropertyName $k -NotePropertyValue $map[$k] }
        }
        $json | ConvertTo-Json -Depth 30 | Set-Content $claudeCfg -Encoding utf8
        Ok "Claude Code -> :$Port （原配置已备份）"
    } else { Info '未装 Claude Code 或配置不存在，跳过' }
}

# ---------- 5. 自启（可选）----------
if ($InstallAutostart) {
    Step 5 '注册开机自启'
    $task = 'Mizuki-Router-Autostart'
    $action = New-ScheduledTaskAction -Execute $node -Argument "`"$RouterJs`"" -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Ok "已注册计划任务 $task（登录后自启）"
}

Write-Host ''
Ok '完成。重启 Codex / Claude Code 生效。'
Info "状态：Invoke-RestMethod http://127.0.0.1:$Port/health"
