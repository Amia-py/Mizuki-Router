'use strict';
/**
 * 用真实 /health 数据生成 README 里的状态截图。
 * 用法：先启动 router，再 node scripts/gen-health-shot.cjs [url] [out.png]
 * 截图不含任何 token 值，只显示状态与启用情况。
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const URL = process.argv[2] || 'http://127.0.0.1:8899/health';
const OUT = path.resolve(process.argv[3] || path.join(__dirname, '..', 'assets', 'health.png'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function fetch(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

(async () => {
  const data = await fetch(URL);
  const rows = (data.backends || []).map((b) => {
    const on = b.enabled !== false;
    const raw = b.status || 'unknown';
    const st = !on ? 'off' : raw === 'unknown' ? '待命' : raw === 'healthy' ? 'healthy' : raw === 'drained' ? 'drained' : raw;
    const cls = st === 'healthy' ? 'ok' : st === 'drained' ? 'drained' : st === '待命' ? 'idle' : 'off';
    const dot = st === 'healthy' ? '●' : st === 'drained' ? '▲' : '○';
    return `<tr><td class="name">${esc(b.id)}</td><td class="${cls}">${dot} ${esc(st)}</td><td class="${on ? 'yes' : 'no'}">${on ? '启用' : '停用'}</td><td class="${b.tokenPresent ? 'yes' : 'no'}">${b.tokenPresent ? '●' : '○'}</td></tr>`;
  }).join('');
  const enabled = (data.backends || []).filter((b) => b.enabled !== false).length;
  const total = (data.backends || []).length;
  const html = `<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;width:760px;background:#0f1420;color:#e6ecf5;font:14px/1.5 "Microsoft YaHei","Segoe UI",sans-serif;padding:28px 32px}
  .top{display:flex;align-items:baseline;gap:14px;border-bottom:1px solid #26324a;padding-bottom:16px;margin-bottom:18px}
  h1{margin:0;font-size:22px;color:#a8d8ff;letter-spacing:.5px}
  .tag{font-size:12px;color:#8fa3c0}.url{color:#6fe3c4;font-family:Consolas,monospace}
  table{width:100%;border-collapse:collapse}th{text-align:left;color:#7f93b2;font-size:12px;font-weight:500;padding:6px 10px;border-bottom:1px solid #26324a}
  td{padding:5px 10px;border-bottom:1px solid #1b2436;font-family:Consolas,"Microsoft YaHei",monospace}
  .name{color:#dce6f5}.ok{color:#5fd39a}.drained{color:#ffb85c}.idle{color:#8fa3c0}.off{color:#64748b}.yes{color:#5fd39a}.no{color:#64748b}
  .foot{margin-top:16px;color:#7f93b2;font-size:12px}
</style>
<div class="top"><h1>Mizuki-Router</h1><span class="tag">本地多后端反代路由 · <span class="url">GET /health</span></span></div>
<table><thead><tr><th>后端</th><th>状态</th><th>启用</th><th>凭据</th></tr></thead><tbody>${rows}</tbody></table>
<div class="foot">${total} 个后端 · ${enabled} 个启用 · 额度感知调度 · 虚拟模型选路</div>`;
  const tmp = path.join(path.dirname(OUT), '.health-shot.html');
  fs.writeFileSync(tmp, html, 'utf8');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  execFileSync(CHROME, [
    '--headless', '--disable-gpu', '--hide-scrollbars',
    `--window-size=760,${180 + (data.backends || []).length * 30}`,
    `--screenshot=${OUT}`, 'file:///' + tmp.replace(/\\/g, '/'),
  ], { stdio: 'pipe', timeout: 30000 });
  fs.unlinkSync(tmp);
  console.log('screenshot:', OUT, fs.statSync(OUT).size, 'bytes');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
