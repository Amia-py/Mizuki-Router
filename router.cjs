'use strict';
/**
 * Mizuki-Router — 本地多后端反代路由中枢（虚拟模型中枢方案）
 *
 * 入口：
 *   POST /v1/responses           Codex (Responses API)
 *   POST /v1/messages            Claude Code (Anthropic Messages API)
 *   POST /v1/chat/completions    通用 (OpenAI Chat Completions)
 *   GET  /v1/models              虚拟模型列表
 *   GET  /health                 后端健康 / 额度状态
 *   POST /admin/drain            手动摘除后端
 *   POST /admin/recover          手动恢复后端
 *
 * 内部统一格式：OpenAI Chat Completions。所有入口先转成它，选路后调用后端，
 * 再把流式响应转换回入口协议。后端状态带额度感知，drained 自动 failover。
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DIR = __dirname;
const CONFIG_PATH = path.join(DIR, 'router-config.json');
const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PORT = Number(process.env.UNI_ROUTER_PORT || CFG.port || 8899);
const HOST = CFG.host || '127.0.0.1';
const DRAIN_MS = Number(CFG.drainCooldownMs || 900000);
const MAX_RETRIES = Number(CFG.maxRetries || 3);
const TIMEOUT = Number(CFG.requestTimeoutMs || 180000);

const BACKENDS = new Map();
for (const b of CFG.backends) {
  BACKENDS.set(b.id, { ...b, enabled: b.enabled !== false });
}

// id -> { status, drainedUntil, lastError, failures, requests, drainedAt }
const STATE = new Map();
for (const id of BACKENDS.keys()) {
  STATE.set(id, { status: 'unknown', drainedUntil: 0, lastError: null, failures: 0, requests: 0, drainedAt: 0 });
}

function log(...a) {
  process.stderr.write(`[router ${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}\n`);
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

// ---------------- token 来源 ----------------

const wincredCache = new Map();

function readWincred(target) {
  const hit = wincredCache.get(target);
  if (hit && Date.now() - hit.at < 300000) return hit.value;
  const ps = `
$sig = @'
using System;
using System.Runtime.InteropServices;
public class CredMan {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public uint Type; public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string target, uint type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr credential);
}
'@; Add-Type -TypeDefinition $sig
$ptr=[IntPtr]::Zero
if(-not [CredMan]::CredReadW(${JSON.stringify(target)},1,0,[ref]$ptr)){ exit 1 }
$c=[Runtime.InteropServices.Marshal]::PtrToStructure($ptr,[type][CredMan+CREDENTIAL])
$buf=New-Object byte[] $c.CredentialBlobSize
[Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob,$buf,0,$c.CredentialBlobSize)
[CredMan]::CredFree($ptr)
$u=[Text.Encoding]::Unicode.GetString($buf).Trim([char]0)
$a=[Text.Encoding]::UTF8.GetString($buf).Trim([char]0)
if($a -match '^[ -~]+$' -and $a.Length -ge $u.Length){ Write-Output $a } else { Write-Output $u }
`;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 15000 });
    const value = out.trim();
    wincredCache.set(target, { value, at: Date.now() });
    return value;
  } catch (e) {
    log(`wincred read failed for ${target}: ${e.message.split('\n')[0]}`);
    return '';
  }
}

// 浏览器登录状态（Playwright 持久化 profile / OAuth 落盘）：token + 可选 exp。
// 有效返回 token，过期/缺失返回 ''，由 resolveToken 回退旧凭据，保证服务不断。
function readBrowserState(relPath) {
  try {
    const file = path.isAbsolute(relPath) ? relPath : path.join(DIR, relPath);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tok = j.token || j.accessToken || '';
    if (!tok) return '';
    // exp 为 epoch 秒；到期前 60s 视为失效，提前触发回退/重登
    if (j.exp && Date.now() / 1000 >= Number(j.exp) - 60) return '';
    return tok;
  } catch { return ''; }
}

function resolveToken(backend) {
  // 浏览器登录状态优先；无效则落到下面的旧凭据（tokenSource）兜底
  if (backend.browserState) {
    const t = readBrowserState(backend.browserState);
    if (t) return t;
  }
  const src = backend.tokenSource || {};
  if (src.type === 'wincred') return readWincred(src.target);
  if (src.type === 'env') return process.env[src.name] || '';
  if (src.type === 'file') {
    try {
      const file = path.isAbsolute(src.file) ? src.file : path.join(DIR, src.file);
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return j[src.field || 'token'] || j.apiKey || '';
    } catch { return ''; }
  }
  return '';
}

// ---------------- system prompt 改写（避开上游 11128）----------------

function rewriteSystem(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/x-anthropic-billing-header:[^\n]*/g, '')
    .replace(/You are a Claude agent, built on Anthropic's Claude Agent SDK\./g, 'You are a helpful AI coding assistant.')
    .replace(/You are Claude Code, Anthropic's official CLI for Claude[^\n]*/g, 'You are a helpful AI coding assistant.')
    .replace(/You are Claude Code[^\n]*/g, 'You are a helpful AI coding assistant.')
    .replace(/You are a coding agent running in the Codex CLI, a terminal-based coding assistant\. Codex CLI is an open source project led by OpenAI\. You are expected to be precise, safe, and helpful\./g, 'You are a helpful AI coding assistant.')
    .replace(/Claude Code is available as a CLI[^\n]*/g, '')
    .replace(/Fast mode for Claude Code[^\n]*/g, '')
    .replace(/\bClaude Code\b/g, 'the coding assistant')
    .replace(/\bAnthropic\b/g, 'the model provider')
    .replace(/\bclaude\.ai\b/g, 'the web app')
    .replace(/\bClaude\b/g, 'the assistant');
}

// ---------------- 入口请求 → Chat Completions ----------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.text) || '').join('');
  return '';
}

function imageUrl(block) {
  const src = block.source || {};
  if (src.type === 'base64' && src.data) return `data:${src.media_type || 'image/png'};base64,${src.data}`;
  if (src.type === 'url' && src.url) return src.url;
  if (src.data) return `data:${src.media_type || 'image/png'};base64,${src.data}`;
  if (block.url) return block.url;
  return null;
}

function anthropicToChat(body, rewrite) {
  const messages = [];
  if (body.system) {
    let sys = textOf(body.system);
    if (rewrite) sys = rewriteSystem(sys);
    if (sys.trim()) messages.push({ role: 'system', content: sys });
  }
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user');
    const content = m.content;
    if (typeof content === 'string' || !Array.isArray(content)) {
      messages.push({ role, content: typeof content === 'string' ? content : '' });
      continue;
    }
    let text = '';
    const images = [];
    const flush = () => {
      if (!text && !images.length) return;
      const parts = [];
      if (text) parts.push({ type: 'text', text });
      parts.push(...images);
      messages.push({ role, content: parts.length === 1 && parts[0].type === 'text' ? text : parts });
      text = ''; images.length = 0;
    };
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') text += b.text || '';
      else if (b.type === 'image') {
        const u = imageUrl(b);
        if (u) images.push({ type: 'image_url', image_url: { url: u } });
      } else if (b.type === 'tool_use') {
        flush();
        messages.push({
          role: 'assistant', content: '',
          tool_calls: [{
            id: b.id || uid('call'), type: 'function',
            function: { name: b.name || '', arguments: JSON.stringify(b.input || {}) },
          }],
        });
      } else if (b.type === 'tool_result') {
        flush();
        messages.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: textOf(b.content) });
      } else if (b.type === 'thinking') {
        messages.push({ role: 'assistant', content: '', reasoning_content: b.thinking || '' });
      }
    }
    flush();
  }
  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || !t.name) continue;
    tools.push({
      type: 'function',
      function: {
        name: t.name, description: t.description || '',
        parameters: (t.input_schema && typeof t.input_schema === 'object') ? t.input_schema : { type: 'object', properties: {} },
      },
    });
  }
  // Always ask upstream for SSE. Several upstreams return a single non-streaming
  // JSON object when stream is false/undefined, which our SSE-only reader below
  // would discard. That produces an empty Anthropic response and breaks clients
  // that expect a complete text block (notably Claude Code's auto-mode classifier,
  // which sends stream=undefined and parses <block>...</block> out of the text).
  // We keep the Anthropic wire format SSE regardless; clients that asked for a
  // non-streaming reply still accept a single well-formed SSE message.
  const out = { model: body.model, messages, stream: true };
  if (tools.length) {
    out.tools = tools;
    const tc = body.tool_choice || {};
    out.tool_choice = tc.type === 'any' || tc.type === 'tool' ? 'required' : tc.type === 'none' ? 'none' : 'auto';
  }
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  // Preserve stop sequences: Claude Code's auto-mode classifier sends
  // ["</block>"] and relies on the reply being cut at that token.
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  return out;
}

function contentParts(raw) {
  if (typeof raw === 'string') return { text: raw, parts: null, reasoning: '' };
  if (!Array.isArray(raw)) return { text: '', parts: null, reasoning: '' };
  let text = '', reasoning = '';
  const parts = [];
  for (const p of raw) {
    if (p == null) continue;
    if (typeof p === 'string') { text += p; continue; }
    if (['input_text', 'text', 'output_text', 'summary_text'].includes(p.type)) text += p.text || '';
    else if (p.type === 'reasoning_text') reasoning += p.text || '';
    else if (p.type === 'input_image') {
      const u = typeof p.image_url === 'string' ? p.image_url : (p.image_url && p.image_url.url) || p.url;
      if (typeof u === 'string' && u) parts.push({ type: 'image_url', image_url: { url: u } });
    }
  }
  if (parts.length && text) parts.unshift({ type: 'text', text });
  return { text, parts: parts.length ? parts : null, reasoning };
}

function responsesToChat(body, rewrite) {
  const messages = [];
  const instructions = textOf(body.instructions);
  if (instructions.trim()) messages.push({ role: 'system', content: rewrite ? rewriteSystem(instructions) : instructions });
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' || (!item.type && item.role)) {
      // Codex CLI sends {role, content} items without an explicit type field.
      let role = item.role === 'developer' ? 'system' : item.role;
      if (!['user', 'assistant', 'system'].includes(role)) role = 'user';
      const c = contentParts(item.content);
      const msg = { role, content: c.parts || c.text };
      if (c.reasoning) msg.reasoning_content = c.reasoning;
      messages.push(msg);
    } else if (item.type === 'input_image') {
      const c = contentParts([item]);
      if (c.parts) messages.push({ role: 'user', content: c.parts });
    } else if (item.type === 'reasoning') {
      const c = contentParts(item.content || item.summary || []);
      const t = c.reasoning || c.text;
      if (t) messages.push({ role: 'assistant', content: '', reasoning_content: t });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const c = contentParts(item.output);
      messages.push({ role: 'tool', tool_call_id: item.call_id || '', content: c.parts || c.text });
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      messages.push({
        role: 'assistant', content: '',
        tool_calls: [{
          id: item.call_id || item.id || uid('call'), type: 'function',
          function: { name: item.name || '', arguments: typeof item.input === 'string' ? item.input : (item.arguments || '{}') },
        }],
      });
    }
  }
  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || !t.name) continue;
    tools.push({
      type: 'function', function: {
        name: t.name, description: t.description || '',
        parameters: (t.parameters && typeof t.parameters === 'object') ? t.parameters : { type: 'object', properties: {} },
      },
    });
  }
  // See anthropicToChat: force upstream SSE so non-streaming classifier calls
  // never collapse into an empty response.
  const out = { model: body.model, messages, stream: true };
  if (tools.length) out.tools = tools;
  if (body.max_output_tokens) out.max_tokens = body.max_output_tokens;
  return out;
}

// ---------------- 响应 Writer 抽象 ----------------

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

class AnthropicWriter {
  constructor(res, model, opts) {
    this.res = res; this.model = model;
    this.id = uid('msg'); this.next = 0;
    this.textIdx = -1; this.thinkIdx = -1;
    this.tools = new Map();
    this.usage = {}; this.finish = null; this.started = false;
    // Anthropic Messages API: when the client did not ask for streaming, the
    // response MUST be a single JSON object, not an SSE stream. Claude Code's
    // auto-mode classifier (stream=undefined) parses the JSON body directly and
    // throws TypeError on an SSE stream, then fails closed and denies every
    // action. Buffer the blocks and emit one JSON object in that case.
    this.nonStream = !!(opts && opts.nonStream);
    this.blocks = [];           // final content blocks for non-stream mode
    this.textStr = '';
    this.thinkStr = '';
    this.failReason = null;
    this.stopReason = null;
  }
  emit(event, data) {
    if (this.nonStream) return;
    sse(this.res, event, data);
  }
  start() {
    this.started = true;
    this.hasOutput = false;
    if (this.nonStream) return;
    sse(this.res, 'message_start', {
      type: 'message_start',
      message: {
        id: this.id, type: 'message', role: 'assistant', model: this.model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }
  ensureText() {
    if (this.textIdx >= 0) return;
    this.hasOutput = true;
    this.textIdx = this.next++;
    if (this.nonStream) return;
    sse(this.res, 'content_block_start', { type: 'content_block_start', index: this.textIdx, content_block: { type: 'text', text: '' } });
  }
  closeText() {
    if (this.textIdx < 0) return;
    if (!this.nonStream) sse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.textIdx });
    this.textIdx = -1;
  }
  text(t) {
    if (!t) return;
    this.ensureText();
    if (this.nonStream) { this.textStr += t; return; }
    sse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.textIdx, delta: { type: 'text_delta', text: t } });
  }
  reasoning(t) {
    if (!t) return;
    this.hasOutput = true;
    if (this.thinkIdx < 0) {
      this.thinkIdx = this.next++;
      if (!this.nonStream) sse(this.res, 'content_block_start', { type: 'content_block_start', index: this.thinkIdx, content_block: { type: 'thinking', thinking: '' } });
    }
    if (this.nonStream) { this.thinkStr += t; return; }
    sse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.thinkIdx, delta: { type: 'thinking_delta', thinking: t } });
  }
  tool(tc) {
    const idx = tc.index ?? 0;
    let e = this.tools.get(idx);
    if (!e) {
      this.closeText();
      this.hasOutput = true;
      e = { blockIdx: this.next++, id: tc.id || uid('toolu'), name: tc.function?.name || '', args: '' };
      this.tools.set(idx, e);
      if (!this.nonStream) sse(this.res, 'content_block_start', {
        type: 'content_block_start', index: e.blockIdx,
        content_block: { type: 'tool_use', id: e.id, name: e.name, input: {} },
      });
    }
    if (tc.function?.arguments) {
      e.args += tc.function.arguments;
      if (!this.nonStream) sse(this.res, 'content_block_delta', {
        type: 'content_block_delta', index: e.blockIdx,
        delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
      });
    }
  }
  chunk() {}
  done(finishReason, usage, failed) {
    const stop = failed ? 'error'
      : (finishReason === 'tool_calls' || finishReason === 'function_call' || this.tools.size) ? 'tool_use'
      : finishReason === 'length' ? 'max_tokens' : 'end_turn';

    if (this.nonStream) {
      // Rebuild blocks in index order: thinking (0), text (1), tools (2+).
      const content = [];
      if (this.thinkIdx >= 0 && this.thinkStr) content.push({ type: 'thinking', thinking: this.thinkStr });
      if (this.textIdx >= 0 || this.textStr) content.push({ type: 'text', text: this.textStr });
      for (const e of [...this.tools.values()].sort((a, b) => a.blockIdx - b.blockIdx)) {
        let input = {};
        try { input = e.args ? JSON.parse(e.args) : {}; } catch { input = {}; }
        content.push({ type: 'tool_use', id: e.id, name: e.name, input });
      }
      const reply = {
        id: this.id, type: 'message', role: 'assistant', model: this.model,
        content, stop_reason: stop, stop_sequence: null,
        usage: {
          input_tokens: usage?.prompt_tokens || usage?.input_tokens || 0,
          output_tokens: usage?.completion_tokens || usage?.output_tokens || 0,
        },
      };
      this.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      this.res.end(JSON.stringify(reply));
      return;
    }

    // Close content blocks in ascending index order (Anthropic wire contract).
    const stops = [];
    if (this.thinkIdx >= 0) stops.push(this.thinkIdx);
    if (this.textIdx >= 0) stops.push(this.textIdx);
    for (const e of this.tools.values()) stops.push(e.blockIdx);
    stops.sort((a, b) => a - b);
    for (const idx of stops) sse(this.res, 'content_block_stop', { type: 'content_block_stop', index: idx });
    this.textIdx = -1;
    this.thinkIdx = -1;
    sse(this.res, 'message_delta', {
      type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null },
      usage: { input_tokens: usage?.prompt_tokens || 0, output_tokens: usage?.completion_tokens || 0 },
    });
    sse(this.res, 'message_stop', { type: 'message_stop' });
    this.res.end();
  }
}

class ResponsesWriter {
  constructor(res, model) {
    this.res = res; this.model = model;
    this.id = uid('resp'); this.seq = 0;
    this.msgId = uid('msg'); this.reasonId = uid('rs');
    this.msgStarted = false; this.reasonStarted = false;
    this.tools = new Map();
    this.answer = ''; this.thinking = ''; this.output = [];
    this.usage = null; this.finish = null; this.hasOutput = false;
  }
  ev(type, extra) {
    sse(this.res, type, {
      id: uid('evt'), object: 'response.event', type,
      created_at: Math.floor(Date.now() / 1000), sequence_number: ++this.seq,
      response_id: this.id, ...extra,
    });
  }
  start() {
    this.ev('response.created', {
      response: {
        id: this.id, object: 'response', created_at: Math.floor(Date.now() / 1000),
        model: this.model, status: 'in_progress', output: [], parallel_tool_calls: true, store: false, metadata: {},
      },
    });
  }
  ensureMsg() {
    if (this.msgStarted) return;
    this.hasOutput = true;
    this.msgStarted = true;
    this.output.push({ type: 'message', id: this.msgId });
    this.ev('response.output_item.added', {
      output_index: this.output.length - 1,
      item: { id: this.msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [{ type: 'output_text', text: '' }] },
    });
  }
  ensureReason() {
    if (this.reasonStarted) return;
    this.hasOutput = true;
    this.reasonStarted = true;
    this.output.push({ type: 'reasoning', id: this.reasonId });
    this.ev('response.output_item.added', {
      output_index: this.output.length - 1,
      item: { id: this.reasonId, type: 'reasoning', summary: [], status: 'in_progress', content: [{ type: 'reasoning_text', text: '' }] },
    });
  }
  text(t) {
    if (!t) return;
    this.answer += t; this.ensureMsg();
    this.ev('response.output_text.delta', {
      item_id: this.msgId, output_index: this.output.findIndex((o) => o.id === this.msgId), content_index: 0, delta: t,
    });
  }
  reasoning(t) {
    if (!t) return;
    this.thinking += t; this.ensureReason();
    this.ev('response.reasoning_text.delta', {
      item_id: this.reasonId, output_index: this.output.findIndex((o) => o.id === this.reasonId), content_index: 0, delta: t,
    });
  }
  tool(tc) {
    const idx = tc.index ?? 0;
    let e = this.tools.get(idx);
    if (!e) {
      this.hasOutput = true;
      e = { id: tc.id || uid('call'), name: tc.function?.name || '', args: '' };
      this.tools.set(idx, e);
      this.output.push({ type: 'function_call', id: e.id });
      this.ev('response.output_item.added', {
        output_index: this.output.length - 1,
        item: { id: e.id, call_id: e.id, type: 'function_call', name: e.name, arguments: '', status: 'in_progress' },
      });
    }
    if (tc.function?.arguments) {
      e.args += tc.function.arguments;
      this.ev('response.function_call_arguments.delta', {
        item_id: e.id, output_index: this.output.findIndex((o) => o.id === e.id), delta: tc.function.arguments,
      });
    }
  }
  chunk() {}
  done(finishReason, usage, failed) {
    const items = [];
    if (this.reasonStarted) items.push({ id: this.reasonId, type: 'reasoning', summary: [], status: 'completed', content: [{ type: 'reasoning_text', text: this.thinking }] });
    if (this.msgStarted) items.push({ id: this.msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: this.answer }] });
    for (const e of this.tools.values()) items.push({ id: e.id, call_id: e.id, type: 'function_call', name: e.name, arguments: e.args, status: 'completed' });
    this.ev('response.completed', {
      response: {
        id: this.id, object: 'response', created_at: Math.floor(Date.now() / 1000),
        model: this.model, status: failed ? 'failed' : 'completed', output: items,
        parallel_tool_calls: true, store: false, metadata: {},
        ...(usage ? { usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0, total_tokens: usage.total_tokens || 0 } } : {}),
      },
    });
    this.res.end();
  }
}

class PlainWriter {
  constructor(res) { this.res = res; this.hasOutput = false; }
  start() {}
  text() {} reasoning() {} tool() {}
  chunk(json) { this.hasOutput = true; this.res.write(`data: ${JSON.stringify(json)}\n\n`); }
  done() { this.res.write('data: [DONE]\n\n'); this.res.end(); }
}

// ---------------- 调度 ----------------

function normalizeState(id) {
  const s = STATE.get(id);
  if (Date.now() >= s.drainedUntil && s.status === 'drained') {
    s.status = 'healthy'; s.drainedUntil = 0; s.lastError = null;
    log(`backend ${id} cooldown expired -> healthy`);
  }
  return s;
}

function isQuotaSignal(backend, status, bodyText) {
  if (status === 429 || status === 402) return true;
  const patterns = backend.quotaSignals || [];
  const text = String(bodyText || '').slice(0, 1000);
  return patterns.some((p) => {
    try { return new RegExp(p, 'i').test(text); } catch { return text.toLowerCase().includes(String(p).toLowerCase()); }
  });
}

function markDrained(id, reason, quota) {
  const s = STATE.get(id);
  s.status = 'drained';
  s.drainedUntil = Date.now() + DRAIN_MS;
  s.drainedAt = Date.now();
  s.lastError = String(reason || '').slice(0, 300);
  s.failures++;
  log(`backend ${id} DRAINED (${quota ? 'quota' : 'error'}): ${s.lastError} cooldown=${DRAIN_MS}ms`);
}

function markHealthy(id) {
  const s = STATE.get(id);
  s.status = 'healthy'; s.failures = 0; s.lastError = null;
}

function backendUsable(id) {
  const b = BACKENDS.get(id);
  if (!b || !b.enabled) return false;
  const s = normalizeState(id);
  return s.status !== 'drained';
}

function isBlocked(backendId, model) {
  return (CFG.blockedModels || []).some((b) => b.backend === backendId && b.model === model);
}
function pickCandidates(model) {
  // Claude Code auto-mode scan / side queries use dated internal model ids.
  // Pin every variant to the fast side-query pool so they never drift to a slow model.
  if (typeof model === 'string' && /^(claude-code-side-query|claude_code_side_query|auto-mode-classifier)/.test(model)) {
    return (CFG.virtualModels['claude-code-side-query']?.candidates || []).filter((c) => !isBlocked(c.backend, c.model));
  }
  const vm = CFG.virtualModels[model];
  if (vm) return vm.candidates.filter((c) => !isBlocked(c.backend, c.model));
  // 真实模型名：在所有声明支持它的后端里按优先级挑
  const list = [];
  for (const b of [...BACKENDS.values()].sort((a, c) => a.priority - c.priority)) {
    if ((b.models || []).includes(model) && !isBlocked(b.id, model)) list.push({ backend: b.id, model });
  }
  // 未声明模型时，退化为所有启用后端的默认模型
  if (!list.length) {
    for (const b of [...BACKENDS.values()].sort((a, c) => a.priority - c.priority)) {
      const def = (b.models || [])[0] || model;
      if (b.enabled && !isBlocked(b.id, def)) list.push({ backend: b.id, model: def });
    }
  }
  return list;
}

// ---------------- 上游调用 ----------------

function callUpstream(backendId, model, chatBody, writer, res) {
  return new Promise((resolve) => {
    const backend = BACKENDS.get(backendId);
    // CodeArts uses live temporary AK/SK + SDK-HMAC-SHA256 instead of a static
    // bearer token. Its adapter reads fresh creds from the running client.
    // Protocol adapters (codearts, qoder) replace static bearer with live creds + custom signing.
    const ADAPTER_PROTOCOLS = new Set(['codearts','qoder','trae','autoclaw']);
    const adapter = backend.protocol && ADAPTER_PROTOCOLS.has(backend.protocol)
      ? require('./backends/' + backend.protocol + '-adapter') : null;
    const codearts = backend.protocol === 'codearts' ? adapter : null;
    const token = adapter ? (adapter.loadCreds() ? backend.protocol : '') : resolveToken(backend);
    if (!token) {
      markDrained(backendId, 'no credential available', false);
      resolve({ retry: true });
      return;
    }
    const body = { ...chatBody, model };
    if (backend.rewriteSystem) {
      body.messages = body.messages.map((m) =>
        m.role === 'system' && typeof m.content === 'string'
          ? { ...m, content: rewriteSystem(m.content) }
          : m);
    }
    const raw = JSON.stringify(body);
    let req;
    if (codearts) {
      req = codearts.request(body);
      if (!req) { finish({ retry: true }); return; }
    } else if (backend.protocol === 'qoder' || backend.protocol === 'trae' || backend.protocol === 'autoclaw') {
      req = adapter.request(body, backendId);
      if (!req) { finish({ retry: true }); return; }
    } else {
      const target = new URL(backend.baseUrl);
      const authScheme = backend.authScheme || 'bearer';
      const headers = {
        'Content-Type': 'application/json',
        Authorization: authScheme === 'basic' ? `Basic ${token}` : `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(raw),
      };
      if (backend.extraHeaders) Object.assign(headers, backend.extraHeaders);
      req = (target.protocol === 'https:' ? https : http).request({
        hostname: target.hostname, port: target.port || undefined,
        path: target.pathname + target.search, method: 'POST', headers,
      });
    }
    let committed = false;
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };

    req.on('response', (up) => {
      if (up.statusCode !== 200) {
        let errText = '';
        up.on('data', (c) => errText += c);
        up.on('end', () => {
          const quota = isQuotaSignal(backend, up.statusCode, errText);
          markDrained(backendId, `HTTP ${up.statusCode}: ${errText.slice(0, 200)}`, quota);
          finish({ retry: !committed });
        });
        return;
      }
      committed = true;
      markHealthy(backendId);
      if (!writer.nonStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
          'X-Router-Backend': backendId,
        });
      }
      writer.start();
      let buf = '';
      let finishReason = null;
      let usage = null;
      let sawSseData = false;
      // Feed one OpenAI-compatible chunk (SSE delta or non-streaming message)
      // into the protocol writer.
      const consumeJson = (json) => {
        writer.chunk(json);
        if (json.usage) usage = json.usage;
        const choice = json.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        // Non-streaming reply: choices[0].message.content (or .text).
        const msg = choice.message;
        if (msg) {
          if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) writer.reasoning(msg.reasoning_content);
          let c = msg.content;
          if (Array.isArray(c)) c = c.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
          if (typeof c === 'string' && c) {
            if (backend.rewriteSystem) c = c.replace(/<think>|<\/think>/g, '');
            if (c) writer.text(c);
          }
          if (Array.isArray(msg.tool_calls)) for (const tc of msg.tool_calls) writer.tool(tc);
        }
        const delta = choice.delta;
        if (!delta) return;
        if (typeof delta.content === 'string' && delta.content) {
          if (backend.rewriteSystem) {
            // Strip <think>...</think> from plain text for non-reasoning display
            const t = delta.content.replace(/<think>|<\/think>/g, '');
            if (t) writer.text(t);
          } else writer.text(delta.content);
        }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) writer.reasoning(delta.reasoning_content);
        if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) writer.tool(tc);
      };
      up.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          // Some upstreams (CodeArts) emit `data:{...}` with no space; others `data: {...}`.
          const data = line.slice(5).trimStart();
          if (data === '[DONE]' || !data) continue;
          let json;
          try { json = JSON.parse(data); } catch { continue; }
          sawSseData = true;
          consumeJson(json);
        }
      });
      up.on('end', () => {
        const s = STATE.get(backendId); s.requests++;
        // Some backends ignore stream:true and answer with a single JSON object
        // (no `data:` lines). Parse that as a fallback so the reply is never empty.
        if (!sawSseData && buf.trim()) {
          try { consumeJson(JSON.parse(buf.trim())); } catch {}
        }
        writer.done(finishReason, usage, false);
        finish({ retry: false });
      });
      up.on('error', (err) => {
        markDrained(backendId, err.message, false);
        // Only retry when no response headers were committed. Once headers are
        // out we cannot switch backends; emit a terminal error on this stream.
        const canRetry = !res.headersSent && !res.writableEnded;
        if (canRetry) { finish({ retry: true }); return; }
        if (!writer.hasOutput) {
          // Headers sent but no content: give the client a clean terminal event
          // rather than a silently empty stream.
          try { writer.done(null, usage, true); } catch {}
        } else {
          try { writer.done(null, usage, true); } catch {}
        }
        finish({ retry: false });
      });
    });
    req.on('error', (err) => {
      markDrained(backendId, err.message, false);
      finish({ retry: !committed });
    });
    req.setTimeout(TIMEOUT, () => req.destroy(new Error('upstream timeout')));
    if (!codearts) req.end(raw);
  });
}

async function dispatch(res, chatBody, writerFactory, modelLabel) {
  const candidates = pickCandidates(chatBody.model);
  if (!candidates.length) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `no backend for model ${chatBody.model}` } }));
    return;
  }
  let lastErr = 'unknown';
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const pick = candidates.find((c) => backendUsable(c.backend));
    if (!pick) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `all backends drained. last: ${lastErr}` } }));
      return;
    }
    const backend = BACKENDS.get(pick.backend);
    log(`dispatch attempt=${attempt + 1} model=${chatBody.model} -> ${pick.backend}/${pick.model}`);
    const writer = writerFactory(res, modelLabel || chatBody.model);
    const result = await callUpstream(pick.backend, pick.model, chatBody, writer, res);
    if (!result.retry) return;
    lastErr = STATE.get(pick.backend).lastError || 'failed';
    // 换下一个候选：把刚失败的后端临时排到末尾由 backendUsable 自然跳过
  }
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `all retries exhausted. last: ${lastErr}` } }));
}

// ---------------- HTTP server ----------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj, null, 2));
}

const server = http.createServer(async (req, res) => {
  const url = (req.url || '').split('?')[0];

  if (url === '/health') {
    const backends = [...BACKENDS.values()].map((b) => {
      const s = normalizeState(b.id);
      const token = resolveToken(b);
      return {
        id: b.id, name: b.name, enabled: b.enabled, status: s.status,
        tokenPresent: !!token, requests: s.requests, failures: s.failures,
        drainedUntil: s.drainedUntil ? new Date(s.drainedUntil).toISOString() : null,
        lastError: s.lastError, models: b.models || [],
      };
    });
    sendJson(res, 200, { ok: true, port: PORT, backends, virtualModels: Object.keys(CFG.virtualModels) });
    return;
  }

  if (url === '/v1/models' || url === '/models') {
    const data = Object.entries(CFG.virtualModels).map(([id, vm]) => ({
      id, object: 'model', owned_by: 'Mizuki-Router', description: vm.description,
    }));
    for (const b of BACKENDS.values()) {
      for (const m of b.models || []) {
        if (!data.some((d) => d.id === m)) data.push({ id: m, object: 'model', owned_by: b.id });
      }
    }
    sendJson(res, 200, { object: 'list', data });
    return;
  }

  if (url === '/admin/drain' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!BACKENDS.has(body.id)) { sendJson(res, 404, { error: 'unknown backend' }); return; }
      markDrained(body.id, body.reason || 'manual drain', false);
      sendJson(res, 200, { ok: true, id: body.id });
    } catch (e) { sendJson(res, 400, { error: e.message }); }
    return;
  }

  if (url === '/admin/recover' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!BACKENDS.has(body.id)) { sendJson(res, 404, { error: 'unknown backend' }); return; }
      const s = STATE.get(body.id);
      s.status = 'healthy'; s.drainedUntil = 0; s.lastError = null;
      sendJson(res, 200, { ok: true, id: body.id });
    } catch (e) { sendJson(res, 400, { error: e.message }); }
    return;
  }

  if (req.method === 'POST' && url === '/v1/messages') {
    try {
      const body = await readBody(req);
      const b = BACKENDS.get(CFG.virtualModels[body.model]?.candidates?.[0]?.backend || pickCandidates(body.model)[0]?.backend);
      const chat = anthropicToChat(body, b?.rewriteSystem);
      // Anthropic Messages API contract: a request without stream:true expects
      // one JSON object. Claude Code's auto-mode classifier is such a caller;
      // returning SSE made it throw TypeError and deny every action.
      await dispatch(res, chat, (r, m) => new AnthropicWriter(r, m, {
        nonStream: body.stream !== true,
      }), body.model);
    } catch (e) { sendJson(res, 400, { error: { type: 'invalid_request_error', message: e.message } }); }
    return;
  }

  if (req.method === 'POST' && url === '/v1/responses') {
    try {
      const body = await readBody(req);
      const b = BACKENDS.get(CFG.virtualModels[body.model]?.candidates?.[0]?.backend || pickCandidates(body.model)[0]?.backend);
      const chat = responsesToChat(body, b?.rewriteSystem);
      await dispatch(res, chat, (r, m) => new ResponsesWriter(r, m), body.model);
    } catch (e) { sendJson(res, 400, { error: { message: e.message } }); }
    return;
  }

  if (req.method === 'POST' && url === '/v1/chat/completions') {
    try {
      const body = await readBody(req);
      await dispatch(res, body, (r) => new PlainWriter(r), body.model);
    } catch (e) { sendJson(res, 400, { error: { message: e.message } }); }
    return;
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => {
  log(`Mizuki-Router listening on http://${HOST}:${PORT}`);
  log(`backends: ${[...BACKENDS.values()].map((b) => `${b.id}${b.enabled ? '' : '(off)'}`).join(', ')}`);
  log(`virtual models: ${Object.keys(CFG.virtualModels).join(', ')}`);
});
