import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createClient } from '@libsql/client';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export class KittydError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KittydError';
  }
}

// One try, then up to this many retries, one second apart.
export let OPEN_RETRIES = 30;

let UNIT_MS = new Map([
  ['s', 1000],
  ['sec', 1000],
  ['secs', 1000],
  ['second', 1000],
  ['seconds', 1000],
  ['m', 60 * 1000],
  ['min', 60 * 1000],
  ['mins', 60 * 1000],
  ['minute', 60 * 1000],
  ['minutes', 60 * 1000],
  ['h', 60 * 60 * 1000],
  ['hr', 60 * 60 * 1000],
  ['hrs', 60 * 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['hours', 60 * 60 * 1000],
  ['d', 24 * 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['days', 24 * 60 * 60 * 1000],
  ['w', 7 * 24 * 60 * 60 * 1000],
  ['wk', 7 * 24 * 60 * 60 * 1000],
  ['wks', 7 * 24 * 60 * 60 * 1000],
  ['week', 7 * 24 * 60 * 60 * 1000],
  ['weeks', 7 * 24 * 60 * 60 * 1000],
  ['mo', 30 * 24 * 60 * 60 * 1000],
  ['mon', 30 * 24 * 60 * 60 * 1000],
  ['mons', 30 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['months', 30 * 24 * 60 * 60 * 1000],
  ['y', 365 * 24 * 60 * 60 * 1000],
  ['yr', 365 * 24 * 60 * 60 * 1000],
  ['yrs', 365 * 24 * 60 * 60 * 1000],
  ['year', 365 * 24 * 60 * 60 * 1000],
  ['years', 365 * 24 * 60 * 60 * 1000],
]);

let UNIT_RE = new RegExp(
  '(?:(\\d+(?:\\.\\d+)?)\\s*)?(' +
    ['seconds', 'second', 'secs', 'sec', 'minutes', 'minute', 'mins', 'min', 'months', 'month', 'mons', 'mon', 'mo', 'hours', 'hour', 'hrs', 'hr', 'weeks', 'week', 'wks', 'wk', 'days', 'day', 'years', 'year', 'yrs', 'yr', 's', 'm', 'h', 'd', 'w', 'y'].join('|') +
    ')\\b',
  'gi',
);

export function launchedAsMain(metaUrl) {
  let entry = process.argv[1];
  if (!entry) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

export function kittyHome() {
  return process.env.KITTY_HOME || path.join(os.homedir(), '.kitty');
}

export function paths(home = kittyHome()) {
  return {
    home,
    db: path.join(home, 'turso.db'),
    conf: path.join(home, 'supervisord.conf'),
    pidfile: path.join(home, 'supervisord.pid'),
    sock: path.join(home, 'supervisor.sock'),
    log: path.join(home, 'supervisord.log'),
    logs: path.join(home, 'logs'),
    daemonLog: path.join(home, 'logs', 'kittyd.log'),
  };
}

export function jobLogPath(home, id) {
  return path.join(paths(home).logs, `${id}.log`);
}

export function kittyCliPath() {
  return process.env.KITTY_CLI || fileURLToPath(new URL('./kitty-cli.js', import.meta.url));
}

export function kittydPath() {
  return fileURLToPath(new URL('./kittyd.js', import.meta.url));
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function parseEvery(spec) {
  let text = String(spec ?? '').trim();
  if (!text) throw new KittydError('--every is required');
  let total = 0;
  let cursor = 0;
  let saw = false;
  let re = new RegExp(UNIT_RE.source, 'gi');
  let match;
  while ((match = re.exec(text))) {
    let gap = text.slice(cursor, match.index);
    if (!/^[\s,]*$/.test(gap)) throw new KittydError(`Could not parse --every ${JSON.stringify(spec)}`);
    let amount = match[1] == null ? 1 : Number(match[1]);
    if (!Number.isFinite(amount) || amount < 0) throw new KittydError(`Could not parse --every ${JSON.stringify(spec)}`);
    let unit = UNIT_MS.get(match[2].toLowerCase());
    if (!unit) throw new KittydError(`Could not parse --every ${JSON.stringify(spec)}`);
    total += amount * unit;
    cursor = match.index + match[0].length;
    saw = true;
  }
  if (!saw || !/^[\s,]*$/.test(text.slice(cursor))) {
    throw new KittydError(`Could not parse --every ${JSON.stringify(spec)}`);
  }
  total = Math.round(total);
  if (total <= 0) throw new KittydError('--every must be a positive duration');
  return total;
}

export function requireBrief(text) {
  let brief = String(text ?? '').trim();
  if (!brief) throw new KittydError('--brief is required');
  return brief;
}

export function requirePrompt(prompt, promptFile) {
  if (prompt != null && promptFile != null) throw new KittydError('Pass only one of --prompt or --prompt-file');
  if (promptFile != null) {
    let file = path.resolve(String(promptFile));
    if (!existsSync(file)) throw new KittydError(`Prompt file not found: ${file}`);
    prompt = readFileSync(file, 'utf8');
  }
  if (prompt == null) throw new KittydError('Pass --prompt or --prompt-file');
  let text = String(prompt).trim();
  if (!text) throw new KittydError('Prompt is empty');
  return text;
}

export function resolveThread(thread) {
  if (thread == null || thread === '') return null;
  return path.resolve(String(thread));
}

export function assertThreadOverlap(allowOverlap, thread) {
  if (allowOverlap && thread) throw new KittydError('--allow-overlap cannot be used with --thread');
}

export function addKittyOptions(program) {
  return program
    .option('--model <model>', 'Model specifier (oai:*, oail:*, xai:*, local:*)')
    .option('--image-model <model>', 'Image tool model (oai:*, oail:*, xai:*). Defaults to the chat model')
    .option('--reasoning <level>', 'Reasoning effort: low | medium | high')
    .option('--instructions <file>', 'Path to instructions file')
    .option('--vanilla', 'Disable built-in instructions')
    .option('--no-agentsmd', 'Disables AGENTS.md tracking')
    .option('--system <message...>', 'Add system message(s)')
    .option('--preamble <path...>', 'Preamble message files to load')
    .option('--tools <path...>', 'Tool modules to load')
    .option('--manager <path>', 'Manager module to intercept completions')
    .option('--no-shell', 'Disable shell tool')
    .option('--no-meta', 'Disable meta-null tools')
    .option('--no-automedia', 'Disable automatic media URL expansion')
    .option('--no-stream', 'Disables streaming')
    .option('--no-plan', 'Disable planning tool')
    .option('--no-subagents', 'Disable subagent support')
    .option('--no-images', 'Disable image_analyze and image_edit tools')
    .option('--pipe', 'Enables shell piping mode')
    .option('--dbg', 'Debug output');
}

let KITTY_ARGV = [
  { name: 'model', flag: '--model', kind: 'value' },
  { name: 'imageModel', flag: '--image-model', kind: 'value' },
  { name: 'reasoning', flag: '--reasoning', kind: 'value' },
  { name: 'instructions', flag: '--instructions', kind: 'value' },
  { name: 'vanilla', flag: '--vanilla', kind: 'bool' },
  { name: 'agentsmd', flag: '--no-agentsmd', kind: 'neg' },
  { name: 'system', flag: '--system', kind: 'variadic' },
  { name: 'preamble', flag: '--preamble', kind: 'variadic' },
  { name: 'tools', flag: '--tools', kind: 'variadic' },
  { name: 'manager', flag: '--manager', kind: 'value' },
  { name: 'shell', flag: '--no-shell', kind: 'neg' },
  { name: 'meta', flag: '--no-meta', kind: 'neg' },
  { name: 'automedia', flag: '--no-automedia', kind: 'neg' },
  { name: 'stream', flag: '--no-stream', kind: 'neg' },
  { name: 'plan', flag: '--no-plan', kind: 'neg' },
  { name: 'subagents', flag: '--no-subagents', kind: 'neg' },
  { name: 'images', flag: '--no-images', kind: 'neg' },
  { name: 'pipe', flag: '--pipe', kind: 'bool' },
  { name: 'dbg', flag: '--dbg', kind: 'bool' },
];

export function collectKittyOpts(command) {
  let opts = command.opts();
  let out = {};
  for (let spec of KITTY_ARGV) {
    if (command.getOptionValueSource(spec.name) !== 'cli') continue;
    out[spec.name] = opts[spec.name];
  }
  return out;
}

export function kittyArgv(job) {
  let args = [];
  if (job.thread) args.push(job.thread);
  let opts = job.options || {};
  for (let spec of KITTY_ARGV) {
    if (!Object.prototype.hasOwnProperty.call(opts, spec.name)) continue;
    let value = opts[spec.name];
    if (spec.kind === 'bool') {
      if (value) args.push(spec.flag);
    } else if (spec.kind === 'neg') {
      if (!value) args.push(spec.flag);
    } else if (spec.kind === 'variadic') {
      for (let item of value || []) args.push(spec.flag, String(item));
    } else if (value != null && value !== false) {
      args.push(spec.flag, String(value));
    }
  }
  return args;
}

function fileUrl(file) {
  return 'file:' + path.resolve(file);
}

function isLockError(err) {
  let text = `${err?.code || ''} ${err?.message || err}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database is busy/i.test(text);
}

async function closeQuiet(db) {
  if (!db) return;
  try { await db.close(); } catch {}
}

async function ensureSchema(db) {
  await db.execute(`CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    brief TEXT NOT NULL,
    prompt TEXT NOT NULL,
    every_ms INTEGER NOT NULL,
    every_text TEXT NOT NULL,
    thread TEXT,
    cwd TEXT NOT NULL,
    options TEXT NOT NULL,
    next_run INTEGER NOT NULL,
    last_run INTEGER,
    run_pid INTEGER,
    run_pids TEXT,
    allow_overlap INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  await db.execute('CREATE INDEX IF NOT EXISTS jobs_next_run ON jobs(next_run)');
  let info = await db.execute('PRAGMA table_info(jobs)');
  let names = new Set(info.rows.map(row => String(row.name)));
  if (!names.has('run_pids')) await db.execute('ALTER TABLE jobs ADD COLUMN run_pids TEXT');
  if (!names.has('allow_overlap')) await db.execute('ALTER TABLE jobs ADD COLUMN allow_overlap INTEGER NOT NULL DEFAULT 0');
}

function parsePidList(raw, fallback) {
  let pids = [];
  if (raw != null && String(raw).trim()) {
    try {
      let parsed = JSON.parse(String(raw));
      if (Array.isArray(parsed)) pids = parsed.map(Number).filter(n => Number.isInteger(n) && n > 0);
    } catch {}
  }
  if (!pids.length && fallback != null && Number(fallback) > 0) pids = [Number(fallback)];
  return [...new Set(pids)];
}

function mapJob(row) {
  return {
    id: String(row.id),
    brief: String(row.brief),
    prompt: String(row.prompt),
    everyMs: Number(row.every_ms),
    everyText: String(row.every_text),
    thread: row.thread == null ? null : String(row.thread),
    cwd: String(row.cwd),
    options: JSON.parse(String(row.options || '{}')),
    nextRun: Number(row.next_run),
    lastRun: row.last_run == null ? null : Number(row.last_run),
    runPid: row.run_pid == null ? null : Number(row.run_pid),
    runPids: parsePidList(row.run_pids, row.run_pid),
    allowOverlap: Number(row.allow_overlap) === 1,
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// Opens turso.db for fn, then closes it. Open failures and lock errors retry.
export async function withTurso(home = kittyHome(), fn, deps = {}) {
  let file = paths(home).db;
  mkdirSync(path.dirname(file), { recursive: true });
  let retries = deps.retries ?? OPEN_RETRIES;
  let wait = deps.sleep || sleep;
  let create = deps.createClient || (url => createClient({ url, intMode: 'number' }));
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let db;
    let stage = 'open';
    try {
      db = create(fileUrl(file));
      await db.execute('SELECT 1');
      await ensureSchema(db);
      stage = 'use';
      let result = await fn(db);
      await closeQuiet(db);
      return result;
    } catch (err) {
      last = err;
      await closeQuiet(db);
      let retry = stage === 'open' || isLockError(err);
      if (!retry || attempt === retries) {
        if (stage === 'open') {
          let wrapped = new KittydError(`Could not open ${file} after ${retries} retries: ${err?.message || err}`);
          wrapped.cause = err;
          throw wrapped;
        }
        throw err;
      }
      await wait(1000);
    }
  }
  throw last;
}

export async function createJob(db, fields) {
  let now = Date.now();
  let job = {
    id: crypto.randomUUID(),
    brief: fields.brief,
    prompt: fields.prompt,
    everyMs: fields.everyMs,
    everyText: fields.everyText,
    thread: fields.thread ?? null,
    cwd: fields.cwd,
    options: fields.options || {},
    allowOverlap: fields.allowOverlap === true,
    runPid: null,
    runPids: [],
    nextRun: now,
    createdAt: now,
    updatedAt: now,
  };
  await db.execute({
    sql: `INSERT INTO jobs (
      id, brief, prompt, every_ms, every_text, thread, cwd, options, allow_overlap, next_run, last_run, run_pid, run_pids, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    args: [
      job.id, job.brief, job.prompt, job.everyMs, job.everyText, job.thread, job.cwd,
      JSON.stringify(job.options), job.allowOverlap ? 1 : 0, job.nextRun, job.createdAt, job.updatedAt,
    ],
  });
  return job;
}

export async function updateJob(db, job) {
  await db.execute({
    sql: `UPDATE jobs SET
      brief = ?, prompt = ?, every_ms = ?, every_text = ?, thread = ?, cwd = ?, options = ?, allow_overlap = ?, next_run = ?, updated_at = ?
      WHERE id = ?`,
    args: [
      job.brief, job.prompt, job.everyMs, job.everyText, job.thread, job.cwd,
      JSON.stringify(job.options || {}), job.allowOverlap ? 1 : 0, job.nextRun, job.updatedAt, job.id,
    ],
  });
  return job;
}

export async function listJobs(db) {
  let rs = await db.execute('SELECT * FROM jobs ORDER BY created_at ASC, id ASC');
  return rs.rows.map(mapJob);
}

export async function countJobs(db) {
  let rs = await db.execute('SELECT COUNT(*) AS n FROM jobs');
  return Number(rs.rows[0].n);
}

export async function jobsDue(db, now) {
  let rs = await db.execute({
    sql: 'SELECT * FROM jobs WHERE next_run <= ? ORDER BY next_run ASC, id ASC',
    args: [now],
  });
  return rs.rows.map(mapJob);
}

export async function findJob(db, idOrPrefix) {
  let prefix = String(idOrPrefix || '').trim();
  if (!prefix) return null;
  let exact = await db.execute({ sql: 'SELECT * FROM jobs WHERE id = ?', args: [prefix] });
  if (exact.rows.length === 1) return mapJob(exact.rows[0]);
  let like = prefix.replace(/[\\%_]/g, ch => '\\' + ch) + '%';
  let rs = await db.execute({ sql: `SELECT * FROM jobs WHERE id LIKE ? ESCAPE '\\' ORDER BY id ASC`, args: [like] });
  if (rs.rows.length === 1) return mapJob(rs.rows[0]);
  if (rs.rows.length === 0) return null;
  throw new KittydError(`Ambiguous job id ${prefix} (${rs.rows.length} matches)`);
}

export async function deleteJob(db, idOrPrefix) {
  let job = await findJob(db, idOrPrefix);
  if (!job) return null;
  await db.execute({ sql: 'DELETE FROM jobs WHERE id = ?', args: [job.id] });
  return { job, left: await countJobs(db) };
}

export async function markLaunched(db, id, now, pid, everyMs) {
  let current = await db.execute({ sql: 'SELECT run_pid, run_pids, allow_overlap FROM jobs WHERE id = ?', args: [id] });
  if (!current.rows.length) return false;
  let row = current.rows[0];
  let pids = Number(row.allow_overlap) === 1 ? parsePidList(row.run_pids, row.run_pid) : [];
  pids = pids.filter(item => item !== Number(pid) && pidAlive(item));
  pids.push(Number(pid));
  await db.execute({
    sql: `UPDATE jobs SET next_run = ?, last_run = ?, run_pid = ?, run_pids = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
    args: [now + everyMs, now, pid, JSON.stringify(pids), now, id],
  });
  let saved = await db.execute({ sql: 'SELECT run_pid FROM jobs WHERE id = ?', args: [id] });
  return saved.rows.length > 0 && Number(saved.rows[0].run_pid) === Number(pid);
}

export async function markFailed(db, id, now, everyMs, error) {
  await db.execute({
    sql: 'UPDATE jobs SET next_run = ?, last_error = ?, updated_at = ? WHERE id = ?',
    args: [now + everyMs, String(error?.message || error).slice(0, 2000), now, id],
  });
}

export async function noteExit(db, id, pid, code) {
  let current = await db.execute({ sql: 'SELECT run_pid, run_pids FROM jobs WHERE id = ?', args: [id] });
  if (!current.rows.length) return;
  let row = current.rows[0];
  let pids = parsePidList(row.run_pids, row.run_pid).filter(item => item !== Number(pid));
  let runPid = Number(row.run_pid) === Number(pid) ? (pids.at(-1) ?? null) : (row.run_pid == null ? null : Number(row.run_pid));
  let error = code === 0 ? null : `kitty exited ${code}`;
  await db.execute({
    sql: 'UPDATE jobs SET run_pid = ?, run_pids = ?, last_error = CASE WHEN ? THEN ? ELSE last_error END, updated_at = ? WHERE id = ?',
    args: [runPid, JSON.stringify(pids), Number(row.run_pid) === Number(pid) ? 1 : 0, error, Date.now(), id],
  });
}

function pidAlive(pid) {
  let n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function signalGroup(pid, signal) {
  let n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  try {
    process.kill(-n, signal);
  } catch {
    try { process.kill(n, signal); } catch {}
  }
}

export async function stopPids(pids) {
  let list = [...new Set((pids || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!list.length) return;
  for (let pid of list) signalGroup(pid, 'SIGTERM');
  let deadline = Date.now() + 3000;
  while (Date.now() < deadline && list.some(pidAlive)) await sleep(200);
  for (let pid of list) if (pidAlive(pid)) signalGroup(pid, 'SIGKILL');
}

export function readPid(pidfile) {
  if (!existsSync(pidfile)) return null;
  let text = readFileSync(pidfile, 'utf8').trim();
  let pid = Number(text.split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    if (err.code === 'EPERM') return pid;
    return null;
  }
}

export function pidLooksLike(pid, needle) {
  let n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (err) {
    if (err.code === 'EPERM') return true;
    return false;
  }
  if (!needle) return true;
  try {
    return readFileSync(`/proc/${n}/cmdline`).includes(Buffer.from(needle));
  } catch {
    return true;
  }
}

export function jobState(job) {
  let needle = path.basename(kittyCliPath());
  let pids = job.runPids?.length ? job.runPids : (job.runPid ? [job.runPid] : []);
  if (pids.some(pid => pidLooksLike(pid, needle))) return 'running';
  if (job.nextRun <= Date.now()) return 'due';
  return 'scheduled';
}

export function formatJobList(jobs) {
  if (!jobs.length) return 'No scheduled jobs.';
  let rows = jobs.map(job => [
    job.id,
    job.everyText,
    new Date(job.nextRun).toISOString(),
    jobState(job),
    job.brief.replace(/\s+/g, ' ').slice(0, 60),
  ]);
  let head = ['ID', 'EVERY', 'NEXT_RUN', 'STATE', 'BRIEF'];
  let widths = head.map((name, i) => Math.max(name.length, ...rows.map(row => row[i].length)));
  let line = cols => cols.map((col, i) => col.padEnd(widths[i])).join('  ');
  return [line(head), ...rows.map(line)].join('\n');
}

export function formatJob(job) {
  return [
    `id          ${job.id}`,
    `brief       ${job.brief}`,
    `every       ${job.everyText} (${job.everyMs}ms)`,
    `thread      ${job.thread || '(ephemeral)'}`,
    `cwd         ${job.cwd}`,
    `state       ${jobState(job)}`,
    `next run    ${new Date(job.nextRun).toISOString()}`,
    `last run    ${job.lastRun ? new Date(job.lastRun).toISOString() : '(never)'}`,
    `run pid     ${job.runPids?.length ? job.runPids.join(', ') : '(idle)'}`,
    `overlap     ${job.allowOverlap ? 'allow' : 'wait'}`,
    `last error  ${job.lastError || ''}`,
    `log         ${jobLogPath(kittyHome(), job.id)}`,
    `options     ${JSON.stringify(job.options)}`,
    'prompt:',
    job.prompt,
  ].join('\n');
}

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(textOf).filter(part => part.trim()).join('\n');
  if (typeof value === 'object') {
    if (value.type === 'tool_call' || value.type === 'tool_use' || value.type === 'function_call') return '';
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string' || Array.isArray(value.content)) return textOf(value.content);
    return '';
  }
  return '';
}

function isToolEntry(entry) {
  let kind = entry?.type;
  return kind === 'tool_call' || kind === 'tool_call_result' || kind === 'tool' || kind === 'function' || kind === 'function_call' || kind === 'function_call_output';
}

function entryText(entry) {
  if (!entry || entry.instructions || entry.agentsmd || isToolEntry(entry)) return '';
  if (entry.type === 'reasoning') {
    let parts = [textOf(entry.summary), textOf(entry.content)].map(part => part.trim()).filter(Boolean);
    return parts.join('\n\n');
  }
  return textOf(entry.content).trim();
}

export function readThread(job) {
  if (!job.thread || !existsSync(job.thread)) throw new KittydError(`Job ${job.id} has no thread file`);
  let raw;
  try {
    raw = readFileSync(job.thread, 'utf8');
  } catch (err) {
    throw new KittydError(`Job ${job.id} has no thread file`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new KittydError(`Invalid thread file ${job.thread}: ${err.message}`);
  }
}

export function formatThreadLog(job, state) {
  let logs = Array.isArray(state?.logs) ? state.logs : [];
  let systemParts = [];
  let instructions = textOf(state?.options?.instructions).trim();
  if (instructions) systemParts.push(instructions);
  for (let entry of logs) {
    if (!entry || entry.instructions || entry.agentsmd) continue;
    if (entry.role !== 'system') continue;
    let text = entryText(entry);
    if (!text || systemParts.includes(text)) continue;
    systemParts.push(text);
  }
  let system = systemParts.join('\n\n');
  let sections = [`# ${job.brief}`, system ? `> System Prompt: ${system}` : '> System Prompt:'];
  let turn = 0;
  let body = [];
  let flush = () => {
    if (!body.length) return;
    sections.push(body.join('\n\n'));
    body = [];
  };
  for (let entry of logs) {
    if (!entry || entry.instructions || entry.agentsmd || entry.role === 'system') continue;
    if (isToolEntry(entry)) continue;
    if (entry.role === 'user') {
      flush();
      turn += 1;
      sections.push(`> Turn #${turn}: ${entryText(entry)}`);
      continue;
    }
    let text = entryText(entry);
    if (text) body.push(text);
  }
  flush();
  sections.push(`This job is scheduled to run every ${job.everyText}.`);
  return sections.join('\n\n');
}

function shlexQuote(value) {
  let text = String(value);
  if (/^[A-Za-z0-9_./:+@=-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function confValue(value) {
  return String(value).replace(/%/g, '%%');
}

function quoteEnv(value) {
  return `"${String(value).replace(/%/g, '%%').replace(/"/g, '')}"`;
}

function environmentLine(home) {
  let add = [];
  let put = (key, value) => {
    if (value == null || value === '') return;
    add.push(`${key}=${quoteEnv(value)}`);
  };
  put('HOME', process.env.HOME || os.homedir());
  put('USER', process.env.USER || process.env.LOGNAME);
  put('PATH', process.env.PATH);
  put('LANG', process.env.LANG || 'C.UTF-8');
  put('KITTY_HOME', home);
  if (process.env.KITTY_CLI) put('KITTY_CLI', process.env.KITTY_CLI);
  return add.join(',');
}

export function supervisorBins() {
  return {
    supervisord: process.env.SUPERVISORD || 'supervisord',
    supervisorctl: process.env.SUPERVISORCTL || 'supervisorctl',
  };
}

function run(cmd, args) {
  let result = spawnSync(cmd, args, { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    throw new KittydError(`${path.basename(cmd)} was not found on PATH. Install supervisord and try again.`);
  }
  if (result.error) throw new KittydError(`Could not run ${cmd}: ${result.error.message}`);
  if (result.status !== 0) {
    let detail = (result.stderr || result.stdout || '').trim();
    throw new KittydError(`${path.basename(cmd)} ${args.join(' ')} exited ${result.status}${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

export function renderSupervisordConf(home = kittyHome()) {
  let p = paths(home);
  let command = `${shlexQuote(process.execPath)} ${shlexQuote(kittydPath())}`;
  return `[unix_http_server]
file=${confValue(p.sock)}
chmod=0700

[supervisord]
logfile=${confValue(p.log)}
pidfile=${confValue(p.pidfile)}
childlogdir=${confValue(p.logs)}
nodaemon=false

[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix://${confValue(p.sock)}

[program:kittyd]
command=${confValue(command)}
directory=${confValue(p.home)}
autostart=true
autorestart=true
startsecs=1
startretries=3
stopsignal=TERM
stopwaitsecs=10
stopasgroup=true
killasgroup=true
redirect_stderr=true
stdout_logfile=${confValue(p.daemonLog)}
stdout_logfile_maxbytes=10MB
stdout_logfile_backups=3
environment=${environmentLine(home)}
`;
}

export async function reconfigureSupervisor(home = kittyHome(), { force = false } = {}) {
  let p = paths(home);
  mkdirSync(p.logs, { recursive: true });
  let next = renderSupervisordConf(home);
  let changed = !existsSync(p.conf) || readFileSync(p.conf, 'utf8') !== next;
  if (changed) writeFileSync(p.conf, next);
  let bins = supervisorBins();
  if (!readPid(p.pidfile)) {
    run(bins.supervisord, ['-c', p.conf]);
    return;
  }
  if (changed || force) {
    run(bins.supervisorctl, ['-c', p.conf, 'reread']);
    run(bins.supervisorctl, ['-c', p.conf, 'update']);
  }
}

export async function setupSupervisor(home = kittyHome()) {
  await reconfigureSupervisor(home);
}

function childPids(pid) {
  let kids = [];
  let names;
  try { names = readdirSync('/proc'); } catch { return kids; }
  for (let name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try { stat = readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    let tail = stat.slice(stat.lastIndexOf(')') + 2);
    let ppid = Number(tail.split(' ')[1]);
    if (ppid === pid) kids.push(Number(name));
  }
  return kids;
}

export async function teardownSupervisor(home = kittyHome()) {
  let p = paths(home);
  if (existsSync(p.db)) {
    let jobs = await withTurso(home, listJobs);
    await stopPids(jobs.flatMap(job => job.runPids || []));
  }
  let supervisorPid = readPid(p.pidfile);
  let descendants = supervisorPid ? childPids(supervisorPid) : [];
  if (supervisorPid && existsSync(p.conf)) {
    try { run(supervisorBins().supervisorctl, ['-c', p.conf, 'shutdown']); } catch {}
  }
  let deadline = Date.now() + 5000;
  while (supervisorPid && pidAlive(supervisorPid) && Date.now() < deadline) await sleep(200);
  if (supervisorPid && pidAlive(supervisorPid)) {
    try { process.kill(supervisorPid, 'SIGTERM'); } catch {}
    await sleep(300);
  }
  if (supervisorPid && pidAlive(supervisorPid)) {
    try { process.kill(supervisorPid, 'SIGKILL'); } catch {}
  }
  await stopPids(descendants);
  for (let file of [p.conf, p.sock, p.pidfile]) {
    try { unlinkSync(file); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

export async function syncSupervisor(home = kittyHome(), jobCount) {
  if (jobCount == null) jobCount = await withTurso(home, countJobs);
  if (jobCount === 0) await teardownSupervisor(home);
  else await reconfigureSupervisor(home);
}

export async function statusText(home = kittyHome()) {
  let p = paths(home);
  let pid = readPid(p.pidfile);
  let count = 0;
  if (existsSync(p.db)) count = await withTurso(home, countJobs);
  return [
    `supervisord  ${pid ? `running (pid ${pid})` : 'stopped'}`,
    `jobs         ${count}`,
    `database     ${p.db}`,
    `config       ${existsSync(p.conf) ? p.conf : '(none)'}`,
  ].join('\n');
}
