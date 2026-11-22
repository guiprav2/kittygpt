#!/usr/bin/env node
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { Command } from 'commander';
import {
  KittydError,
  addKittyOptions,
  assertThreadOverlap,
  collectKittyOpts,
  createJob,
  deleteJob,
  findJob,
  formatJob,
  formatJobList,
  formatThreadLog,
  jobLogPath,
  kittyHome,
  launchedAsMain,
  listJobs,
  parseEvery,
  readThread,
  reconfigureSupervisor,
  requireBrief,
  requirePrompt,
  resolveThread,
  setupSupervisor,
  sleep,
  statusText,
  stopPids,
  syncSupervisor,
  teardownSupervisor,
  updateJob,
  withTurso,
} from './kittyd-lib.js';

let EVERY_HELP = 'Interval such as 10s, 1min, "1min 10s", hour, day, or week (month = 30 days, year = 365 days)';

function wrap(fn) {
  return async function (...args) {
    try {
      await fn.apply(this, args);
    } catch (err) {
      if (err instanceof KittydError) console.error(err.message);
      else console.error(err);
      process.exit(1);
    }
  };
}

function scheduleOptions(program, required) {
  if (required) {
    program.requiredOption('--brief <text>', 'Brief description of the job (required)');
    program.requiredOption('--every <spec>', EVERY_HELP + ' (required)');
  } else {
    program.option('--brief <text>', 'Brief description of the job');
    program.option('--every <spec>', EVERY_HELP);
  }
  program
    .option('--prompt <text>', required ? 'Prompt sent to kitty on every run (required unless --prompt-file)' : 'Prompt sent to kitty on every run')
    .option('--prompt-file <path>', required ? 'File whose contents are the prompt (required unless --prompt)' : 'File whose contents are the prompt')
    .option('--thread <file>', 'Conversation JSON for kitty. Omit to start a new ephemeral thread each run')
    .option('--allow-overlap', 'Start a new run even if the previous one is still going. The default waits for that PID to exit. Cannot be combined with --thread');
  addKittyOptions(program);
  return program;
}

let program = new Command();
program
  .name('kittyd')
  .description('Schedule KittyGPT tasks on a supervisord daemon');

program.addHelpText('after', `
Examples:
  $ kittyd add --brief "inbox" --every 10min --prompt "Summarize new mail"
  $ kittyd add --brief "weekly" --every week --prompt-file ./prompt.txt --thread ./thread.json --model xai:grok-4
  $ kittyd list
  $ kittyd log <id>
  $ kittyd remove <id>
`);

scheduleOptions(
  program.command('add')
    .description('Schedule a job. The first run is due immediately. The first job starts supervisord.'),
  true,
).action(wrap(async function () {
  let brief = requireBrief(this.opts().brief);
  let everyText = String(this.opts().every).trim();
  let everyMs = parseEvery(everyText);
  let prompt = requirePrompt(this.opts().prompt, this.opts().promptFile);
  let thread = this.getOptionValueSource('thread') === 'cli' ? resolveThread(this.opts().thread) : null;
  let allowOverlap = this.opts().allowOverlap === true;
  assertThreadOverlap(allowOverlap, thread);
  let home = kittyHome();
  let job = await withTurso(home, db => createJob(db, {
    brief,
    prompt,
    everyMs,
    everyText,
    thread,
    cwd: process.cwd(),
    options: collectKittyOpts(this),
    allowOverlap,
  }));
  console.log(`scheduled ${job.id}`);
  await syncSupervisor(home);
}));

program.command('list')
  .alias('ls')
  .description('List scheduled jobs')
  .action(wrap(async () => {
    let home = kittyHome();
    let jobs = await withTurso(home, listJobs);
    console.log(formatJobList(jobs));
  }));

program.command('show')
  .argument('<id>', 'Job id or unique prefix')
  .description('Show one job')
  .action(wrap(async id => {
    let home = kittyHome();
    let job = await withTurso(home, db => findJob(db, id));
    if (!job) throw new KittydError(`No job matches ${id}`);
    console.log(formatJob(job));
  }));

function readFrom(file, offset) {
  let size = statSync(file).size;
  if (size < offset) offset = 0;
  if (size === offset) return { offset, chunk: '' };
  let fd = openSync(file, 'r');
  try {
    let buf = Buffer.alloc(size - offset);
    let n = readSync(fd, buf, 0, buf.length, offset);
    return { offset: offset + n, chunk: buf.subarray(0, n).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

async function follow(file) {
  let offset = 0;
  let stopping = false;
  let onStop = () => { stopping = true; };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  try {
    while (!stopping) {
      if (existsSync(file)) {
        let next = readFrom(file, offset);
        offset = next.offset;
        if (next.chunk) process.stdout.write(next.chunk);
      }
      await sleep(200);
    }
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
  }
}

program.command('log')
  .argument('<id>', 'Job id or unique prefix')
  .option('-f, --follow', 'Keep printing new output')
  .option('--raw', 'Print stdout and stderr from the logs directory instead of the thread')
  .description('Print a job log. --raw reads ~/.kitty/logs, -f follows new output')
  .action(wrap(async function (id) {
    let home = kittyHome();
    let job = await withTurso(home, db => findJob(db, id));
    if (!job) throw new KittydError(`No job matches ${id}`);
    let raw = this.opts().raw === true;
    let followLog = this.opts().follow === true;
    if (raw) {
      let file = jobLogPath(home, job.id);
      if (!followLog) {
        if (!existsSync(file)) throw new KittydError(`No raw log for ${job.id}`);
        let text = readFileSync(file, 'utf8');
        process.stdout.write(text.endsWith('\n') || !text ? text : text + '\n');
        return;
      }
      await follow(file);
      return;
    }
    if (!job.thread) throw new KittydError(`Job ${job.id} has no thread file`);
    if (!followLog) {
      console.log(formatThreadLog(job, readThread(job)));
      return;
    }
    let previous = '';
    let stopping = false;
    let onStop = () => { stopping = true; };
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    try {
      while (!stopping) {
        if (existsSync(job.thread)) {
          let text = '';
          try { text = formatThreadLog(job, readThread(job)); } catch {}
          if (text && text !== previous) {
            if (previous) process.stdout.write('\n');
            process.stdout.write(text + '\n');
            previous = text;
          }
        }
        await sleep(200);
      }
    } finally {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
    }
  }));

program.command('remove')
  .alias('rm')
  .argument('<id>', 'Job id or unique prefix')
  .description('Remove a job. Stops supervisord when the last job is removed.')
  .action(wrap(async id => {
    let home = kittyHome();
    let result = await withTurso(home, db => deleteJob(db, id));
    if (!result) throw new KittydError(`No job matches ${id}`);
    console.log(`removed ${result.job.id}`);
    await stopPids(result.job.runPids);
    await syncSupervisor(home, result.left);
  }));

scheduleOptions(
  program.command('update')
    .alias('edit')
    .argument('<id>', 'Job id or unique prefix')
    .description('Change a job\'s schedule, prompt, thread, or kitty options'),
  false,
).action(wrap(async function (id) {
  let opts = this.opts();
  let kittyOpts = collectKittyOpts(this);
  let hasBrief = this.getOptionValueSource('brief') === 'cli';
  let hasEvery = this.getOptionValueSource('every') === 'cli';
  let hasPrompt = this.getOptionValueSource('prompt') === 'cli' || this.getOptionValueSource('promptFile') === 'cli';
  let hasThread = this.getOptionValueSource('thread') === 'cli';
  let hasOverlap = this.getOptionValueSource('allowOverlap') === 'cli';
  if (!hasBrief && !hasEvery && !hasPrompt && !hasThread && !hasOverlap && !Object.keys(kittyOpts).length) {
    throw new KittydError('Pass at least one option to update');
  }
  let home = kittyHome();
  let job = await withTurso(home, async db => {
    let current = await findJob(db, id);
    if (!current) throw new KittydError(`No job matches ${id}`);
    let next = { ...current, options: { ...current.options, ...kittyOpts }, updatedAt: Date.now() };
    if (hasBrief) next.brief = requireBrief(opts.brief);
    if (hasEvery) {
      next.everyText = String(opts.every).trim();
      next.everyMs = parseEvery(next.everyText);
      next.nextRun = Date.now() + next.everyMs;
    }
    if (hasPrompt) next.prompt = requirePrompt(opts.prompt, opts.promptFile);
    if (hasThread) next.thread = resolveThread(opts.thread);
    if (hasOverlap) next.allowOverlap = true;
    assertThreadOverlap(next.allowOverlap, next.thread);
    await updateJob(db, next);
    return next;
  });
  console.log(`updated ${job.id}`);
}));

program.command('setup')
  .description('Start the supervisord daemon')
  .action(wrap(async () => {
    await setupSupervisor(kittyHome());
    console.log(await statusText(kittyHome()));
  }));

program.command('teardown')
  .description('Stop the supervisord daemon')
  .action(wrap(async () => {
    await teardownSupervisor(kittyHome());
    console.log(await statusText(kittyHome()));
  }));

program.command('reconfigure')
  .description('Rewrite the supervisord config and reload it')
  .action(wrap(async () => {
    let home = kittyHome();
    await reconfigureSupervisor(home, { force: true });
    console.log(await statusText(home));
  }));

program.command('status')
  .description('Show whether the daemon is running')
  .action(wrap(async () => {
    console.log(await statusText(kittyHome()));
  }));

if (launchedAsMain(import.meta.url)) {
  program.parseAsync(process.argv).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
