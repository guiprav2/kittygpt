#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import {
  KittydError,
  jobLogPath,
  jobsDue,
  kittyArgv,
  kittyCliPath,
  kittyHome,
  launchedAsMain,
  markFailed,
  markLaunched,
  noteExit,
  paths,
  pidLooksLike,
  sleep,
  withTurso,
} from './kittyd-lib.js';

function stamp() {
  return new Date().toISOString();
}

export function startJob(job, home = kittyHome()) {
  if (!existsSync(job.cwd)) throw new KittydError(`Working directory does not exist: ${job.cwd}`);
  mkdirSync(paths(home).logs, { recursive: true });
  let logPath = jobLogPath(home, job.id);
  writeFileSync(logPath, `\n----- ${stamp()} ${job.brief} -----\n`, { flag: 'a' });
  let fd = openSync(logPath, 'a');
  try {
    let child = spawn(process.execPath, [kittyCliPath(), ...kittyArgv(job)], {
      cwd: job.cwd,
      detached: true,
      stdio: ['pipe', fd, fd],
      env: { ...process.env, KITTY_ONESHOT: '1' },
    });
    child.stdin.on('error', () => {});
    child.on('error', err => {
      console.error(`${stamp()} ${job.id} spawn error: ${err.message}`);
    });
    if (!child.pid) {
      try { child.kill('SIGKILL'); } catch {}
      throw new KittydError(`Failed to spawn ${kittyCliPath()}`);
    }
    let released = false;
    return {
      pid: child.pid,
      release() {
        if (released) return;
        released = true;
        child.on('exit', code => {
          withTurso(home, db => noteExit(db, job.id, child.pid, code ?? 1)).catch(err => {
            console.error(`${stamp()} ${job.id} exit record failed: ${err.message || err}`);
          });
        });
        child.stdin.end(job.prompt ?? '');
        child.unref();
      },
      cancel() {
        if (released) return;
        released = true;
        child.stdin.destroy();
        try { child.kill('SIGKILL'); } catch {}
        child.unref();
      },
    };
  } finally {
    closeSync(fd);
  }
}

let waiting = new Set();

function lastPidRunning(job) {
  return !!(job.runPid && pidLooksLike(job.runPid, path.basename(kittyCliPath())));
}

export async function tick({ home = kittyHome(), now = Date.now(), launch = startJob } = {}) {
  let due = await withTurso(home, db => jobsDue(db, now));
  let actions = [];
  for (let job of due) {
    if (!job.allowOverlap && lastPidRunning(job)) {
      if (!waiting.has(job.id)) {
        waiting.add(job.id);
        console.log(`${stamp()} wait ${job.id} still running (${job.runPid})`);
      }
      actions.push({ id: job.id, action: 'wait', pid: job.runPid });
      continue;
    }
    waiting.delete(job.id);
    let started;
    try {
      started = launch(job, home);
      if (!started?.pid) throw new KittydError(`Failed to spawn ${kittyCliPath()}`);
      let saved = await withTurso(home, db => markLaunched(db, job.id, now, started.pid, job.everyMs));
      if (!saved) {
        started.cancel();
        actions.push({ id: job.id, action: 'gone' });
        continue;
      }
      started.release();
      actions.push({ id: job.id, action: 'launch', pid: started.pid });
      console.log(`${stamp()} launch ${job.id} pid ${started.pid} ${job.brief}`);
    } catch (err) {
      started?.cancel?.();
      await withTurso(home, db => markFailed(db, job.id, now, job.everyMs, err));
      actions.push({ id: job.id, action: 'error', error: String(err?.message || err) });
      console.error(`${stamp()} launch failed ${job.id}: ${err?.message || err}`);
    }
  }
  return actions;
}

export async function runScheduler({ home = kittyHome(), once = false, sleepMs = 1000 } = {}) {
  let stopping = false;
  let onStop = () => { stopping = true; };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
  console.log(`${stamp()} kittyd watching ${paths(home).db}`);
  try {
    do {
      try {
        await tick({ home });
      } catch (err) {
        console.error(`${stamp()} scheduler error: ${err.stack || err}`);
      }
      if (once || stopping) break;
      await sleep(sleepMs);
    } while (!stopping);
  } finally {
    process.off('SIGTERM', onStop);
    process.off('SIGINT', onStop);
  }
}

if (launchedAsMain(import.meta.url)) {
  runScheduler().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
