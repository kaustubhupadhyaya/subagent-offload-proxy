// claude-subagent-router: the single ANTHROPIC_BASE_URL Claude Code talks to.
//
// Routing is by caller. A request from the main session (no x-claude-code-agent-id header) goes to
// api.anthropic.com unchanged, so the main session keeps using the claude.ai subscription login. A request
// from a spawned subagent or workflow agent for a Sonnet or Haiku model is served by an OpenCode Go model
// chosen in router.json; if Go is unavailable, the original request is sent to Anthropic instead.
// A dsworker lane request (x-cc-lane header) is never sent to Anthropic: when Go cannot serve it, it gets an error.
// The older explicit routes (ag/, zen/, go/ prefixes and aliases) still work.
// Credentials are never logged: logs hold routes, models, statuses, timings and token counts.
//
//   node router.mjs                 start the router
//   node router.mjs report [--since today|7d|36h|YYYY-MM-DD] [--json]    usage summary from usage-*.jsonl
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, 'router.json');
const LOG_PATH = path.join(HERE, 'router.log');
const ANTHROPIC_HOST = 'api.anthropic.com';
const USER_AGENT = 'claude-subagent-router/2.0 (Claude Code)';
const ROUTER_SESSION = randomUUID();
const keepAlive = new https.Agent({ keepAlive: true });
// Optional headers Claude Code adds when CLAUDE_CODE_GATEWAY_HINT_HEADERS=1. Anthropic gets the native header set.
const HINT_HEADERS = ['x-claude-code-request-class', 'x-claude-code-agent-type', 'x-claude-code-prompt-id', 'x-claude-code-prev-tool-durations'];
// Added by dsworker (the lane): they mark a headless worker's requests and never go to Anthropic.
const LANE_HEADERS = ['x-cc-lane', 'x-cc-lane-id'];

// ${NAME} or ${NAME:-default} in a config string is filled from the environment, so router.json
// can stay free of machine-specific values.
function expandEnv(v) {
  if (typeof v === 'string') {
    return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => {
      const val = process.env[name];
      if (val) return val;
      if (fallback !== undefined) return fallback;
      throw new Error(`router.json: environment variable ${name} is not set`);
    });
  }
  if (Array.isArray(v)) return v.map(expandEnv);
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) v[k] = expandEnv(v[k]);
  }
  return v;
}

let config = null;
let configMtime = 0;
function cfg() {
  try {
    const m = fs.statSync(CONFIG_PATH).mtimeMs;
    if (m !== configMtime) {
      config = expandEnv(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
      configMtime = m;
    }
  } catch (e) {
    if (!config) throw e;
    log({ event: 'config_reload_failed', err: e.message });
  }
  return config;
}

// Local time with the machine's UTC offset, never a Z timestamp.
function stamp(ms) {
  const d = ms === undefined ? new Date() : new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

function log(o) {
  fs.appendFile(LOG_PATH, JSON.stringify({ t: stamp(), ...o }) + '\n', () => {});
}

// One line per /v1/messages request, one file per month.
function usageLog(o) {
  const d = new Date();
  const file = path.join(HERE, `usage-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`);
  fs.appendFile(file, JSON.stringify({ t: stamp(), ...o }) + '\n', () => {});
}

function rotateLog() {
  try {
    if (fs.statSync(LOG_PATH).size > 5 * 1024 * 1024) fs.renameSync(LOG_PATH, LOG_PATH + '.old');
  } catch {}
}

function matches(patterns = [], id) {
  return patterns.some((p) => (p.endsWith('*') ? id.startsWith(p.slice(0, -1)) : p === id));
}

// "subagent" -> "ag/gemini-3.8-flash-high" -> { kind: 'antigravity', model: 'gemini-3.8-flash-high' }
// "go/kimi-k2.6" -> { kind: 'chat', provider: 'go', model: 'kimi-k2.6' }
function resolve(model) {
  const c = cfg();
  for (let i = 0; i < 5 && c.aliases?.[model]; i++) model = c.aliases[model];
  const slash = model.indexOf('/');
  const prefix = slash > 0 ? model.slice(0, slash) : '';
  const id = model.slice(slash + 1);
  if (prefix === 'ag') return { kind: 'antigravity', model: id };
  const p = c.providers?.[prefix];
  if (!p) return { kind: 'anthropic' };
  if (matches(p.unsupported, id)) return { kind: 'unsupported', provider: prefix, model: id };
  return { kind: matches(p.anthropicFormat, id) ? 'messages' : 'chat', provider: prefix, model: id };
}

// Keys come from OpenCode's own auth file, read again only when the file changes.
let keyCache = { file: '', mtime: 0, data: null };
function providerKey(name) {
  const file = (cfg().authFile || '~/.local/share/opencode/auth.json').replace(/^~/, os.homedir());
  const mtime = fs.statSync(file).mtimeMs;
  if (keyCache.file !== file || keyCache.mtime !== mtime) keyCache = { file, mtime, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  return keyCache.data[cfg().providers[name].authKey].key;
}

// OpenCode Go asks third-party clients for their own user agent and a stable per-session id.
function providerHeaders(req, body) {
  const session = req.headers['x-claude-code-session-id']
    || createHash('sha256').update(String(body.metadata?.user_id || ROUTER_SESSION)).digest('hex').slice(0, 32);
  return { 'user-agent': USER_AGENT, 'x-opencode-session': session };
}

const ERROR_TYPES = { 400: 'invalid_request_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 529: 'overloaded_error' };

function sendError(res, status, message) {
  // A 401/403 from a non-Anthropic backend must not look like the subscription login failing.
  if (status === 401 || status === 403) status = 400;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: ERROR_TYPES[status] || 'api_error', message } }));
}

function upstreamMessage(text) {
  try {
    const j = JSON.parse(text);
    return j.error?.message || j.message || text.slice(0, 500);
  } catch {
    return text.slice(0, 500);
  }
}

// Reads token counts out of a /v1/messages reply (server-sent events or plain JSON) while it streams through.
class UsageTap {
  constructor(stream) {
    this.stream = stream;
    this.decoder = new StringDecoder('utf8');
    this.buf = '';
    this.chunks = [];
    this.bytes = 0;
    this.usage = {};
    this.model = null;
    this.stop = null;
    this.error = null;
    this.allowance = null;
    this.complete = false;
  }

  write(chunk) {
    this.bytes += chunk.length;
    if (!this.stream) {
      if (this.bytes <= 8_000_000) this.chunks.push(chunk);
      return;
    }
    this.buf += this.decoder.write(chunk);
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      this.line(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
  }

  line(line) {
    line = line.trim();
    if (!line.startsWith('data:')) return;
    const s = line.slice(5).trim();
    if (!s || s === '[DONE]') return;
    let j;
    try { j = JSON.parse(s); } catch { return; }
    if (j.type === 'message_start') {
      this.model = j.message?.model ?? this.model;
      this.merge(j.message?.usage);
    } else if (j.type === 'message_delta') {
      this.merge(j.usage);
      this.stop = j.delta?.stop_reason ?? this.stop;
    } else if (j.type === 'message_stop') {
      this.complete = true;
    } else if (j.type === 'error') {
      this.error = j.error?.type || 'error';
    }
  }

  merge(u) {
    if (!u) return;
    for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
      if (typeof u[k] === 'number') this.usage[k] = u[k];
    }
    // OpenCode reports the dollars it charged to the model's Go allowance.
    if (typeof u.opencode?.allowance === 'number') this.allowance = u.opencode.allowance;
  }

  finish() {
    if (this.stream) {
      if (this.buf) this.line(this.buf);
    } else {
      try {
        const j = JSON.parse(Buffer.concat(this.chunks).toString('utf8'));
        this.model = j.model ?? null;
        this.merge(j.usage);
        this.stop = j.stop_reason ?? null;
      } catch {}
      this.complete = true;
    }
    return this;
  }

  fields() {
    const u = this.usage;
    return {
      tin: u.input_tokens ?? null,
      tout: u.output_tokens ?? null,
      cr: u.cache_read_input_tokens ?? null,
      cw: u.cache_creation_input_tokens ?? null,
      allowance: this.allowance,
      stop: this.stop,
      upModel: this.model,
      ...(this.error ? { upErr: this.error } : {}),
    };
  }
}

function passthrough(req, res, raw, done) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  for (const h of HINT_HEADERS) delete headers[h];
  for (const h of LANE_HEADERS) delete headers[h];
  const isMessages = req.method === 'POST' && req.url.split('?')[0] === '/v1/messages';
  const tapMain = isMessages && cfg().accounting?.main !== false;
  // Usage can only be read from an uncompressed reply; the hop to this router is loopback, so nothing is lost.
  if (tapMain) headers['accept-encoding'] = 'identity';
  if (raw.length) headers['content-length'] = String(raw.length);
  const up = https.request({ host: ANTHROPIC_HOST, port: 443, method: req.method, path: req.url, headers, agent: keepAlive }, (ur) => {
    res.writeHead(ur.statusCode, ur.headers);
    const tap = tapMain && !ur.headers['content-encoding']
      ? new UsageTap((ur.headers['content-type'] || '').includes('text/event-stream'))
      : null;
    if (tap) ur.on('data', (c) => tap.write(c));
    ur.pipe(res);
    ur.on('end', () => done(ur.statusCode, tap ? tap.finish().fields() : {}));
  });
  up.on('error', (e) => { sendError(res, 502, `router: anthropic passthrough failed: ${e.message}`); done(502, { err: e.message }); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  up.end(raw);
}

// Tool search (deferred tools, tool_reference blocks) is an Anthropic API feature. For other backends,
// send only the tools the model may call now: every non-deferred tool plus any deferred tool it has loaded.
function prepare(body, model, { stripCache }) {
  const b = structuredClone(body);
  b.model = model;
  const loaded = new Set();
  for (const m of b.messages || []) {
    if (!Array.isArray(m.content)) continue;
    for (const blk of m.content) {
      if (blk.type !== 'tool_result' || !Array.isArray(blk.content)) continue;
      blk.content = blk.content.map((x) => {
        if (x.type !== 'tool_reference') return x;
        loaded.add(x.tool_name);
        return { type: 'text', text: `Tool loaded: ${x.tool_name}` };
      });
    }
  }
  if (Array.isArray(b.tools)) {
    b.tools = b.tools
      .filter((t) => t.input_schema && (!t.defer_loading || loaded.has(t.name)))
      .map(({ defer_loading, cache_control, ...t }) => t);
    if (!b.tools.length) { delete b.tools; delete b.tool_choice; }
  }
  for (const k of ['context_management', 'output_config', 'container', 'mcp_servers', 'betas', 'speed']) delete b[k];
  if (b.thinking?.type === 'adaptive') delete b.thinking;
  if (stripCache) removeCacheControl(b);
  return b;
}

function removeCacheControl(o) {
  if (Array.isArray(o)) return o.forEach(removeCacheControl);
  if (o && typeof o === 'object') {
    delete o.cache_control;
    Object.values(o).forEach(removeCacheControl);
  }
}

// Claude Code adds cache_control fields that only Anthropic defines (scope, ttl). Go models get the plain marker.
function simplifyCacheControl(o) {
  if (Array.isArray(o)) return o.forEach(simplifyCacheControl);
  if (o && typeof o === 'object') {
    if (o.cache_control && typeof o.cache_control === 'object') o.cache_control = { type: o.cache_control.type || 'ephemeral' };
    Object.values(o).forEach(simplifyCacheControl);
  }
}

// Anthropic-format backends (Antigravity proxy, Zen/Go /messages): forward and pipe the reply as is.
function forwardAnthropic(targetUrl, extraHeaders, body, res, done) {
  const u = new URL(targetUrl);
  const data = Buffer.from(JSON.stringify(body));
  const lib = u.protocol === 'https:' ? https : http;
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    accept: body.stream ? 'text/event-stream' : 'application/json',
    'content-length': String(data.length),
    ...extraHeaders,
  };
  const up = lib.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname, method: 'POST', headers }, (ur) => {
    if (ur.statusCode >= 400) {
      let text = '';
      ur.setEncoding('utf8');
      ur.on('data', (c) => (text += c));
      ur.on('end', () => { sendError(res, ur.statusCode, `${body.model}: ${upstreamMessage(text)}`); done(ur.statusCode, { err: upstreamMessage(text).slice(0, 300) }); });
      return;
    }
    const h = { ...ur.headers };
    delete h.connection;
    res.writeHead(ur.statusCode, h);
    ur.pipe(res);
    ur.on('end', () => done(ur.statusCode));
  });
  up.on('error', (e) => { sendError(res, 502, `router: ${u.host} unreachable: ${e.message}`); done(502, { err: e.message }); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  up.end(data);
}

// ---- Anthropic Messages <-> OpenAI Chat Completions, for Zen/Go models served on /chat/completions ----

function textOf(content) {
  if (typeof content === 'string') return content;
  return (content || []).map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[image omitted]' : '')).filter(Boolean).join('\n');
}

function toOpenAI(b, opts = {}) {
  const messages = [];
  const system = typeof b.system === 'string' ? b.system : textOf(b.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of b.messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    if (m.role === 'assistant') {
      // Thinking blocks are left out: the model gets no reasoning text back, and it does not need it.
      const text = blocks.filter((x) => x.type === 'text').map((x) => x.text).join('');
      const toolCalls = blocks.filter((x) => x.type === 'tool_use').map((x) => ({
        id: x.id, type: 'function', function: { name: x.name, arguments: JSON.stringify(x.input ?? {}) },
      }));
      const msg = { role: 'assistant', content: text || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }
    // Tool results become role:"tool" messages, which must directly follow the assistant tool calls.
    const parts = [];
    for (const x of blocks) {
      if (x.type === 'tool_result') {
        const out = textOf(x.content) || '(no output)';
        messages.push({ role: 'tool', tool_call_id: x.tool_use_id, content: x.is_error ? `Error: ${out}` : out });
      } else if (x.type === 'text') {
        parts.push({ type: 'text', text: x.text });
      } else if (x.type === 'image' && x.source?.type === 'base64') {
        parts.push({ type: 'image_url', image_url: { url: `data:${x.source.media_type};base64,${x.source.data}` } });
      }
    }
    if (parts.length) messages.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n') : parts });
  }
  const out = { model: b.model, messages, stream: !!b.stream };
  if (b.stream) out.stream_options = { include_usage: true };
  if (opts.reasoningEffort) out.reasoning_effort = opts.reasoningEffort;
  if (b.max_tokens) out.max_tokens = b.max_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (b.stop_sequences?.length) out.stop = b.stop_sequences;
  if (b.tools?.length) {
    out.tools = b.tools.map((t) => {
      const { $schema, ...parameters } = t.input_schema;
      return { type: 'function', function: { name: t.name, description: t.description || '', parameters } };
    });
    const tc = b.tool_choice;
    if (tc?.type === 'any') out.tool_choice = 'required';
    else if (tc?.type === 'tool') out.tool_choice = { type: 'function', function: { name: tc.name } };
    else if (tc?.type === 'none') out.tool_choice = 'none';
    if (tc?.disable_parallel_tool_use) out.parallel_tool_calls = false;
  }
  return out;
}

function toolArgs(s) {
  if (!s) return '{}';
  try { JSON.parse(s); return s; } catch { return '{}'; }
}

function stopReason(finish, hasTools) {
  if (hasTools) return 'tool_use';
  return finish === 'length' ? 'max_tokens' : 'end_turn';
}

function newMessageId() {
  return 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24);
}

// Anthropic counts cached input separately from fresh input; OpenAI's prompt_tokens includes both.
function chatUsage(u) {
  if (!u) return {};
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    tin: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    tout: u.completion_tokens ?? 0,
    cr: cached,
    reasoning: u.completion_tokens_details?.reasoning_tokens ?? null,
    allowance: typeof u.opencode?.allowance === 'number' ? u.opencode.allowance : null,
  };
}

// While a model reasons without producing text, nothing reaches Claude Code. A ping every few seconds keeps its
// stream watchdog from giving up.
const PING = 'event: ping\ndata: {"type":"ping"}\n\n';

// Turns an OpenAI chat reply (an async iterable of bytes) into an Anthropic Messages reply on `res`. Reasoning text is
// dropped. Throws if the upstream stream breaks, reports an error, or ends without a finish reason.
async function replyFromChat(src, stream, requestedModel, res, tag, onFirst, onReasoning) {
  const head = (type) => ({ 'content-type': type, ...(tag ? { 'x-claude-router': tag } : {}) });

  if (!stream) {
    const chunks = [];
    for await (const c of src) chunks.push(c);
    const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const m = j.choices?.[0]?.message || {};
    const content = [];
    if (m.content) content.push({ type: 'text', text: m.content });
    for (const tc of m.tool_calls || []) {
      content.push({ type: 'tool_use', id: tc.id || `toolu_${randomUUID().slice(0, 8)}`, name: tc.function.name, input: JSON.parse(toolArgs(tc.function.arguments)) });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    const u = chatUsage(j.usage);
    res.writeHead(200, head('application/json'));
    res.end(JSON.stringify({
      id: newMessageId(), type: 'message', role: 'assistant', model: requestedModel, content,
      stop_reason: stopReason(j.choices?.[0]?.finish_reason, (m.tool_calls || []).length > 0), stop_sequence: null,
      usage: { input_tokens: u.tin ?? 0, output_tokens: u.tout ?? 0, cache_read_input_tokens: u.cr ?? 0 },
    }));
    return { ...u, toolCalls: (m.tool_calls || []).length };
  }

  res.writeHead(200, { ...head('text/event-stream'), 'cache-control': 'no-cache' });
  const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  sse('message_start', { message: { id: newMessageId(), type: 'message', role: 'assistant', model: requestedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  const ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(PING); }, 10_000);

  let index = -1;
  let textOpen = false;
  let finish = null;
  let usage = null;
  let sawDone = false;
  // Tool calls are buffered and emitted whole at the end: providers differ in how they interleave argument chunks.
  const tools = new Map();
  const handle = (j) => {
    if (j.error) throw new Error(j.error.message || 'upstream error in stream');
    if (j.usage) usage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) return;
    const d = choice.delta || {};
    if (onReasoning && (d.reasoning_content || d.reasoning)) onReasoning();
    if (typeof d.content === 'string' && d.content) {
      if (!textOpen) { index++; sse('content_block_start', { index, content_block: { type: 'text', text: '' } }); textOpen = true; if (onFirst) onFirst(); }
      sse('content_block_delta', { index, delta: { type: 'text_delta', text: d.content } });
    }
    if (d.tool_calls?.length && onFirst) onFirst();
    for (const tc of d.tool_calls || []) {
      const k = tc.index ?? tools.size;
      if (!tools.has(k)) tools.set(k, { id: '', name: '', args: '' });
      const t = tools.get(k);
      if (tc.id && !t.id) t.id = tc.id;
      if (tc.function?.name && !t.name) t.name = tc.function.name;
      if (tc.function?.arguments) t.args += tc.function.arguments;
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  };

  try {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of src) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { sawDone = true; continue; }
        let j;
        try { j = JSON.parse(payload); } catch { continue; }
        handle(j);
      }
    }
  } finally {
    clearInterval(ping);
  }
  if (!finish && !sawDone) throw new Error('upstream stream ended without a finish reason');

  if (textOpen) sse('content_block_stop', { index });
  for (const t of tools.values()) {
    index++;
    sse('content_block_start', { index, content_block: { type: 'tool_use', id: t.id || `toolu_${randomUUID().slice(0, 8)}`, name: t.name, input: {} } });
    sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: toolArgs(t.args) } });
    sse('content_block_stop', { index });
  }
  if (index === -1) {
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    sse('content_block_stop', { index: 0 });
  }
  const u = chatUsage(usage);
  sse('message_delta', {
    delta: { stop_reason: stopReason(finish, tools.size > 0), stop_sequence: null },
    usage: { input_tokens: u.tin ?? 0, output_tokens: u.tout ?? 0, cache_read_input_tokens: u.cr ?? 0 },
  });
  sse('message_stop', {});
  res.end();
  return { ...u, toolCalls: tools.size };
}

// Explicit zen/ and go/ routes for models served on /chat/completions.
async function chatCompletions(url, headers, b, requestedModel, res, done) {
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  const r = await fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(toOpenAI(b)),
    signal: abort.signal,
  });
  if (!r.ok) {
    const msg = upstreamMessage(await r.text());
    sendError(res, r.status, `${requestedModel}: ${msg}`);
    return done(r.status, { err: msg.slice(0, 300) });
  }
  try {
    done(200, await replyFromChat(r.body, !!b.stream, requestedModel, res));
  } catch (e) {
    if (e.name === 'AbortError') return done(499, { err: 'client closed' });
    res.destroy();
    done(502, { err: e.message });
  }
}

// ---- Routing by caller: subagent requests to OpenCode Go, everything else to Anthropic ----

const cooldown = new Map(); // model key -> { until, reason }

function coolDown(key, ms, reason) {
  // A live cooldown that lasts longer than this one wins, so a shorter cooldown of another reason can never replace it.
  // The pair travels together: outageOnly classifies on the reason, so keeping the reason with its own until is the point.
  const cur = cooldown.get(key);
  if (cur && cur.until > Date.now() + ms) return;
  cooldown.set(key, { until: Date.now() + ms, reason });
  log({ event: 'cooldown', model: key, seconds: Math.round(ms / 1000), reason });
}

// failover.ttfbStrikes / failover.ttfbStrikeWindowMs: a first-byte timeout need not cool the pool on its own. The
// timeout times of each pool key are remembered for the window, and the pool is cooled only by the timeout that brings
// the count inside the window up to `need`. Under the default (need 1) every timeout cools, exactly as it does today.
// A value for ttfbStrikes that is not an integer of 1 or more means 1, so a bad value can never switch the soft
// behaviour on by accident. Both keys are read from cfg() at the timeout, so they hot reload. Nothing else about the
// cooldown changes: 429, 402, 401, 403, 404, 410, 5xx, network and stream failures still cool through coolDown at once.
const ttfbStrikeTimes = new Map(); // model key -> timeout times (ms), oldest first

function ttfbStrikeSettings() {
  const f = cfg().failover || {};
  const need = Number.isInteger(f.ttfbStrikes) && f.ttfbStrikes >= 1 ? f.ttfbStrikes : 1;
  const windowMs = Number.isFinite(f.ttfbStrikeWindowMs) && f.ttfbStrikeWindowMs > 0 ? f.ttfbStrikeWindowMs : 120_000;
  return { need, windowMs };
}

// One first-byte timeout of `key`. Prunes the times that fell out of the window first, so the list stays as short as
// the traffic in one window. Cools the pool when this timeout is the `need`-th inside the window; otherwise it records
// the strike and writes one ttfb_strike line so the near miss is visible in router.log. The times are kept after a
// cooldown, so a third timeout inside the same window cools again instead of starting a fresh pair.
function ttfbTimedOut(key, ms) {
  const { need, windowMs } = ttfbStrikeSettings();
  const now = Date.now();
  const from = now - windowMs;
  const times = (ttfbStrikeTimes.get(key) || []).filter((t) => t > from);
  times.push(now);
  ttfbStrikeTimes.set(key, times);
  if (times.length >= need) return coolDown(key, ms, 'ttfb');
  log({ event: 'ttfb_strike', model: key, count: times.length, need, windowMs });
}

// What a failed Go reply means for the next requests.
function classify(status, retryAfter) {
  const cd = cfg().failover?.cooldownMs || {};
  const ra = Number(retryAfter);
  if (status === 429 || status === 402) {
    return { reason: status === 429 ? 'rate_limited' : 'no_funds', ms: Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3_600_000) : (cd.quota ?? 300_000) };
  }
  if (status === 401 || status === 403) return { reason: 'auth', ms: cd.config ?? 600_000 };
  if (status === 404 || status === 410) return { reason: 'model_gone', ms: cd.config ?? 600_000 };
  if (status === 408 || status >= 500) return { reason: 'server', ms: cd.default ?? 30_000 };
  return { reason: 'request', ms: 0 };
}

// ---- failover.pacing: a per-clock-minute dispatch budget for Go ----
// The Go limiter behind "Rate limit exceeded" counts work per clock minute (go-adm-v5-timeline2, 2026-11-25: both V5
// refusal windows closed 88 and 99 ms after a minute boundary), so the router sends at most `perMinute` dispatches per
// local clock minute, holds every dispatch on a 429 until the next minute boundary, and waits out a short pool cooldown
// instead of answering 503. A second Go limit is a stream count (20 on 2026-11-25: a burst of 30 at a minute boundary
// got 20 through and 10 concurrency 429s), so the gate also holds `maxInFlight` dispatches at once. With the block
// missing, or `enabled` not exactly true, every decision, refusal and cooldown is the base's and nothing is counted.
const PACE_DEFAULT = { perMinute: 40, marginMs: 250, holdCooldownMs: 60_000, maxWaitMs: 90_000, queueMax: 500, requeueMax: 3, floor: 10, maxInFlight: 18, concurrencyHoldMs: 2_000, slotMaxAgeMs: 1_200_000 };
const PACE_MAX_TIMER = 2_147_000_000;
const pace = {
  win: 0, used: 0, eff: null, perMinute: null, closedBy429: false, holdLogged: false, holdUntil: 0, queue: [], timer: null,
  listeners: 0, // close listeners this module has added to responses: one per request, never one per attempt
  inFlight: 0, inFlightPeak: 0, // Go dispatches through serveGo that have not finished yet, and the highest seen
  slots: new Set(), // the live slots, so the safety expiry can find one that outlived its request
};

// A config value that is not a finite number falls back to the default; a finite one outside its range is clamped, so no
// poison value can wedge the gate or arm a timer Node would clamp to 1 ms.
function paceNum(v, def, lo, hi) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def;
}

// The block as it stands, hot reloaded on every use.
function paceCfg() {
  const p = cfg().pacing;
  if (!p || typeof p !== 'object' || p.enabled !== true) return { on: false };
  const perMinute = Math.round(paceNum(p.perMinute, PACE_DEFAULT.perMinute, 1, 600));
  return {
    on: true,
    perMinute,
    marginMs: Math.round(paceNum(p.marginMs, PACE_DEFAULT.marginMs, 0, 5_000)),
    holdCooldownMs: Math.round(paceNum(p.holdCooldownMs, PACE_DEFAULT.holdCooldownMs, 0, 600_000)),
    maxWaitMs: Math.round(paceNum(p.maxWaitMs, PACE_DEFAULT.maxWaitMs, 1_000, 600_000)),
    queueMax: Math.round(paceNum(p.queueMax, PACE_DEFAULT.queueMax, 1, 5_000)),
    requeueMax: Math.round(paceNum(p.requeueMax, PACE_DEFAULT.requeueMax, 0, 10)),
    floor: Math.round(paceNum(p.floor, Math.min(PACE_DEFAULT.floor, perMinute), 1, perMinute)),
    maxInFlight: Math.round(paceNum(p.maxInFlight, PACE_DEFAULT.maxInFlight, 1, 20)),
    concurrencyHoldMs: Math.round(paceNum(p.concurrencyHoldMs, PACE_DEFAULT.concurrencyHoldMs, 1_000, 60_000)),
    slotMaxAgeMs: Math.round(paceNum(p.slotMaxAgeMs, PACE_DEFAULT.slotMaxAgeMs, 60_000, 7_200_000)),
  };
}

const paceWindowOf = (now) => Math.floor(now / 60_000) * 60_000;

// Moves the counter to the current clock minute. Each clean window that passed grows the effective budget by 2 up to
// perMinute; a window that a 429 closed does not grow it. A config change resets the budget to the new ceiling. A stored
// window start in the future means the clock went backwards (a step, or a forward jump that has since been undone), and
// waiting for that window's end would hold the gate for the size of the jump: a fresh window opens at once instead.
function paceSync(now, c) {
  if (pace.perMinute !== c.perMinute) {
    pace.perMinute = c.perMinute;
    pace.eff = c.perMinute;
    log({ event: 'pace_budget', budget: pace.eff, reason: 'config', perMinute: c.perMinute });
  }
  if (pace.eff === null) pace.eff = c.perMinute;
  const w = paceWindowOf(now);
  if (!pace.win) { pace.win = w; return; }
  if (pace.win > w) {
    log({ event: 'pace_clock_reset', window: stamp(pace.win), aheadMs: pace.win - now, used: pace.used });
    pace.win = w;
    pace.used = 0;
    pace.closedBy429 = false;
    pace.holdLogged = false;
    // A hold set before the step is measured against the old clock, so it is dropped with the old window: the fresh window
    // is open at once and only a new 429 closes it.
    pace.holdUntil = 0;
    return;
  }
  for (let guard = 0; now >= pace.win + 60_000 && guard < 1_440; guard++) {
    if (!pace.closedBy429) {
      const next = Math.min(c.perMinute, pace.eff + 2);
      if (next !== pace.eff) { pace.eff = next; log({ event: 'pace_budget', budget: pace.eff, reason: 'clean' }); }
    }
    pace.win += 60_000;
    pace.used = 0;
    pace.closedBy429 = false;
    pace.holdLogged = false;
  }
}

// When the drain should next run: the next window start plus the margin, or the end of a 429 hold when that comes first.
// Capped at one second, so switching the block off releases waiters promptly and no timer is ever near 2^31-1.
function paceNextWake(c, now) {
  let at = pace.win + 60_000 + c.marginMs;
  if (at <= now) at = now + 5;
  if (pace.holdUntil > now && pace.holdUntil < at) at = pace.holdUntil;
  return Math.min(Math.max(1, at - now), PACE_MAX_TIMER, 1_000);
}

function paceArm(c) {
  if (pace.timer || !pace.queue.length) return;
  pace.timer = setTimeout(paceDrain, paceNextWake(c, Date.now()));
}

function paceRelease(w) {
  clearTimeout(w.timer);
  w.timer = null;
  if (w.resolve) { const r = w.resolve; w.resolve = null; r(true); }
}

// ---- the in-flight cap: one slot per Go dispatch through serveGo ----
// A slot is taken after the gate grants a dispatch and given back exactly once, on every exit path: the response
// finished or the client left, the attempt failed, or its safety expiry fired. The release is idempotent (the slot
// carries `free`), so a double call can never lower the count twice, and every free wakes the queue for the next waiter.
function paceSlotTake(why) {
  const s = { at: Date.now(), free: false, timer: null, why };
  pace.slots.add(s);
  pace.inFlight++;
  if (pace.inFlight > pace.inFlightPeak) pace.inFlightPeak = pace.inFlight;
  // Safety expiry: a slot that outlived the longest a dispatch can take is released and logged, so no bug in one path can
  // hold a slot for good. Only a leak needs it, so its life is well above any real dispatch: at least slotMaxAgeMs
  // (20 min), and never below the non-stream first-byte timeout plus a minute of margin. A stream has no timeout of its
  // own, so a shorter life would free the slot under a live stream and let the cap stop binding.
  const c = cfg();
  const life = Math.round(Math.max((c.failover?.nonStreamMs ?? 300_000) + 60_000, paceCfg().slotMaxAgeMs ?? PACE_DEFAULT.slotMaxAgeMs));
  s.timer = setTimeout(() => {
    if (s.free) return;
    log({ event: 'pace_slot_expired', ageMs: Date.now() - s.at, why: s.why, inFlight: pace.inFlight });
    paceSlotFree(s, 'expired');
  }, Math.min(life, PACE_MAX_TIMER));
  return s;
}

function paceSlotFree(s, how) {
  if (!s || s.free) return;
  s.free = true;
  clearTimeout(s.timer);
  s.timer = null;
  pace.slots.delete(s);
  if (pace.inFlight > 0) pace.inFlight--;
  if (how !== 'end' && how !== 'expired') log({ event: 'pace_slot_free', how, inFlight: pace.inFlight });
  if (pace.queue.length) paceDrain();
}

// A concurrency 429 that still arrives (other clients share the Go key, so the cap cannot be exact) holds the gate for a
// moment and requeues the request at the head. It does not shrink the per-minute budget and does not count against
// requeueMax; the request's own maxWaitMs still bounds it. Retry-After is used when Go sends one, else concurrencyHoldMs.
const PACE_HOLD_MIN = 1_000;
function paceConcurrencyHold(retryAfter) {
  const c = paceCfg();
  if (!c.on) return;
  const now = Date.now();
  const ra = Number(retryAfter);
  // A Retry-After under a second is treated as Go's own guidance too, but never longer than concurrencyHoldMs: a
  // concurrency 429 means "too many streams at once", not "this minute is spent", so the hold stays short. Go sends
  // Retry-After in whole seconds, so a value it does send rounds up to 1000 ms anyway; the floor keeps a hold of 0 (or a
  // refused attempt that carries no usable Retry-After) from turning into a sub-second retry cycle against Go.
  const ms = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, c.concurrencyHoldMs) : c.concurrencyHoldMs;
  const until = now + Math.max(PACE_HOLD_MIN, ms);
  pace.holdUntil = Math.max(pace.holdUntil, until);
  log({ event: 'pace_concurrency_hold', holdMs: Math.round(until - now), inFlight: pace.inFlight });
}

// A dispatch that threw synchronously (a bad model URL, an illegal header) never reached Go, so its unit of budget goes
// back and the waiters get another look at it. The count can never go below 0.
function paceRefund(p) {
  if (!paceCfg().on) return;
  if (pace.used > 0) pace.used--;
  if (p && p.slot) { paceSlotFree(p.slot, 'refund'); p.slot = null; }
  if (pace.queue.length) paceDrain();
}

// Grants the budget to waiters in arrival order. Also runs from the one-second tick, so a fast drain never waits for it.
function paceDrain() {
  pace.timer = null;
  try {
    const c = paceCfg();
    const now = Date.now();
    if (!c.on) {
      // Switched off while requests wait: they leave in arrival order, dispatched now, none left behind.
      while (pace.queue.length) paceRelease(pace.queue.shift());
      return;
    }
    paceSync(now, c);
    // Both limits are checked: the window's budget and the in-flight cap. A waiter that is granted takes its slot here,
    // before the next waiter is looked at, so one drain tick can never grant more slots than Go can hold.
    while (pace.queue.length && pace.used < pace.eff && now >= pace.holdUntil && pace.inFlight < c.maxInFlight) {
      const w = pace.queue.shift();
      pace.used++;
      w.slot = paceSlotTake('queue');
      if (pace.used >= pace.eff && !pace.holdLogged) {
        pace.holdLogged = true;
        log({ event: 'pace_hold', window: stamp(pace.win), count: pace.used, reason: 'budget' });
      }
      paceRelease(w);
    }
    if (pace.queue.length) paceArm(c);
  } catch (e) {
    log({ event: 'pace_error', err: String(e.message).slice(0, 160) });
  }
}

// A lane's priority is written into its slot lock (lane-slots/slot-N.lock: laneId, priority). The x-cc-lane-id header
// names the lane, so a request of a high lane is found by scanning the locks (cached for 1 s).
const LANE_SLOT_DIR = process.env.DSWORKER_SLOT_DIR || path.join(os.homedir(), '.claude', 'state', 'lane-slots');
let laneHigh = { at: 0, ids: new Set() };
function laneIsHigh(req) {
  const id = req && req.headers ? req.headers['x-cc-lane-id'] : null;
  if (typeof id !== 'string' || !id) return false;
  const now = Date.now();
  if (now - laneHigh.at > 1000) {
    const ids = new Set();
    try {
      for (const n of fs.readdirSync(LANE_SLOT_DIR)) {
        if (!/^slot-\d+\.lock$/.test(n)) continue;
        try {
          const lock = JSON.parse(fs.readFileSync(path.join(LANE_SLOT_DIR, n), 'utf8'));
          if (lock && lock.priority === 'high' && lock.laneId) ids.add(String(lock.laneId));
        } catch { /* a lock being replaced */ }
      }
    } catch { /* no slot folder */ }
    laneHigh = { at: now, ids };
  }
  return laneHigh.ids.has(id);
}

// The gate for one dispatch. Resolves true when this attempt may be sent, false when it may not: the queue is full, the
// request's own maxWaitMs ran out, or the client left while it waited.
function paceAcquire(res, ctx) {
  const p = ctx.pace;
  const c = paceCfg();
  if (!c.on) { p.on = false; return Promise.resolve(true); }
  // A client that left between two attempts is caught here, so nothing is sent for it.
  if (res.destroyed) { p.dropped = true; return Promise.resolve(false); }
  const now = Date.now();
  paceSync(now, c);
  if (!pace.queue.length && now >= pace.holdUntil && pace.used < pace.eff && pace.inFlight < c.maxInFlight) {
    pace.used++;
    p.slot = paceSlotTake('gate');
    if (pace.used >= pace.eff && !pace.holdLogged) {
      pace.holdLogged = true;
      log({ event: 'pace_hold', window: stamp(pace.win), count: pace.used, reason: 'budget' });
    }
    return Promise.resolve(true);
  }
  if (pace.queue.length >= c.queueMax) { p.reason = 'pace_queue'; return Promise.resolve(false); }
  // The deadline is the request's own, counted from its arrival, so a requeue after a 429 never restarts or extends it.
  if (!p.deadline) p.deadline = p.arrival + c.maxWaitMs;
  const left = p.deadline - now;
  if (left <= 0) { p.reason = 'pace_timeout'; return Promise.resolve(false); }
  return new Promise((resolve) => {
    const w = { timer: null, slot: null };
    // A grant hands its slot over through this wrapper, so the caller always knows which slot to free.
    w.resolve = (v) => { p.slot = w.slot; w.slot = null; resolve(v); };
    const leave = (why) => {
      const i = pace.queue.indexOf(w);
      if (i < 0) return;
      pace.queue.splice(i, 1);
      clearTimeout(w.timer);
      w.timer = null;
      w.resolve = null;
      if (why === 'close') p.dropped = true;
      else p.reason = 'pace_timeout';
      resolve(false);
    };
    // The deadline is the request's own, so a requeue after a 429 never restarts or extends its wait.
    w.timer = setTimeout(() => leave('timeout'), Math.min(left, PACE_MAX_TIMER));
    // A request that met a 429 goes back to the head of the queue, ahead of work that arrived after it.
    // A request of a lane whose slot lock says priority high goes ahead of every normal waiter, behind earlier high ones.
    w.high = !!p.high;
    if (p.priority) pace.queue.unshift(w);
    else if (w.high) {
      let at = 0;
      while (at < pace.queue.length && (pace.queue[at].high || pace.queue[at].retried)) at++;
      pace.queue.splice(at, 0, w);
    } else pace.queue.push(w);
    if (p.priority) w.retried = true;
    p.priority = false;
    p.waited = true;
    p.closeHook = () => leave('close');
    paceArm(c);
  });
}

// A 429 that is a concurrency limit or a rate limit, read from the real bodies in router.log and usage-2026-11.jsonl:
// "Your workspace has reached the concurrency limit for this model (current limit: 20)..." and "Rate limit exceeded.
// Please try again later." The usage limit ("OpenCode Go usage limit reached (monthly, ...)") and any 429 whose
// Retry-After is 60 s or more keep today's answer and today's long cooldown. 'concurrency' and 'rate' pick the handling:
// the concurrency kind is a stream count and gets a short hold, the per-minute kind closes the minute.
function paceTransient(msg, retryAfter) {
  const ra = Number(retryAfter);
  if (Number.isFinite(ra) && ra >= 60) return null;
  if (/usage limit reached/i.test(msg)) return null;
  if (/concurrency limit/i.test(msg)) return 'concurrency';
  return /rate limit exceeded/i.test(msg) ? 'rate' : null;
}

// Closes the gate for the rest of this clock minute: nothing is dispatched before the next window start plus the margin,
// or the end of the Retry-After when that is later. Once per window the effective budget drops to 80% of what this window
// had already counted, never below the floor and never above what it was.
function paceAbsorb(retryAfter) {
  const c = paceCfg();
  if (!c.on) return;
  const now = Date.now();
  paceSync(now, c);
  const counted = pace.used;
  pace.used = pace.eff;
  let until = pace.win + 60_000 + c.marginMs;
  const ra = Number(retryAfter);
  if (Number.isFinite(ra) && ra > 0) until = Math.max(until, now + Math.min(ra * 1000, 600_000));
  pace.holdUntil = Math.max(pace.holdUntil, until);
  if (pace.closedBy429) return;
  pace.closedBy429 = true;
  const next = Math.min(pace.eff, Math.max(c.floor, Math.floor(0.8 * counted)));
  if (next !== pace.eff) { pace.eff = next; log({ event: 'pace_budget', budget: next, reason: '429', counted }); }
  if (!pace.holdLogged) {
    pace.holdLogged = true;
    log({ event: 'pace_hold', window: stamp(pace.win), count: counted, reason: '429' });
  }
}

// The soonest pool cooldown still running: { left, reason }, or null when no pool key is cooling.
function poolCooldown() {
  const now = Date.now();
  let best = null;
  for (const key of cfg().route?.pool || []) {
    const cd = cooldown.get(key);
    if (!cd || cd.until <= now) continue;
    const left = cd.until - now;
    if (!best || left < best.left) best = { left, reason: cd.reason };
  }
  return best;
}

// The ms left of the soonest pool cooldown, or 0 when no pool key is cooling.
function poolCooldownLeft() {
  return poolCooldown()?.left ?? 0;
}

// A wait that ends early when the client leaves. Resolves true when the client is gone.
function paceSleep(ms, res) {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve(true);
    const onClose = () => { clearTimeout(t); resolve(true); };
    const t = setTimeout(() => { res.off('close', onClose); resolve(false); }, Math.min(ms, PACE_MAX_TIMER));
    res.once('close', onClose);
  });
}

function pacingHealth() {
  const c = paceCfg();
  if (!c.on) return { enabled: false, perMinute: null, effective: null, usedThisWindow: 0, waiting: pace.queue.length, windowEndsInMs: 0, closeListeners: pace.listeners };
  const now = Date.now();
  paceSync(now, c);
  return {
    enabled: true,
    perMinute: c.perMinute,
    effective: pace.eff,
    usedThisWindow: pace.used,
    waiting: pace.queue.length,
    windowEndsInMs: Math.max(0, pace.win + 60_000 + c.marginMs - now),
    closeListeners: pace.listeners,
    inFlight: pace.inFlight,
    inFlightPeak: pace.inFlightPeak,
    maxInFlight: c.maxInFlight,
  };
}

// One close listener per request, added by the handler before the first dispatch. Every waiting state installs its own
// hook on ctx.pace here, so a request that requeues after a 429 never stacks a listener.
function paceOnClose(res, ctx) {
  pace.listeners++;
  res.on('close', () => {
    pace.listeners--;
    const h = ctx.pace?.closeHook;
    if (ctx.pace) ctx.pace.closeHook = null;
    if (h) h();
  });
}

// The dsworker lane a request belongs to, or null. A lane request never reaches Anthropic (see the handler).
function laneOf(req) {
  const name = req.headers['x-cc-lane'];
  return typeof name === 'string' && (cfg().route?.lanes || ['dsworker']).includes(name) ? name : null;
}

// Answers a lane request with an error. The status tells Claude Code whether to retry (429, 5xx) or stop (400).
function laneError(res, status, reason, detail, done) {
  sendError(res, status, `router: dsworker lane refused (${reason})${detail ? `: ${detail}` : ''}. Lane requests never fall back to Anthropic.`);
  done(status, { route: 'blocked', reason, ...(detail ? { goErr: detail } : {}) });
}

// failover.subagentFallback, for a non-lane request that carries an agent id (an Agent-tool subagent or its helper
// call). always: fall back to Anthropic on any Go failure, the behaviour before this switch existed, and the default
// when the key is missing. outageOnly: fall back only on a long outage, and answer a retryable error for a short
// DeepSeek blip so Claude Code retries on DeepSeek after the cooldown. never: answer a retryable error for every
// Go failure. The main loop, lane requests and every passthrough rule are untouched by all three.
function subagentFallbackPolicy() {
  const v = cfg().failover?.subagentFallback;
  return v === 'outageOnly' || v === 'never' ? v : 'always';
}

// outageOnly: whether a Go failure reason keeps the fallback to Anthropic. True means a long outage (a quota stop or a
// configuration fault) and the request goes to Claude as it does today. False means a short blip and the request gets a
// retryable error instead. Anything this list has never seen keeps the fallback, so a new failure mode cannot strand a
// subagent. The reason is either a cooldown reason (ttfb, network, stream_error, ...) or serveGo's ctx.fallbackReason
// (`go_ttfb`, `go_network`, `go_<status>`, `no_key`).
function fallbackOnOutage(reason) {
  if (!reason) return true;
  const r = reason.startsWith('go_') ? reason.slice(3) : reason;
  if (r === 'no_key' || r === 'auth' || r === 'rate_limited' || r === 'no_funds' || r === 'model_gone') return true;
  if (r === 'ttfb' || r === 'network' || r === 'stream_error' || r === 'mid_stream' || r === 'stream_closed' || r === 'server') return false;
  if (/^\d+$/.test(r)) {
    const s = Number(r);
    if ([401, 402, 403, 404, 410, 429].includes(s)) return true; // a quota stop or a configuration fault
    if (s === 408 || s >= 500) return false; // a short blip
    return true; // any other 4xx from Go: unchanged, the request falls back
  }
  return true;
}

// failover.pacing: a request the gate could not dispatch is the same short blip as a cooling pool, so under outageOnly
// and never it gets a retryable error rather than moving to Claude.
function paceShortBlip(reason) {
  return reason === 'pace_timeout' || reason === 'pace_queue';
}

// The status a retryable error carries. Claude Code retries 408, 429 and 5xx, so anything else becomes a 502.
function retryStatus(status) {
  const s = Number(status) || 502;
  return s === 408 || s === 429 || s >= 500 ? s : 502;
}

// Answers a subagent request with a retryable error, the way laneError does for a lane worker, so Claude Code retries
// it on DeepSeek instead of the request moving to Anthropic. Its own route value ("retry") keeps these rows apart from
// `blocked` (lane) and `fallback` (Anthropic) in usage-*.jsonl.
function retryError(res, status, reason, detail, done) {
  sendError(res, status, `router: DeepSeek is briefly unavailable (${reason})${detail ? `: ${detail}` : ''}. Retry; this request stays on DeepSeek.`);
  done(status, { route: 'retry', reason, ...(detail ? { goErr: detail } : {}) });
}

// Returns { kind: 'anthropic', reason } or { kind: 'go', key, model }.
function decide(req, body) {
  const c = cfg();
  const r = c.route || {};
  const model = typeof body.model === 'string' ? body.model : '';
  if ((c.mode || 'route') === 'passthrough') return { kind: 'anthropic', reason: 'mode_passthrough' };
  const agentId = req.headers['x-claude-code-agent-id'];
  // The lane: a headless Claude Code process that a leader session starts from a shell (dsworker), because that session's own Agent
  // tool cannot reach this router. Its main thread is the worker, so all of its requests are worker traffic.
  const laneName = req.headers['x-cc-lane'];
  const lane = typeof laneName === 'string' && (r.lanes || ['dsworker']).includes(laneName);
  if (!agentId && !lane) return { kind: 'anthropic', reason: 'main' };
  const klass = req.headers['x-claude-code-request-class'];
  // A helper call a worker triggers through Claude Code's own tools (WebFetch summarising a page) is plain text in, text out, so
  // it can run on a Go model. A call that carries a tool stays on Anthropic: web search is a tool Anthropic runs itself.
  const helper = r.helperCallsToGo === true && klass === 'auxiliary' && !(Array.isArray(body.tools) && body.tools.length) && !body.output_config?.format;
  // Server tools (web search) run on Anthropic's side only; a lane worker's own requests carry none of the class headers a subagent's do.
  if (lane && Array.isArray(body.tools) && body.tools.some((t) => t && typeof t.type === 'string' && t.type !== 'custom')) return { kind: 'anthropic', reason: 'lane_server_tool', lane: laneName };
  if (klass && !helper && !lane && (r.passthroughClasses || ['main', 'compaction', 'auxiliary']).includes(klass)) return { kind: 'anthropic', reason: `class_${klass}`, ...(lane ? { lane: laneName } : {}) };
  const type = req.headers['x-claude-code-agent-type'];
  if (type && (r.passthroughAgentTypes || []).includes(type)) return { kind: 'anthropic', reason: `agent_${type}` };
  // A subagent page-summary helper call carries the main-loop model name, which can be claude-fable-5-2 or claude-opus-*,
  // so the model checks below must not apply to helper calls (2026-11-24).
  if (!helper && matches(r.neverRoute || ['claude-opus-*', 'claude-fable-*'], model)) return { kind: 'anthropic', reason: 'never_route_model' };
  if (!helper && !matches(r.routeModels || ['claude-haiku-*', 'claude-sonnet-*'], model)) return { kind: 'anthropic', reason: 'model_not_routed' };
  // Claude Code reports every custom agent as type "custom", so a worker that must stay on Claude carries a marker line
  // in its own prompt instead (claude/agents/claude-worker.md).
  if (r.passthroughMarkers?.length) {
    const sys = typeof body.system === 'string' ? body.system : JSON.stringify(body.system || '');
    if (r.passthroughMarkers.some((m) => sys.includes(m))) return { kind: 'anthropic', reason: 'marker' };
  }
  const now = Date.now();
  for (const key of r.pool || []) {
    const m = c.models?.[key];
    if (!m) continue;
    const cd = cooldown.get(key);
    if (cd && cd.until > now) continue;
    return { kind: 'go', key, model: m, helper, ...(lane ? { lane: laneName } : {}) };
  }
  // The pool is cooling. Under outageOnly and never this is a short blip, so a subagent request is answered with a
  // retryable error below instead of moving to Anthropic. The cooldown's own reason decides: a quota stop or a
  // configuration fault still falls back to Anthropic under outageOnly.
  const cooled = (r.pool || []).map((k) => cooldown.get(k)).find((cd) => cd && cd.until > now)?.reason ?? 'pool_unavailable';
  return { kind: 'anthropic', reason: 'pool_unavailable', cooled, ...(lane ? { lane: laneName } : {}) };
}

// Body for a Go model served on its Anthropic-format API (models.<key>.api is "anthropic", the default).
function goBody(body, m) {
  const b = prepare(body, m.id, { stripCache: false });
  delete b.metadata; // carries the account and device ids
  if (m.thinking) {
    b.thinking = { ...m.thinking };
    const floor = (m.thinking.budget_tokens || 0) + (m.answerTokens ?? 8192);
    b.max_tokens = Math.min(m.maxOutputTokens ?? 128000, Math.max(b.max_tokens || 0, floor));
  } else {
    delete b.thinking;
  }
  simplifyCacheControl(b);
  return b;
}

// Body for a Go model served on its OpenAI chat API (models.<key>.api is "openai"). reasoningEffort goes here:
// the Anthropic-format API ignores it, and its thinking budget does not change how hard a model reasons.
function chatBody(body, m, helper) {
  const b = prepare(body, m.id, { stripCache: true });
  if (m.maxOutputTokens) b.max_tokens = Math.min(b.max_tokens || m.maxOutputTokens, m.maxOutputTokens);
  // A helper call (summarising a fetched page) does not need the model's deepest reasoning.
  return toOpenAI(b, { reasoningEffort: helper ? (m.helperReasoningEffort ?? 'low') : m.reasoningEffort });
}

// Sends the request to Go, once. Resolves true when Go answered (or the client left), false when the caller
// should send the original request to Anthropic instead. After the first byte there is no way back, so a
// stream that breaks then is cut off and Claude Code retries it. The dispatch is the https.request call
// below: tim.dispatch is stamped there, and tim.ttfbMs / firstReasoningMs / firstTextMs are measured from it.
function serveGoOnce(req, res, body, d, ctx, tim) {
  return new Promise((resolveP) => {
    const c = cfg();
    const m = d.model;
    const p = c.providers?.[m.provider];
    const openai = m.api === 'openai';
    let key;
    try {
      if (!p) throw new Error(`provider ${m.provider} is not configured`);
      key = providerKey(m.provider);
    } catch (e) {
      ctx.fallbackReason = 'no_key';
      ctx.fallbackErr = e.message;
      return resolveP(false);
    }
    const stream = !!body.stream;
    const payload = Buffer.from(JSON.stringify(openai ? chatBody(body, m, d.helper) : goBody(body, m)));
    const u = new URL(m.url || `${p.url}${openai ? '/chat/completions' : '/messages'}`);
    const headers = {
      'content-type': 'application/json',
      accept: stream ? 'text/event-stream' : 'application/json',
      'accept-encoding': 'identity',
      'content-length': String(payload.length),
      'user-agent': req.headers['user-agent'] || USER_AGENT,
      'x-opencode-session': String(req.headers['x-claude-code-agent-id'] || req.headers['x-cc-lane-id'] || req.headers['x-claude-code-session-id'] || 'lane'),
      ...(openai ? { authorization: `Bearer ${key}` } : { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    };
    const shortCooldown = c.failover?.cooldownMs?.default ?? 30_000;
    let committed = false;
    let over = false;
    let timer = null;
    let up = null;
    // The close listeners an attempt needs are taken off again when it settles, so a request that requeues after a 429
    // leaves no listener behind and the response never piles them up.
    const closeHooks = [];
    const onClose = (fn) => { closeHooks.push(fn); res.on('close', fn); };
    const settle = (v) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      while (closeHooks.length) res.off('close', closeHooks.pop());
      resolveP(v);
    };
    timer = setTimeout(() => {
      if (committed) return;
      ctx.fallbackReason = 'go_ttfb';
      ttfbTimedOut(d.key, shortCooldown);
      up.destroy();
      settle(false);
    }, stream ? (c.failover?.ttfbMs ?? 90_000) : (c.failover?.nonStreamMs ?? 300_000));

    if (tim) tim.dispatch = Date.now();
    up = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'POST', headers, agent: keepAlive }, (ur) => {
      if (over) { ur.resume(); return; }
      // The Go response headers arrived, for any status. A first-byte timeout or a network error never gets here, so it
      // stays null.
      if (tim && tim.ttfbMs === null) tim.ttfbMs = Date.now() - tim.dispatch;
      if (ur.statusCode >= 400) {
        let text = '';
        ur.setEncoding('utf8');
        ur.on('data', (x) => { if (text.length < 4000) text += x; });
        ur.on('end', () => {
          const msg = upstreamMessage(text);
          const paceCtx = ctx.pace;
          // failover.pacing rule 2: a concurrency or rate-limit 429 is absorbed by the gate. It never cools the pool and
          // never reaches the client; the caller requeues it. The usage limit, and any 429 with Retry-After 60 s or more,
          // is not transient and keeps today's cooldown and today's answer.
          const kind = paceCtx && paceCtx.on && ur.statusCode === 429 ? paceTransient(msg, ur.headers['retry-after']) : null;
          if (kind) {
            paceCtx.absorbed = kind;
            paceCtx.retryAfter = ur.headers['retry-after'];
          } else {
            const cls = classify(ur.statusCode, ur.headers['retry-after']);
            if (cls.ms) coolDown(d.key, cls.ms, cls.reason);
          }
          ctx.fallbackReason = `go_${ur.statusCode}`;
          ctx.fallbackStatus = ur.statusCode;
          ctx.fallbackErr = msg.slice(0, 200);
          settle(false);
        });
        return;
      }

      committed = true;
      clearTimeout(timer);
      let tap = null;
      let clientGone = false;
      let closed = false;
      const finishGo = (status, extra) => {
        if (closed) return;
        closed = true;
        ctx.done(status, { model: d.key, ...(d.helper ? { helper: true } : {}), ...(tap ? tap.fields() : {}), ...extra });
        settle(true);
      };
      onClose(() => {
        if (res.writableFinished) return;
        clientGone = true;
        up.destroy();
        finishGo(499, { reason: 'client_closed' });
      });

      if (openai) {
        // firstReasoningMs is the first reasoning delta (reasoning_content or reasoning); the router drops the text and
        // keeps only the time. firstTextMs is the first content or tool-call delta; a non-stream reply has neither.
        const onFirst = () => { if (tim && tim.firstTextMs === null) tim.firstTextMs = Date.now() - tim.dispatch; };
        const onReasoning = () => { if (tim && tim.firstReasoningMs === null) tim.firstReasoningMs = Date.now() - tim.dispatch; };
        replyFromChat(ur, stream, body.model, res, `go/${d.key}`, onFirst, onReasoning).then(
          (info) => finishGo(ur.statusCode, { ...info, upModel: m.id }),
          (e) => {
            if (clientGone) return;
            coolDown(d.key, shortCooldown, 'stream_error');
            res.destroy();
            finishGo(502, { reason: 'stream_error', err: String(e.message).slice(0, 160) });
          },
        );
        return;
      }

      tap = new UsageTap(stream);
      const h = { ...ur.headers };
      for (const k of ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'set-cookie']) delete h[k];
      h['x-claude-router'] = `go/${d.key}`;
      res.writeHead(ur.statusCode, h);
      let ended = false;
      ur.on('data', (x) => tap.write(x));
      ur.pipe(res, { end: false });
      ur.on('end', () => {
        ended = true;
        tap.finish();
        if (clientGone) return;
        if (tap.complete) {
          res.end();
          finishGo(ur.statusCode, {});
        } else {
          coolDown(d.key, shortCooldown, 'mid_stream');
          res.destroy();
          finishGo(502, { reason: 'mid_stream' });
        }
      });
      const broke = (reason) => {
        if (clientGone || closed) return;
        tap.finish();
        coolDown(d.key, shortCooldown, reason);
        res.destroy();
        finishGo(502, { reason });
      };
      ur.on('error', () => broke('stream_error'));
      ur.on('close', () => { if (!ended) broke('stream_closed'); });
    });
    up.on('error', (e) => {
      if (over || committed) return;
      ctx.fallbackReason = 'go_network';
      ctx.fallbackErr = e.message;
      coolDown(d.key, shortCooldown, 'network');
      settle(false);
    });
    // A client that gives up before Go answers stops the Go request too.
    onClose(() => {
      if (res.writableFinished || committed || over) return;
      up.destroy();
      ctx.done(499, { reason: 'client_closed' });
      settle(true);
    });
    up.end(payload);
  });
}

// Waits out a short pool cooldown once per request, and refuses the request when the cooldown is longer than
// holdCooldownMs or a second one follows the one hold. Resolves 'go' to dispatch, 'refused' when the request got today's
// refusal instead (ctx.fallbackReason is set) and 'closed' when the client left. A cooldown that is already over at the
// next look falls through, so a 401 followed by a shorter ttfb cooldown can never re-arm the wait.
async function pacePoolHold(res, ctx) {
  const p = ctx.pace;
  const cd = poolCooldown();
  if (!cd) return 'go';
  if (!p.held && cd.left <= paceCfg().holdCooldownMs) {
    p.held = true;
    const gone = await paceSleep(cd.left + 20, res);
    if (gone) return 'closed';
    log({ event: 'pace_hold', window: stamp(paceWindowOf(Date.now())), count: 0, reason: 'cooldown', waitMs: Math.round(cd.left) });
    if (!poolCooldown()) return res.destroyed ? 'closed' : 'go';
  }
  ctx.fallbackStatus = 503;
  ctx.fallbackReason = 'pool_unavailable';
  ctx.fallbackErr = `pacing: the pool is cooling for ${Math.round(cd.left / 1000)} s (${cd.reason || 'pool'}) while this request waited`;
  return 'refused';
}

// Sends the request to Go under failover.pacing, and is exactly serveGoOnce with the block off (ctx.pace stays null, so
// the usage row gains no field and no decision changes). With the block on: every attempt waits at the minute gate; a
// concurrency or rate-limit 429 is absorbed, closes the gate and puts the request back at the head of the queue (at most
// requeueMax times, then today's refusal); a refusal by the gate is answered as a request that could not reach Go.
async function serveGo(req, res, body, d, ctx, tim) {
  const c0 = paceCfg();
  if (!c0.on) { ctx.pace = null; return serveGoOnce(req, res, body, d, ctx, tim); }
  const p = {
    on: true, arrival: ctx.arrival ?? Date.now(), firstWaitAt: Date.now(), attempts: 0, r429: 0, gateMs: 0, waited: false,
    priority: false, dropped: false, reason: null, deadline: 0, closeHook: null, absorbed: false, retryAfter: null, held: false,
    slot: null, high: laneIsHigh(req),
  };
  ctx.pace = p;
  let requeues = 0;
  try {
    for (;;) {
      if (!paceCfg().on) {
        // Switched off between attempts: the request finishes as the base would, with what it already spent recorded.
        return serveGoOnce(req, res, body, d, ctx, tim);
      }
      // A pool cooldown that started while this request waited at the gate (a 401 or a quota stop from another request, a
      // first-byte timeout): decide() ran at arrival, when the pool was healthy, so the decision is re-made before every
      // dispatch, with the same rule 4 that a request arriving inside a cooldown gets. Nothing is dispatched into a
      // cooling pool. Called on both sides of the gate, because the cooldown can start while the request sits in it.
      const held = await pacePoolHold(res, ctx);
      if (held === 'refused' || held === 'closed') {
        if (held === 'closed') { ctx.done(499, { reason: 'client_closed' }); return true; }
        return false;
      }
      const granted = await paceAcquire(res, ctx);
      if (!granted) {
        // The client left while it waited: nothing was sent for it, so the row says so and the handler answers nobody.
        if (p.dropped) { ctx.done(499, { reason: 'client_closed' }); return true; }
        // Nothing was sent. The row says why, and carries no error text from an earlier attempt. A full queue and an
        // expired wait are different refusals and say so.
        ctx.fallbackStatus = 503;
        ctx.fallbackReason = p.reason || 'pace_timeout';
        ctx.fallbackErr = p.reason === 'pace_queue'
          ? `pacing: the queue is full (${paceCfg().queueMax} requests already waiting) and this request was refused rather than queued`
          : 'pacing: the per-minute gate did not open before this request\'s wait ran out';
        return false;
      }
      // The gate granted this dispatch and with it a slot, then a cooldown started before the dispatch: give both back
      // and let the loop's own cooldown rule decide, rather than dispatching into a cooling pool.
      const late = await pacePoolHold(res, ctx);
      if (late === 'refused' || late === 'closed') {
        paceRefund(p);
        if (late === 'closed') { ctx.done(499, { reason: 'client_closed' }); return true; }
        return false;
      }
      p.closeHook = null;
      if (p.waited) p.gateMs = Date.now() - p.firstWaitAt;
      // Counted before the dispatch, because the usage row is written inside it (at Go's answer, or when the client leaves).
      p.attempts++;
      let ok;
      try {
        ok = await serveGoOnce(req, res, body, d, ctx, tim);
      } catch (e) {
        // A synchronous throw while dispatching (a bad model URL, an illegal header) never reached Go: give the budget and
        // the slot back, and let the handler answer as it does today, so no waiter and no counter is stranded.
        paceRefund(p);
        throw e;
      }
      // This attempt is over, whatever its result: its slot goes back before anything else is decided, so a requeue
      // waits for a free slot exactly like a first attempt does.
      paceSlotFree(p.slot, ok ? 'end' : 'failed');
      p.slot = null;
      if (ok || !p.absorbed) return ok;
      // The 429 was a concurrency or rate limit. Both are absorbed and requeued, but they are different limiter kinds:
      // a concurrency 429 is a stream count, so the gate holds for a moment and the per-minute budget is untouched and
      // the attempt is not counted against requeueMax; a rate-limit 429 closes this minute exactly as before.
      const kind = p.absorbed;
      p.r429++;
      p.absorbed = false;
      if (kind === 'concurrency') {
        paceConcurrencyHold(p.retryAfter);
        log({ event: 'pace_requeue', model: d.key, kind, holdMs: Math.max(0, pace.holdUntil - Date.now()), waitUntil: stamp(pace.holdUntil) });
      } else {
        requeues++;
        paceAbsorb(p.retryAfter);
        if (requeues > paceCfg().requeueMax) {
          // requeueMax reached: today's answer, which for a 429 is go_429 with Go's own text.
          return false;
        }
        log({ event: 'pace_requeue', model: d.key, kind, attempt: requeues, waitUntil: stamp(pace.holdUntil) });
      }
      p.retryAfter = null;
      // The absorbed attempt set ctx.fallbackStatus 429 and its own error text. Neither may survive into the next attempt:
      // a requeued request that then times out on first byte must say go_ttfb and carry no stale 429 text in its body or
      // its row. Reason, status and error text are all cleared, and the next attempt writes its own.
      ctx.fallbackReason = null;
      ctx.fallbackStatus = null;
      ctx.fallbackErr = null;
      p.priority = true;
      p.held = false; // a new attempt gets its own one cooldown hold
      // A concurrency requeue is bounded by the request's own maxWaitMs, never by a retry count: the next turn of the
      // loop checks the deadline, and a request whose wait is spent is refused there like any other.
      if (Date.now() >= (p.deadline || p.arrival + paceCfg().maxWaitMs)) {
        ctx.fallbackStatus = 503;
        ctx.fallbackReason = 'pace_timeout';
        ctx.fallbackErr = 'pacing: the per-minute gate did not open before this request\'s wait ran out';
        return false;
      }
    }
  } finally {
    // Every exit from this function passes here once: the slot is given back even on a path that threw, so in-flight can
    // never be left above zero. The slot free is idempotent, so the paths above that already freed it are not counted twice.
    paceSlotFree(p.slot, 'exit');
    p.slot = null;
  }
}

// The three timing fields of a request that was dispatched to Go, written in the same usage row as `ms` (arrival to
// completion). ttfbMs is dispatch to Go's response headers, for any status, null when no headers arrived. firstReasoningMs
// is dispatch to the first reasoning delta of a stream, null when none. firstTextMs is dispatch to the first content or
// tool-call delta, null when none or not a stream. A request that never reached Go carries no tim and adds nothing.
function goTiming(tim) {
  if (!tim || !tim.dispatch) return {};
  return { ttfbMs: tim.ttfbMs, firstReasoningMs: tim.firstReasoningMs, firstTextMs: tim.firstTextMs };
}

// Neither backend counts tokens the Anthropic way; Claude Code only needs an estimate here.
function countTokens(body, res, done) {
  const n = Math.ceil(JSON.stringify([body.system, body.messages, body.tools]).length / 4);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ input_tokens: n }));
  done(200);
}

function shape(body, req) {
  const tools = body.tools || [];
  return {
    keys: Object.keys(body),
    tools: tools.length,
    deferred: tools.filter((t) => t.defer_loading).length,
    betas: req.headers['anthropic-beta'] || '',
    sessionHeader: !!req.headers['x-claude-code-session-id'],
    xcc: Object.keys(req.headers).filter((h) => h.startsWith('x-claude-code-')), // names only, never values
    serverTools: tools.filter((t) => !t.input_schema).map((t) => t.type || t.name), // tools Anthropic runs itself, such as web search
  };
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const url = new URL(req.url, 'http://router');

  if (url.pathname === '/router/health') {
    const c = cfg();
    const now = Date.now();
    const models = {};
    for (const k of Object.keys(c.models || {})) {
      const cd = cooldown.get(k);
      models[k] = { cooldownS: Math.max(0, Math.round(((cd?.until || 0) - now) / 1000)), reason: cd && cd.until > now ? cd.reason : null };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, version: 2, pid: process.pid, mode: c.mode || 'route', uptimeS: Math.round(process.uptime()), aliases: c.aliases, models, pacing: pacingHealth() }));
  }

  const isMessages = req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens');
  let body = null;
  let legacy = { kind: 'anthropic' };
  if (isMessages) {
    try { body = JSON.parse(raw.toString('utf8')); } catch {}
    if (body) {
      try { legacy = resolve(body.model || ''); } catch {}
    }
  }

  let decision = { kind: 'anthropic', reason: !isMessages ? 'other' : body ? 'count_tokens' : 'unparsable' };
  if (legacy.kind !== 'anthropic') {
    decision = { kind: legacy.kind, reason: 'explicit' };
  } else if (body && url.pathname === '/v1/messages') {
    try {
      decision = decide(req, body);
    } catch (e) {
      decision = { kind: 'anthropic', reason: 'decide_error' };
      log({ event: 'decide_error', err: e.message });
    }
    // failover.pacing rule 4: when the pool is cooling for a short cooldown, a request waits for the end of it instead of
    // getting 503 pool_unavailable, then goes through the gate. A longer cooldown (quota, auth, the usage limit of hours)
    // is refused at once, as today. At most one hold, so a hold can never loop.
    if (decision.reason === 'pool_unavailable') {
      const pc = paceCfg();
      const left = pc.on ? poolCooldownLeft() : 0;
      if (left > 0 && left <= pc.holdCooldownMs) {
        const gone = await paceSleep(left + 20, res);
        if (gone) return;
        try {
          decision = decide(req, body);
        } catch (e) {
          decision = { kind: 'anthropic', reason: 'decide_error' };
          log({ event: 'decide_error', err: e.message });
        }
        log({ event: 'pace_hold', window: stamp(paceWindowOf(Date.now())), count: 0, reason: 'cooldown', waitMs: Math.round(left) });
      }
    }
  }

  // A dsworker lane request never reaches Anthropic. Its token count is answered here, as it is for Go; anything else that
  // would have gone to Anthropic is refused with an error.
  const lane = laneOf(req);
  if (lane && decision.kind === 'anthropic') {
    decision = isMessages && body && url.pathname.endsWith('/count_tokens') ? { kind: 'local', reason: 'count_tokens', lane } : { kind: 'blocked', reason: decision.reason, lane };
  }

  // A non-lane request with an agent id is an Agent-tool subagent or its helper call. A cooling pool is a short blip,
  // so under outageOnly and never it is answered with a retryable error (route "retry") instead of moving to Claude.
  // A quota stop or a configuration fault still falls back to Anthropic under outageOnly.
  const policy = subagentFallbackPolicy();
  if (policy !== 'always' && isMessages && !lane && decision.reason === 'pool_unavailable' && !(policy === 'outageOnly' && fallbackOnOutage(decision.cooled))) {
    decision = { kind: 'retry', reason: 'pool_unavailable', detail: decision.cooled };
  }

  const ctx = { fallbackReason: null, fallbackErr: null, done: null, tim: null, pace: null, arrival: t0 };
  let finished = false;
  ctx.done = (status, extra = {}) => {
    if (finished) return;
    finished = true;
    if (!isMessages) {
      if (status >= 400) log({ event: 'request', path: url.pathname, method: req.method, status, ms: Date.now() - t0 });
      return;
    }
    const rec = {
      path: url.pathname,
      class: req.headers['x-claude-code-request-class'] || null,
      agent: req.headers['x-claude-code-agent-id'] ? String(req.headers['x-claude-code-agent-id']).slice(0, 8) : decision.lane ? `lane:${String(req.headers['x-cc-lane-id'] || '').slice(0, 24)}` : null,
      ...(decision.lane ? { lane: decision.lane } : {}),
      type: req.headers['x-claude-code-agent-type'] || null,
      reqModel: body?.model ?? null,
      route: decision.kind,
      reason: decision.reason ?? null,
      status,
      ms: Date.now() - t0,
      stream: body?.stream ?? null,
      ...goTiming(ctx.tim),
      // failover.pacing rule 5: only a request that went through the gate carries these, and the base's own names and
      // values are untouched. gateMs is arrival to dispatch, 0 when the request never waited.
      ...(ctx.pace ? { gateMs: ctx.pace.gateMs, attempts: ctx.pace.attempts, r429: ctx.pace.r429 } : {}),
      ...(cfg().logShapes && body ? shape(body, req) : {}),
      ...extra,
    };
    usageLog(rec);
    if (status >= 400 || rec.route === 'fallback') log({ event: 'request', route: rec.route, reason: rec.reason, status, reqModel: rec.reqModel, err: rec.goErr || rec.err });
  };
  const done = ctx.done;

  // Debug aid: keep the last routed Claude Code request body (prompt content only, never headers) for replaying.
  if (decision.kind !== 'anthropic' && cfg().captureFile && req.headers['x-claude-code-session-id'] && !url.pathname.endsWith('/count_tokens')) {
    fs.writeFile(cfg().captureFile, raw, () => {});
  }

  // Debug aid: keep the first main-session request of a run, to see what fills the prompt prefix. Prompt content, local only.
  if (cfg().captureMainFile && decision.reason === 'main' && req.headers['x-claude-code-request-class'] === 'main' && !fs.existsSync(cfg().captureMainFile)) {
    fs.writeFile(cfg().captureMainFile, raw, () => {});
  }

  try {
    if (decision.kind === 'anthropic') return passthrough(req, res, raw, done);
    if (decision.kind === 'blocked') return laneError(res, !isMessages ? 404 : decision.reason === 'pool_unavailable' ? 503 : 400, decision.reason, '', done);
    if (decision.kind === 'retry') return retryError(res, 503, decision.reason, decision.detail, done);
    if (decision.kind === 'go') {
      // Only a request that is dispatched to Go gets a row timing; a go decision that is refused before serveGo does not.
      ctx.tim = { dispatch: 0, ttfbMs: null, firstReasoningMs: null, firstTextMs: null };
      // failover.pacing: one close listener per request. It reaches whichever wait is in progress (the gate or a cooldown
      // hold), so a request that requeues after a 429 never adds a second one.
      if (cfg().pacing?.enabled === true) paceOnClose(res, ctx);
      if (await serveGo(req, res, body, decision, ctx, ctx.tim)) return;
      if (decision.lane) return laneError(res, ctx.fallbackStatus || 502, ctx.fallbackReason, ctx.fallbackErr, done);
      // A short DeepSeek blip must not reach Claude: answer a retryable error and let Claude Code retry on DeepSeek.
      // A long outage, or policy "always", falls back to Anthropic exactly as before.
      if (policy !== 'always' && (paceShortBlip(ctx.fallbackReason) || !(policy === 'outageOnly' && fallbackOnOutage(ctx.fallbackReason)))) {
        return retryError(res, retryStatus(ctx.fallbackStatus), ctx.fallbackReason, ctx.fallbackErr, done);
      }
      return passthrough(req, res, raw, (status, extra) => done(status, { route: 'fallback', reason: ctx.fallbackReason, goErr: ctx.fallbackErr, ...extra }));
    }

    // Explicit routes: ag/, zen/, go/ prefixes and aliases.
    if (url.pathname.endsWith('/count_tokens')) return countTokens(body, res, done);
    if (legacy.kind === 'antigravity') {
      return forwardAnthropic(`${cfg().antigravity.url}/v1/messages`, {}, prepare(body, legacy.model, { stripCache: false }), res, done);
    }
    if (legacy.kind === 'unsupported') {
      sendError(res, 400, `${body.model}: this model uses the OpenAI Responses or Google API, which the router does not translate`);
      return done(400);
    }
    const p = cfg().providers[legacy.provider];
    const key = providerKey(legacy.provider);
    const headers = providerHeaders(req, body);
    const prepared = prepare(body, legacy.model, { stripCache: true });
    if (legacy.kind === 'messages') {
      return forwardAnthropic(`${p.url}/messages`, { ...headers, 'x-api-key': key }, prepared, res, done);
    }
    return await chatCompletions(p.url, { ...headers, authorization: `Bearer ${key}` }, prepared, body.model, res, done);
  } catch (e) {
    if (e.name === 'AbortError') return done(499, { err: 'client closed' });
    sendError(res, 502, `router: ${e.message}`);
    done(502, { err: e.message });
  }
});

// ---- report: summary of usage-*.jsonl ----

function parseSince(s) {
  const now = Date.now();
  if (s === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
  let m = /^(\d+)d$/.exec(s);
  if (m) return now - Number(m[1]) * 86_400_000;
  m = /^(\d+)h$/.exec(s);
  if (m) return now - Number(m[1]) * 3_600_000;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00`).getTime();
  throw new Error(`--since must be today, <N>d, <N>h or YYYY-MM-DD, got ${s}`);
}

function report(args) {
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const since = parseSince(opt('--since', 'today'));
  const rows = [];
  for (const f of fs.readdirSync(HERE).filter((n) => /^usage-\d{4}-\d{2}\.jsonl$/.test(n)).sort()) {
    for (const line of fs.readFileSync(path.join(HERE, f), 'utf8').split('\n')) {
      if (!line) continue;
      try { const r = JSON.parse(line); r._ts = Date.parse(r.t); rows.push(r); } catch {}
    }
  }
  const inRange = rows.filter((r) => r._ts >= since);
  const groups = new Map();
  for (const r of inRange) {
    const detail = r.route === 'go' ? (r.model || '') : (r.reason || '');
    const k = `${r.route}\t${detail}`;
    const g = groups.get(k) || { route: r.route, detail, reqs: 0, tin: 0, tout: 0, cr: 0, cw: 0, allowance: 0 };
    g.reqs++;
    g.tin += r.tin || 0; g.tout += r.tout || 0; g.cr += r.cr || 0; g.cw += r.cw || 0; g.allowance += r.allowance || 0;
    groups.set(k, g);
  }
  const table = [...groups.values()].sort((a, b) => b.reqs - a.reqs);

  // Go allowance is per model and measured in rolling windows, whatever --since says.
  const c = (() => { try { return cfg(); } catch { return {}; } })();
  const now = Date.now();
  const allowance = {};
  for (const r of rows) {
    if (r.route !== 'go' || !r.model || typeof r.allowance !== 'number') continue;
    const a = allowance[r.model] || (allowance[r.model] = { h5: 0, d7: 0, month: 0 });
    const age = now - r._ts;
    if (age <= 5 * 3_600_000) a.h5 += r.allowance;
    if (age <= 7 * 86_400_000) a.d7 += r.allowance;
    if (r.t.slice(0, 7) === stamp().slice(0, 7)) a.month += r.allowance;
  }

  if (args.includes('--json')) {
    console.log(JSON.stringify({ since: stamp(since), requests: inRange.length, table, allowance }, null, 2));
    return;
  }
  console.log(`Router usage since ${new Date(since).toDateString()} ${new Date(since).toTimeString().slice(0, 8)} (local time), ${inRange.length} requests`);
  const pad = (v, n, right) => (right ? String(v).padStart(n) : String(v).padEnd(n));
  console.log([pad('route', 10), pad('detail', 22), pad('reqs', 6, 1), pad('input', 10, 1), pad('output', 10, 1), pad('cache read', 11, 1), pad('cache write', 12, 1), pad('Go $', 8, 1)].join(' '));
  for (const g of table) {
    console.log([pad(g.route, 10), pad(g.detail, 22), pad(g.reqs, 6, 1), pad(g.tin, 10, 1), pad(g.tout, 10, 1), pad(g.cr, 11, 1), pad(g.cw, 12, 1), pad(g.allowance.toFixed(4), 8, 1)].join(' '));
  }
  for (const [model, a] of Object.entries(allowance)) {
    const usd = c.models?.[model]?.monthlyUsd;
    const pct = (v, cap) => (cap ? ` (${((v / cap) * 100).toFixed(1)}% of $${cap.toFixed(2)})` : '');
    console.log(`Go allowance ${model}: last 5 h $${a.h5.toFixed(4)}${pct(a.h5, usd && usd * 0.2)}, last 7 d $${a.d7.toFixed(4)}${pct(a.d7, usd && usd * 0.5)}, this month $${a.month.toFixed(4)}${pct(a.month, usd)}`);
  }
}

if (process.argv[2] === 'report') {
  try {
    report(process.argv.slice(3));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
} else {
  process.on('uncaughtException', (e) => log({ event: 'uncaught', err: e.stack || e.message }));
  process.on('unhandledRejection', (e) => log({ event: 'unhandled', err: e?.stack || String(e) }));
  server.requestTimeout = 0;
  server.on('error', (e) => { log({ event: 'listen_failed', err: e.message }); process.exit(1); });
  // The scheduled task now sets Settings.Priority 4, and the router raises itself to High here, so the task's own value no longer
  // decides its CPU priority. With the CPU at 100% its /router/health replies took 3.8-14.2 s; after raising the process to High by
  // hand (2026-11-19 12:41 IST) they took 0.016-0.109 s.
  let priority;
  try {
    os.setPriority(os.constants.priority.PRIORITY_HIGH);
    priority = os.getPriority();
  } catch (e) {
    priority = `error: ${e.message}`;
  }
  try {
    server.listen(cfg().port, '127.0.0.1', () => { rotateLog(); log({ event: 'started', version: 2, port: cfg().port, pid: process.pid, mode: cfg().mode || 'route', priority }); });
  } catch (e) {
    log({ event: 'start_failed', err: e.message });
    process.exit(1);
  }
  setInterval(rotateLog, 60 * 60 * 1000).unref();
}
