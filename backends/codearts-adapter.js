'use strict';
/**
 * CodeArts Agent adapter: reads live temporary AK/SK from state.vscdb, resolves
 * project id via IAM, signs requests with SDK-HMAC-SHA256. The temporary creds
 * are refreshed by the running CodeArts client (verified: restart rotates AK).
 *
 * Exposes: makeRequest(body) -> { statusCode, stream(Writable) } style via https
 * Used by router.cjs as a special backend (protocol: 'codearts').
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const CRED_SCRIPT = path.join(__dirname, '..', '..', 'Mizuki-Lab', 'codearts-creds-json.py');
const IAM_HOST = 'iam.cn-north-4.myhuaweicloud.com';
const GATEWAY_HOST = 'snap-access.cn-north-4.myhuaweicloud.com';
const GATEWAY_PATH = '/api/v2/chat/completions';
const PROJECT_ID = 'e5b53288b6794709bcec818cbe9c62cd';

let cache = { creds: null, at: 0 };

// 浏览器登录状态优先（<backendId>-browser.json），缺失/过期回退 state.vscdb 提取
function loadBrowser(backendId) {
  try {
    const b = JSON.parse(fs.readFileSync(path.join(__dirname, backendId + '-browser.json'), 'utf8'));
    if (b && b.accessKey && b.secretKey && !(b.exp && Date.now() / 1000 >= Number(b.exp) - 60)) return b;
  } catch {}
  return null;
}

function loadCreds() {
  const b = loadBrowser('codearts');
  if (b) return b;
  if (cache.creds && Date.now() - cache.at < 60000) return cache.creds;
  try {
    const out = execFileSync('D:\\Python311\\python.exe', [CRED_SCRIPT], { encoding: 'utf8', timeout: 10000 });
    const j = JSON.parse(out.trim());
    cache = { creds: j, at: Date.now() };
    return j;
  } catch (e) {
    return cache.creds || null;
  }
}

function hexsha(x) { return crypto.createHash('sha256').update(x).digest('hex'); }
function hmacsha(key, data) { return crypto.createHmac('sha256', key).update(data).digest('hex'); }
function uriEncode(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function canonicalUri(uri) {
  const segs = uri.split('/').map(uriEncode).join('/');
  return segs.endsWith('/') ? segs : segs + '/';
}

function signRequest(method, uri, params, headers, bodyBuf, creds) {
  const h = Object.assign({}, headers);
  h['X-Security-Token'] = creds.securityToken;
  h['X-Sdk-Date'] = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const host = h['Host'] || GATEWAY_HOST;
  h['Host'] = host;
  const payloadHash = bodyBuf && bodyBuf.length ? hexsha(bodyBuf) : hexsha(Buffer.alloc(0));
  const lower = {};
  for (const k of Object.keys(h)) lower[k.toLowerCase()] = String(h[k]);
  const signed = Object.keys(lower).sort();
  const canonHeaders = signed.map((k) => k + ':' + lower[k] + '\n').join('');
  const qp = Object.keys(params || {}).sort();
  const canonQuery = qp.map((k) => uriEncode(k) + '=' + uriEncode(String(params[k]))).join('&');
  const canonical = [method, canonicalUri(uri), canonQuery, canonHeaders, signed.join(';'), payloadHash].join('\n');
  const sts = 'SDK-HMAC-SHA256\n' + h['X-Sdk-Date'] + '\n' + hexsha(Buffer.from(canonical));
  const sig = hmacsha(creds.secretKey, sts);
  h['Authorization'] = 'SDK-HMAC-SHA256 Access=' + creds.accessKey + ', SignedHeaders=' + signed.join(';') + ', Signature=' + sig;
  return h;
}

/** Send a chat completion request. Returns an https.ClientRequest. */
function request(bodyObj, cb) {
  const creds = loadCreds();
  if (!creds) { cb(new Error('no CodeArts credentials')); return null; }
  const bodyBuf = Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj));
  const headers = signRequest('POST', GATEWAY_PATH, {}, {
    'Host': GATEWAY_HOST,
    'Content-Type': 'application/json',
    'app-id': 'CodeAgent3.0',
    'X-Project-Id': PROJECT_ID,
  }, bodyBuf, creds);
  const req = https.request({
    hostname: GATEWAY_HOST, port: 443, path: GATEWAY_PATH, method: 'POST', headers,
  }, cb);
  req.end(bodyBuf);
  return req;
}

module.exports = { request, loadCreds, PROJECT_ID, GATEWAY_HOST, GATEWAY_PATH };
