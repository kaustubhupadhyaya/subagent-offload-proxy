#!/usr/bin/env node
// dsworker: run one worker on deepseek v4.1 flash (OpenCode Go) from a shell, through the local router's lane.
//
// Why it exists: a Claude Code session that started before ANTHROPIC_BASE_URL pointed at the router (the Claude desktop app, a
// VS Code window opened earlier) cannot send its own Agent-tool workers to the router, so they run on Anthropic. dsworker starts a
// separate headless Claude Code process with the router and a lane header in that process's own environment. The router sends
// every request of that process to deepseek v4.1 flash and never to Anthropic. Web search is refused: it is a tool only Anthropic runs.
//
//   dsworker <explorer|librarian|worker|debugger|refactorer|code-reviewer> [--write] [--timeout-min N] [--name slug] --brief-file F
//   (the PowerShell shim dsworker.ps1 takes the brief as a quoted string and writes the file)
//
// --timeout-min is a target, not a deadline (the owner's rule, 2026-11-25): 20 minutes by default. At 80 percent of it and again when
// it passes, the PostToolUse hook dsworker-soft-limit.mjs (registered in worker-settings.json, fed by DSWORKER_TARGET_MIN,
// DSWORKER_STARTED_MS and DSWORKER_WARN_STATE below) tells the worker to save what is done and what is left and return, or to carry on
// if the work truly needs more. A worker is stopped only after 15 minutes with no progress from it (an assistant message, a tool result
// or the final result; heartbeats, system events and stderr do not count), or at 180 minutes in total, and its
// reply says which; the turn cap sits above both so it never stops a worker first.
//
// Read-only by default (the plan-mode-guard hook refuses writes; Edit, NotebookEdit and MultiEdit are off). The one write a
// read-only worker has is the Write tool on <name>.worker-progress.md and <name>.summary.md, so a run that reaches its target or is
// stopped keeps its findings: this file sets DSWORKER_READONLY=1 and DSWORKER_WRITE_PREFIX=<lane folder>\<name> for the plan-mode-guard hook,
// which refuses every other write in every permission mode. --write is for worker, debugger and refactorer only. Files go to
// ~/.claude/state/leader-runs/<date>/lane/<name>.*; the reply is printed and saved.
//
// Lean profile (default since 2026-11-25): the worker loads the project and local settings plus worker-settings.json instead of the
// whole user profile, so no SessionStart, UserPromptSubmit or Stop hook runs and no plugin loads: start to first request went from
// 21-38 s to under 6 s. Its role comes from ~/.claude/agents/<role>.md, built fresh at every start. Read-only workers then run with
// bypassPermissions, so they pay nothing for the plan-mode safety classifier; the write guard hook and the worker contract stay.
// DSWORKER_PROFILE=full restores the full user profile exactly (plan mode for read-only), as the rollback.
// Refuses to start when the router is down or in passthrough mode, because the worker would then run on Anthropic.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { acquireLaneSlot, resolveLanePriority } from './lane-slot-gate.mjs';

const HOME = os.homedir();
const ROUTER = (process.env.DSWORKER_ROUTER || 'http://127.0.0.1:3457').replace(/\/+$/, '');
const ROUTER_DIR = process.env.DSWORKER_ROUTER_DIR || path.join(HOME, 'GitHub', 'claude-subagent-router');
const RUNS = path.join(HOME, '.claude', 'state', 'leader-runs');
const MODEL_FOR = { explorer: 'haiku', librarian: 'haiku', worker: 'sonnet', debugger: 'sonnet', refactorer: 'sonnet', 'code-reviewer': 'sonnet' };
const READ_ONLY_ROLES = new Set(['explorer', 'librarian', 'code-reviewer']);
const MAX_WORDS = 600;
const TARGET_DEFAULT = 20;
// The two stop rules, and the target, in minutes. The env overrides exist for the owner's live tests (a lowered idle limit) and never
// raise the total cap: the owner's rule fixes it at 180.
const envMin = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
const IDLE_MIN = envMin('DSWORKER_IDLE_MIN', 15);
const TOTAL_MIN = Math.min(envMin('DSWORKER_TOTAL_MIN', 180), 180);

const p2 = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const clock = (d = new Date()) => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
const isoLocal = (d = new Date()) => `${day(d)}T${clock(d)}`;
const die = (code, msg) => {
  process.stderr.write(`dsworker: ${msg}\n`);
  process.exit(code);
};

// ---- arguments
const argv = process.argv.slice(2);
const agent = argv.shift();
const opt = { write: false, timeoutMin: TARGET_DEFAULT, name: '', briefFile: '', priority: '' };
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--write') opt.write = true;
  else if (a === '--timeout-min') opt.timeoutMin = Number(argv[++i]);
  else if (a === '--name') opt.name = String(argv[++i] || '');
  else if (a === '--priority') opt.priority = String(argv[++i] || '').toLowerCase();
  else if (a === '--brief-file') opt.briefFile = String(argv[++i] || '');
  else rest.push(a);
}
if (!MODEL_FOR[agent]) die(2, `unknown worker "${agent}". Use one of: ${Object.keys(MODEL_FOR).join(', ')}`);
if (opt.write && READ_ONLY_ROLES.has(agent)) die(2, `${agent} is read-only by role; --write is for worker, debugger and refactorer`);
if (!(opt.timeoutMin >= 1 && opt.timeoutMin <= 180)) die(2, '--timeout-min (the target, in minutes) must be 1 to 180');
if (opt.priority && opt.priority !== 'high' && opt.priority !== 'normal') die(2, '--priority must be high or normal');
if (opt.name && !/^[A-Za-z0-9._-]{1,60}$/.test(opt.name)) die(2, '--name may use letters, digits . _ - (at most 60)');
let brief = '';
try {
  brief = opt.briefFile ? fs.readFileSync(opt.briefFile, 'utf8') : rest.join(' ');
} catch (e) {
  die(2, `cannot read the brief: ${e.message}`);
}
if (opt.briefFile) {
  try {
    fs.unlinkSync(opt.briefFile);
  } catch {
    /* the shim removes it too */
  }
}
brief = brief.trim();
if (!brief) die(2, 'the brief is empty');

// ---- router must be up and routing. Tried up to 4 times, 10 s each: on 2026-11-16 at 20:41 three workers started at once on a
// machine with about 1 GB free, two of them found the router silent for more than 4 s, and a minute later it answered in 128 ms.
async function health() {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      return await healthOnce(10_000);
    } catch (e) {
      last = e;
    }
    if (i < 3) await new Promise((r) => setTimeout(r, 3000));
  }
  throw last;
}
function healthOnce(timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${ROUTER}/router/health`, { timeout: timeoutMs }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (t += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(t));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function findClaude() {
  if (process.env.DSWORKER_CLAUDE && fs.existsSync(process.env.DSWORKER_CLAUDE)) return process.env.DSWORKER_CLAUDE;
  const ver = (s) => (/(\d+)\.(\d+)\.(\d+)/.exec(s) || []).slice(1).map(Number);
  const newest = (dir, filter, tail) => {
    try {
      return fs
        .readdirSync(dir)
        .filter(filter)
        .sort((a, b) => {
          const x = ver(a), y = ver(b);
          for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
          return 0;
        })
        .map((n) => path.join(dir, n, ...tail))
        .find((p) => fs.existsSync(p));
    } catch {
      return undefined;
    }
  };
  return (
    newest(path.join(HOME, '.vscode', 'extensions'), (n) => /^anthropic\.claude-code-[\d.]+-win32-x64$/.test(n), ['resources', 'native-binary', 'claude.exe']) ||
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  );
}

// The role definition a lean worker is started with: the user's own agent file, its front matter as the agent fields and its body
// as the prompt (--agents takes the path of a JSON file with --print). Built at start from the role file, so it cannot go stale.
function roleDefinition(name) {
  const file = path.join(HOME, '.claude', 'agents', `${name}.md`);
  const text = fs.readFileSync(file, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const meta = {};
  for (const line of (m ? m[1] : '').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
  }
  // Claude Code 2.1.331 validates tools and disallowedTools as arrays in --agents, so a comma list from the front matter is split.
  const list = (v) => v.split(",").map((x) => x.trim()).filter(Boolean);
  const def = { description: meta.description || `${name} worker`, prompt: (m ? m[2] : text).trim() };
  if (meta.model) def.model = meta.model;
  if (meta.tools) def.tools = list(meta.tools);
  if (meta.disallowedTools) def.disallowedTools = list(meta.disallowedTools);
  return def;
}

// ---- run folder first, so a start that fails still leaves a reply file the leader can read (its Read is limited to run files,
// and the background notice shows only the exit code)
const started = new Date();
const rand = Math.random().toString(36).slice(2, 8);
const base = opt.name || `${agent}-${p2(started.getHours())}${p2(started.getMinutes())}${p2(started.getSeconds())}-${rand}`;
const laneId = `${(opt.name || agent).slice(0, 16)}-${rand}`; // at most 23 characters, shown in the router log as lane:<id>
const dir = path.join(RUNS, day(started), 'lane');
fs.mkdirSync(dir, { recursive: true });
const f = (ext) => path.join(dir, `${base}.${ext}`);
const notStarted = (msg) => {
  try {
    fs.writeFileSync(f('reply.md'), `[dsworker ${agent} ${base}] not started at ${clock()}: ${msg}\n`);
  } catch {
    /* the message still goes to stderr */
  }
  die(2, msg);
};

let h;
try {
  h = await health();
} catch (e) {
  notStarted(`the router at ${ROUTER} did not answer 4 health checks over about 50 s (${e.message}). Workers on deepseek v4.1 flash need it. Start the ClaudeSubagentRouter scheduled task and retry.`);
}
if (h.mode !== 'route') notStarted(`the router is in "${h.mode}" mode, so this worker would run on Anthropic. Nothing was started.`);
const claude = findClaude();
if (!fs.existsSync(claude)) notStarted(`no Claude Code binary found (looked for ${claude})`);
const profile = process.env.DSWORKER_PROFILE === 'full' ? 'full' : 'lean';
const SETTINGS_PATH = process.env.DSWORKER_SETTINGS || path.join(HOME, 'GitHub', 'agent-config', 'claude', 'worker-settings.json');
// A lean worker's guards are the hooks of this file: a start without it would have no write guard, so it never happens.
if (profile === 'lean') {
  if (!fs.existsSync(SETTINGS_PATH)) notStarted(`the worker settings file is missing (${SETTINGS_PATH}), and the lean profile keeps the write guards there. Set DSWORKER_SETTINGS or use DSWORKER_PROFILE=full.`);
  try {
    roleDefinition(agent);
  } catch (e) {
    notStarted(`cannot read the role file of ${agent} (${e.message}), and the lean profile starts the worker with it. Use DSWORKER_PROFILE=full.`);
  }
}

// ---- contract, prompt
fs.writeFileSync(f('brief.md'), brief);
// Every step also goes to stdout as it happens: the leader runs dsworker as a background task, and expanding that task in the Claude
// app shows its output, so the live log stands in for the transcript view the app gives its own subagents. The background notice
// the leader gets carries no output, so the log costs it nothing; leader-guard refuses a foreground dsworker call.
const progress = (line) => {
  const stamped = `[${clock()}] ${line}`;
  try {
    fs.appendFileSync(f('progress.md'), `${stamped}\n`);
  } catch {
    /* progress is best effort */
  }
  process.stdout.write(`${stamped}\n`);
};
// The one argument that says what a tool call does, for the live log.
const gist = (input) => {
  const i = input || {};
  const v = i.description || i.command || i.file_path || i.notebook_path || i.pattern || i.url || i.query || i.path || i.prompt || JSON.stringify(i);
  return String(v).replace(/\s+/g, ' ').slice(0, 150);
};
fs.writeFileSync(f('progress.md'), `# dsworker ${agent} ${laneId} (${opt.write ? 'write' : 'read-only'}), started ${isoLocal(started)}\n`);
process.stdout.write(`[dsworker ${agent} ${base}] started ${clock(started)} on deepseek v4.1 flash, ${opt.write ? 'can write files' : 'read-only'}, ${profile} profile, target ${opt.timeoutMin} min, stopped only after ${IDLE_MIN} min idle or ${TOTAL_MIN} min total. Live log below, result at the end.\n`);

let contract;
if (opt.write) {
  let rules;
  try {
    rules = fs.readFileSync(path.join(HOME, '.agents', 'delegation', 'worker-rules.md'), 'utf8').trim();
  } catch {
    rules = '<worker-contract>Create {{PROGRESS}} first and update it as you go. Before you finish, write {{SUMMARY}} (what you were asked, what you did, what you produced, conclusions, what is unverified). Reply in at most 150 words with the result and that path. Do not start other agents.</worker-contract>';
  }
  contract = rules.replaceAll('{{PROGRESS}}', f('worker-progress.md')).replaceAll('{{SUMMARY}}', f('summary.md'));
  contract += `\n\nYour target for this job is ${opt.timeoutMin} minutes. A hook warns you at 80 percent of it and again when it has passed: at the target, save what is done and what is left and return, or carry on if the work truly needs more. You are stopped only after ${IDLE_MIN} minutes with no progress or at ${TOTAL_MIN} minutes in total, and the reply says which.`;
} else {
  contract = `<worker-contract>You were started by a leader session through dsworker and it cannot read files, so your reply is all it gets. You are read-only: do not create, change or delete any file or setting, and run only commands that read. The one exception is two files you write with the Write tool, nothing else: ${f('worker-progress.md')} and ${f('summary.md')}. Write is refused for any other path, Edit is refused everywhere, and so is any shell command that writes. The target is ${opt.timeoutMin} minutes and a hook warns you at 80 percent of it and again when it has passed: at the target, save what is done and what is left and return, or carry on if the work truly needs more. You are stopped only after ${IDLE_MIN} minutes with no progress or at ${TOTAL_MIN} minutes in total, and the reply says which, so: (1) your first action is to create the progress file with one line per item of the brief (TODO); (2) after each item, rewrite the progress file whole with Write (DONE, PARTIAL or BLOCKED, with the reason); (3) after each finding, rewrite the summary file whole with Write: every fact so far with its source (URL, file and line, or the command you ran), then what is still open. If a run does not finish, the leader gets the summary file's contents. Do the work in the brief, then reply with the findings themselves in at most ${MAX_WORDS} words: every fact with its source, then one line on what you could not verify and why. No pasted raw output. You cannot start other agents.</worker-contract>`;
}
const prompt = `${contract}\n\n${brief}\n`;

// ---- start the worker with the router and the lane in its own environment
// The worker gets a clean Claude Code environment. Started from the Claude desktop app's shell it would inherit the app's own
// settings (its endpoint, an OAuth token, CLAUDE_CODE_SIMPLE, host sockets), none of which belong to a separate worker: it signs in
// with the CLI's stored login and loads the user's settings and hooks like any other session.
const env = { ...process.env };
for (const k of Object.keys(env)) {
  if (/^(VSCODE_|ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_SDK|CLAUDE_PREVIEW|CLAUDE_CHROME|CLAUDECODE$|ELECTRON_RUN_AS_NODE$|DSWORKER_READONLY$|DSWORKER_WRITE_PREFIX$)/i.test(k)) delete env[k];
}
// Read-only workers: plan-mode-guard.mjs lets the Write tool through for <prefix>.worker-progress.md and <prefix>.summary.md only.
// Read-only runs in plan mode in the full profile and with bypassPermissions in the lean one; DSWORKER_READONLY_MODE still forces
// either. In plan mode the guard needs no variable; in every other mode it refuses writes only when DSWORKER_READONLY=1.
const readOnlyMode = process.env.DSWORKER_READONLY_MODE || (profile === 'lean' ? 'bypassPermissions' : 'plan');
if (!opt.write && (readOnlyMode === 'plan' || profile === 'lean')) Object.assign(env, { DSWORKER_READONLY: '1', DSWORKER_WRITE_PREFIX: path.join(dir, base) });
Object.assign(env, {
  ANTHROPIC_BASE_URL: ROUTER,
  ANTHROPIC_CUSTOM_HEADERS: `x-cc-lane: dsworker\nx-cc-lane-id: ${laneId}`,
  CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
  CLAUDE_CODE_FORK_SUBAGENT: '0',
  ENABLE_TOOL_SEARCH: 'true',
  CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
  // Skips Claude Code's start-up HEAD /api/hello to ANTHROPIC_BASE_URL. That request has no lane header, so the router would forward it to api.anthropic.com.
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  DSWORKER: '1',
  // The soft-limit hook reads these: the target, the start, the two stop limits, and where it records which warnings it gave.
  // DSWORKER_STARTED_MS is set right before spawn below: the target counts from the spawn, not from before the router health check.
  DSWORKER_TARGET_MIN: String(opt.timeoutMin),
  DSWORKER_IDLE_MIN: String(IDLE_MIN),
  DSWORKER_TOTAL_MIN: String(TOTAL_MIN),
  // Per run, keyed by laneId (the -Name plus the random suffix), so a second run with the same -Name the same day starts with no
  // warning given: a name-keyed file reused the first run's stamps and the second run got no warning at all (found 2026-11-25).
  DSWORKER_RUN_ID: laneId,
  DSWORKER_WARN_STATE: path.join(dir, `${laneId}.warn.json`),
});
// Plan mode decides tool approval with auto mode's safety check, which from 2.1.329 runs on the server only: 2.1.329 and 2.1.330 are both installed,
// findClaude() takes the highest, so today 2.1.330 (18 Nov baseline 2.1.326). With ANTHROPIC_BASE_URL at the router Claude Code counts the session as
// third-party and returns server_no_result without sending any check, then refuses every Write and Bash with "Auto mode is unavailable". 0 selects the
// local classifier, which sends its own auxiliary request through the lane to Go (18 Nov probe ro-probe-after.out.md: 4 auxiliary rows answered on Go;
// 23 Nov after the fix: 5). Read-only is a guard and a contract, not a sandbox: the plan-mode guard refuses recognised writes (the worker's own two
// note files excepted); shell writes it does not recognise, such as a script that writes from inside its own code, are covered only by the worker
// contract and the classifier, whose blocking threshold was not measured; a command it rated severity 5 still ran.
if (!opt.write) env.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
// A worker must never end on the turn cap: only the idle rule or the total cap stops it (the owner's rule, 2026-11-25). A deepseek v4.1 flash
// turn takes about 10 s (hindu-classify2: 81 turns in 809 s, 6 a minute), so 30 a minute across the whole cap is five times the measured
// rate, and even a worker running at exactly 30 turns a minute reaches the cap no earlier than the total cap. The fixed cap of 80 used
// before stopped a 120-minute job after 13 minutes (2026-11-16), and the target times 6 would stop a 180-minute run on a faster day.
// It stays a backstop against a runaway loop: a reply that says "Stopped at the turn limit" means the worker exceeded 30 turns a minute.
const maxTurns = Math.max(opt.write ? 80 : 50, Math.round(TOTAL_MIN * 30));
const args = ['-p', '--agent', agent, '--model', MODEL_FOR[agent], '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns), '--no-session-persistence', '--permission-mode', opt.write ? 'bypassPermissions' : readOnlyMode];
// Write stays on the list in the lean profile and in plan mode: plan-mode-guard.mjs (DSWORKER_READONLY above) allows it for the two
// note files and refuses every other path. Only the old full-profile bypass mode, where the guard is not applied, removes it.
if (!opt.write) args.push('--disallowedTools', ...(readOnlyMode === 'plan' || profile === 'lean' ? [] : ['Write']), 'Edit', 'NotebookEdit', 'MultiEdit');
// Lean: the user's settings are not loaded, so the role and the worker's own hook file are passed explicitly. The role file is
// read again at every start, so an edit of ~/.claude/agents/<role>.md applies to the next worker.
if (profile === 'lean') {
  const agentsFile = f('agents.json');
  fs.writeFileSync(agentsFile, `${JSON.stringify({ [agent]: roleDefinition(agent) }, null, 2)}\n`);
  args.push('--setting-sources', 'project,local', '--settings', SETTINGS_PATH, '--agents', agentsFile);
}

// The clock starts at the spawn, not before the router health check, so the target and both stop rules count worker time only. It must be
// in the child's env before spawn: the hook reads it, and a value written after spawn would never reach the child.
// The target clock starts when the machine-wide slot is taken. A queued lane spends no
// target time waiting; the slot gate writes its queue position to progress.md every 2 s.
// The launching session's priority mark (leader-runs\priority\<session>.json) decides high or normal; --priority overrides it.
const launch = resolveLanePriority({ names: [opt.name, agent].filter(Boolean), override: opt.priority });
const slot = await acquireLaneSlot({ name: opt.name || agent, progressFile: f('progress.md'), laneId, priority: launch.priority, session: launch.session });
const t0 = slot.acquiredAt;
progress(`slot ${slot.slot} acquired at ${slot.startedIst}; target clock starts now`);
let waitedLine = '';
if (slot.waitMs >= 60_000) {
  waitedLine = `Waited ${Math.floor(slot.waitMs / 60_000)} min (commit guard).`;
  progress(waitedLine);
}
env.DSWORKER_STARTED_MS = String(t0);
const child = spawn(claude, args, { cwd: process.cwd(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
// Each taskkill ends by itself: taskkill /T needs WMI, and a starved WMI left taskkills hanging on 2 Dec 2026. spawnSync ends the taskkill
// it started after 20 s. On that timeout the root worker process is also ended directly (no WMI), and a launcher that still waits on
// the worker 10 s later exits, so a hung kill never keeps the launcher alive.
const KILL_TIMEOUT_MS = 20_000;
const killTree = () => {
  const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: KILL_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    progress('kill timed out after 20 s');
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    setTimeout(() => { progress('worker still not closed 10 s after the timed-out kill, launcher exits'); process.exit(1); }, 10_000).unref();
  }
  return r;
};
process.on('exit', slot.releaseSync);
// Two stop rules and nothing else: 15 minutes with no progress from the worker, or the 180 minute total cap. The target only decides when
// the worker is warned (here in the log, and through the hook at its next tool call), never when it is stopped.
// Progress means an assistant message, a tool result, or the final result, and nothing else: the CLI sends a tool_progress heartbeat
// every 30 s while one tool call runs, and system events, rate_limit_event lines and stderr arrive while the router is refusing every
// request, so none of those may reset the clock (the idle rule exists for exactly that stuck run; measured 2026-11-25 16:51-16:55,
// test-c2: 8 heartbeats in a 240 s sleep).
let lastActivity = t0;
let heartbeats = 0;
let stopReason = null;
let warned80 = false;
let warnedTarget = false;
const stop = (why) => {
  if (stopReason) return;
  stopReason = why;
  killTree();
};
const watch = setInterval(() => {
  const now = Date.now();
  const min = (now - t0) / 60_000;
  const silent = (now - lastActivity) / 60_000;
  if (!warned80 && min >= opt.timeoutMin * 0.8 && min < opt.timeoutMin) {
    warned80 = true;
    progress(`target 80 percent at ${min.toFixed(1)} min: the worker is told at its next tool call to save and return at the ${opt.timeoutMin} min target`);
  }
  if (!warnedTarget && min >= opt.timeoutMin) {
    warned80 = true;
    warnedTarget = true;
    progress(`target passed at ${min.toFixed(1)} min (target ${opt.timeoutMin} min): the worker is told at its next tool call to save and return, or to carry on if the work truly needs more`);
  }
  if (now - t0 >= TOTAL_MIN * 60_000) {
    progress(`total cap: ${TOTAL_MIN} min in total reached, stopping the worker`);
    stop('total');
  } else if (silent >= IDLE_MIN) {
    progress(`idle: no progress from the worker for ${IDLE_MIN} min (${heartbeats} heartbeat${heartbeats === 1 ? "" : "s"} in that time, which are liveness only), stopping it at ${min.toFixed(1)} min`);
    stop('idle');
  }
}, 5000);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => { killTree(); process.exit(130); });

child.stdin.on('error', () => {});
child.stdin.end(prompt);

let result = null;
let lastText = '';
let turns = 0;
let errText = '';
let buf = '';
// stderr is saved for the reply and never resets the idle clock: a keepalive or retry line from the CLI would otherwise turn the
// idle rule off for a run that is making no progress at all.
child.stderr.on('data', (c) => {
  if (errText.length < 4000) errText += c;
});
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line.startsWith('{')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    // Only three things are progress: an assistant message, a tool result, and the final result. tool_progress heartbeats are counted
    // and dropped; system events (task_started, task_notification, ...) and rate_limit_event arrive while the router is refusing
    // requests, and stderr is handled above; none of them may reset the idle clock, or a stuck run would look alive forever.
    const toolResult = e.type === 'user' && (e.message?.content || []).some((b) => b?.type === 'tool_result');
    if (e.type === 'tool_progress') {
      heartbeats++;
      continue;
    }
    if (e.type === 'assistant' || e.type === 'result' || toolResult) lastActivity = Date.now();
    if (e.type === 'assistant') {
      turns++;
      for (const b of e.message?.content || []) {
        if (b.type === 'text' && b.text?.trim()) { lastText = b.text.trim(); progress(`says: ${b.text.trim().replace(/\s+/g, ' ').slice(0, 200)}`); }
        if (b.type === 'tool_use') progress(`${b.name}: ${gist(b.input)}`);
      }
    } else if (e.type === 'result') {
      result = e;
    }
  }
});

const code = await new Promise((resolve) => child.on('close', resolve));
clearInterval(watch);
await slot.release();

// ---- what the router did with this worker's requests
let go = 0, fallback = 0;
const refused = {};
const other = {};
try {
  const file = path.join(ROUTER_DIR, `usage-${started.getFullYear()}-${p2(started.getMonth() + 1)}.jsonl`);
  const label = `lane:${laneId.slice(0, 24)}`;
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.includes(label)) continue;
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (r.agent !== label) continue;
    if (r.route === 'go') go++;
    else if (r.route === 'fallback') fallback++;
    else if (r.route === 'blocked') refused[r.reason] = (refused[r.reason] || 0) + 1;
    else if (r.route !== 'local') other[r.reason || r.route] = (other[r.reason || r.route] || 0) + 1;
  }
} catch {
  /* the router log is not readable from here */
}
const refusedN = Object.values(refused).reduce((a, b) => a + b, 0);
const routes = `${go} on deepseek v4.1 flash (Go)${fallback ? `, ${fallback} FELL BACK to Claude` : ''}${refusedN ? `, ${refusedN} REFUSED, no Anthropic fallback (${Object.entries(refused).map(([k, v]) => `${v} ${k}`).join(', ')})` : ''}${Object.keys(other).length ? `, ${Object.entries(other).map(([k, v]) => `${v} on Anthropic (${k})`).join(', ')}` : ''}`;

const seconds = Math.round((Date.now() - started.getTime()) / 1000);
const text = String(result?.result ?? '').trim() || lastText || '';
const ok = result && result.subtype === 'success' && !result.is_error && !stopReason && code === 0 && text;
const head = `[dsworker ${agent} ${base}] ${ok ? 'finished' : 'DID NOT FINISH'} in ${seconds} s, ${result?.num_turns ?? turns} turns.${waitedLine ? ` ${waitedLine}` : ''} Requests: ${routes}.`;
const tail = `Saved: ${f('reply.md')}`;
const why =
  stopReason === 'total'
    ? `Stopped at the ${TOTAL_MIN} min total cap (${(seconds / 60).toFixed(1)} min in; the target was ${opt.timeoutMin} min).`
    : stopReason === 'idle'
      ? `Stopped for inactivity: no progress from the worker for ${IDLE_MIN} min, only ${heartbeats} tool heartbeat${heartbeats === 1 ? "" : "s"} (${(seconds / 60).toFixed(1)} min into a ${opt.timeoutMin} min target).`
      : result?.subtype === 'error_max_turns'
        ? `Stopped at the turn limit (${maxTurns} turns).`
        : `Stopped: ${result?.subtype || `exit code ${code}`}.`;
const resume = opt.write ? ' Files it wrote are kept: a new worker can continue from them (name them in its brief).' : '';
// A run that did not finish still hands over what the worker saved: its summary file, path and contents (capped, the path has the rest).
// Only a file modified after this run started counts: a reused -Name must not report an earlier run's summary.
let saved = '';
if (!ok) {
  try {
    if (fs.statSync(f('summary.md')).mtimeMs <= started.getTime()) throw new Error('summary file is from an earlier run');
    const s = fs.readFileSync(f('summary.md'), 'utf8').trim();
    if (s) saved = `\nSummary file the worker saved: ${f('summary.md')}\n${s.length > 15000 ? `${s.slice(0, 15000)}\n[cut at 15000 characters, the file has the rest]` : s}`;
  } catch {
    /* the worker saved no summary file in this run */
  }
}
const body = ok ? text : `${why}${resume}${errText.trim() ? ` stderr: ${errText.trim().slice(0, 600)}` : ''}${text ? `\nLast text from the worker:\n${text}` : ''}${saved}`;
fs.writeFileSync(f('reply.md'), `${head}\n\n${body}\n`);
process.stdout.write(`\n----- result -----\n${head}\n${body}\n${tail}\n`);
process.exitCode = ok ? 0 : 1;
