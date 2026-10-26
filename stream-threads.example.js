import Threads from './stream-threads.js';

let sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function typewrite(stream, text, charDelayMs = 40) {
  for (let ch of text) {
    stream.write(ch);
    await sleep(charDelayMs);
  }
}

async function backspaceAll(stream, count, charDelayMs = 40) {
  for (let i = 0; i < count; i++) {
    stream.write('\b');
    await sleep(charDelayMs);
  }
}

/** Type each phrase, pause, then delete it character by character. */
async function typewriterCycle(stream, phrases, pauseBeforeDeleteMs) {
  for (let phrase of phrases) {
    await typewrite(stream, phrase);
    await sleep(pauseBeforeDeleteMs);
    await backspaceAll(stream, phrase.length);
  }
}

// Run `node stream-threads.example.js` to watch interleaved typewriters.
// Separator keeps each thread on its own row(s); no REPL/prompt notions here —
// those live in kitty-cli + kitty-readline only.
if (import.meta.url === `file://${process.argv[1]}`) {
  let threads = new Threads(process.stdout, { separator: '\n' });
  let t1 = threads.open();
  let t2 = threads.open();

  let run = Promise.all([
    typewriterCycle(t1, [
      'Hello from thread one',
      'Typing, waiting, deleting',
      'Third phrase, then done',
    ], 1000),
    typewriterCycle(t2, [
      'Second stream starts',
      'Half-second pause here',
      'Four phrases in total',
      'Last line on thread two',
    ], 500),
  ]);

  run.then(() => {
    t1.end();
    t2.end();
    threads.close();
    process.stdout.write('\n');
  });
}
