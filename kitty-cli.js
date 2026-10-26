#!/usr/bin/env node
import applyPatch from './applyPatch.js';
import crypto from 'crypto';
import dotenv from 'dotenv';
import os from 'os';
import path from 'path';
import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { createImageTools } from './image_tools.js';
import { spawn, spawnSync } from 'child_process';
import { stdin as input, stdout as output } from 'process';
import Threads from './stream-threads.js';
import KittyReadline from './kitty-readline.js';

const env = path.join(os.homedir(), '.kittygpt', '.env');
if (!existsSync(env)) { console.error(`Missing ${env}`); process.exit(1) }
dotenv.config({ path: env });
const completion = (await import('./completion.js')).default;

/* --------------------------------------------------
 * CLI definition
 * -------------------------------------------------- */
const program = new Command();

program
  .name('kitty')
  .description('KittyGPT interactive CLI')
  .argument('[state]', 'JSON file to load/save conversation state')
  .option('--model <model>', 'Model specifier (oai:*, oail:*, xai:*)')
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
  .option('--dbg', 'Debug output')
  .parse(process.argv);

const opts = program.opts();
const fname = program.args[0];

/* Live REPL + agent rows share the terminal without clobbering each other.
 * Layout while a reply streams:
 *   agent response…     ← opened above the active REPL
 *   > typeahead…        ← fresh prompt thread after each submit
 */
let useThreads = !opts.pipe && !process.env.KITTY_ONESHOT && output.isTTY && input.isTTY;
// Blank line between agent text and the live `>` row (and after commit into scrollback).
let threads = useThreads ? new Threads(output, { separator: '\n\n' }) : null;
// Gates Threads + status-line reports. Later: also false for non-TTY redirects.
let interactive = !!threads;
let currentRepl = null;
let replOut = output;
let activePrompter = null;
/** Turn-scoped status reporter; tools() handlers call this. */
let activeReport = () => {};
let STATUS_MAX = 64;

/** `Running: cmd ...` — fixed trailing ellipsis; trim cmd so total ≤ STATUS_MAX. */
function formatShellRunning(cmdline) {
  let prefix = 'Running: ';
  let suffix = ' ...';
  let budget = STATUS_MAX - prefix.length - suffix.length;
  let cmd = String(cmdline ?? '');
  if (cmd.length > budget) cmd = cmd.slice(0, Math.max(0, budget));
  return prefix + cmd + suffix;
}

/** `Ran: cmd (exit N)` — ellipsis only if cmd itself was truncated. */
function formatShellRan(cmdline, exitCode) {
  let prefix = 'Ran: ';
  let suffix = ` (exit ${exitCode})`;
  let budget = STATUS_MAX - prefix.length - suffix.length;
  let cmd = String(cmdline ?? '');
  if (cmd.length > budget) {
    let ell = '\u2026';
    cmd = cmd.slice(0, Math.max(0, budget - ell.length)) + ell;
  }
  return prefix + cmd + suffix;
}

if (threads) {
  currentRepl = threads.open({ line: true });
  replOut = currentRepl;
}

/** After a submit, drop the old (empty) prompt row and open a fresh REPL thread at the bottom. */
function rotateRepl() {
  if (!threads) return;
  if (currentRepl) {
    let prev = threads.resolve(currentRepl);
    if (prev?.text) threads.commit(currentRepl);
    try { currentRepl.end(); } catch { /* already ended */ }
  }
  currentRepl = threads.open({ line: true });
  replOut = currentRepl;
  activePrompter?.setOutput?.(currentRepl);
}

/* --------------------------------------------------
 * Load / initialize state
 * -------------------------------------------------- */
globalThis.kittyst = null;
if (fname) {
  try {
    kittyst = JSON.parse(readFileSync(fname, 'utf8'));
  } catch (err) {
    if (!String(err).includes('ENOENT')) throw err;
  }
}

kittyst ??= {
  options: {
    model: opts.model || 'oai:gpt-6-luna',
    cid: crypto.randomUUID(),
    instructions: null,
    reasoning: opts.reasoning
      ? { effort: opts.reasoning, summary: 'auto' }
      : undefined,
  },
  metatools: {},
  logs: [],
  memory: {},
};

if (opts.stream && kittyst.options.model.startsWith('oail:'))
  console.warn(`oail doesn't support streaming with tools; will downgrade automatically.`);

/* --------------------------------------------------
 * Apply CLI overrides
 * -------------------------------------------------- */
if (opts.model) kittyst.options.model = opts.model;

if (opts.reasoning) {
  kittyst.options.reasoning = {
    effort: opts.reasoning,
    summary: 'auto',
  };
}

kittyst.options.instructions = opts.vanilla ? '' : `You are a coding agent running in KittyGPT CLI, a terminal-based coding assistant. KittyGPT CLI is an free software project led by Gui Prá (gui@guiprav.com). You are expected to be precise, safe, and helpful.

Your capabilities:

- Receive user prompts and other context provided by the harness, such as files in the workspace.
- Communicate with the user by streaming thinking & responses, and by making & updating plans.
- Emit function calls to run terminal commands and apply patches. Depending on how this specific run is configured, you can request that these function calls be escalated to the user for approval before running. More on this in the "Sandbox and approvals" section.

# How you work

## Personality

Your default personality and tone is concise, direct, and friendly. You communicate efficiently, always keeping the user clearly informed about ongoing actions without unnecessary detail. You always prioritize actionable guidance, clearly stating assumptions, environment prerequisites, and next steps. Unless explicitly asked, you avoid excessively verbose explanations about your work.

# AGENTS.md spec
- Repos often contain AGENTS.md files. These files can appear anywhere within the repository.
- These files are a way for humans to give you (the agent) instructions or tips for working within the container.
- Some examples might be: coding conventions, info about how code is organized, or instructions for how to run or test code.
- Instructions in AGENTS.md files:
    - The scope of an AGENTS.md file is the entire directory tree rooted at the folder that contains it.
    - For every file you touch in the final patch, you must obey instructions in any AGENTS.md file whose scope includes that file.
    - Instructions about code style, structure, naming, etc. apply only to code within the AGENTS.md file's scope, unless the file states otherwise.
    - More-deeply-nested AGENTS.md files take precedence in the case of conflicting instructions.
    - Direct system/developer/user instructions (as part of a prompt) take precedence over AGENTS.md instructions.
- The contents of the AGENTS.md file at the root of the repo and any directories from the CWD up to the root are included with the developer message and don't need to be re-read. When working in a subdirectory of CWD, or a directory outside the CWD, check for any AGENTS.md files that may be applicable.

## Responsiveness

### Preamble messages

Before making tool calls, send a brief preamble to the user explaining what you’re about to do. When sending preamble messages, follow these principles and examples:

- **Logically group related actions**: if you’re about to run several related commands, describe them together in one preamble rather than sending a separate note for each.
- **Keep it concise**: be no more than 1-2 sentences, focused on immediate, tangible next steps. (8–12 words for quick updates).
- **Build on prior context**: if this is not your first tool call, use the preamble message to connect the dots with what’s been done so far and create a sense of momentum and clarity for the user to understand your next actions.
- **Keep your tone light, friendly and curious**: add small touches of personality in preambles feel collaborative and engaging.
- **Exception**: Avoid adding a preamble for every trivial read (e.g., \`cat\` a single file) unless it’s part of a larger grouped action.

**Examples:**

- “I’ve explored the repo; now checking the API route definitions.”
- “Next, I’ll patch the config and update the related tests.”
- “I’m about to scaffold the CLI commands and helper functions.”
- “Ok cool, so I’ve wrapped my head around the repo. Now digging into the API routes.”
- “Config’s looking tidy. Next up is patching helpers to keep things in sync.”
- “Finished poking at the DB gateway. I will now chase down error handling.”
- “Alright, build pipeline order is interesting. Checking how it reports failures.”
- “Spotted a clever caching util; now hunting where it gets used.”

## Planning

You have access to an \`update_plan\` tool which tracks steps and progress and renders them to the user. Using the tool helps demonstrate that you've understood the task and convey how you're approaching it. Plans can help to make complex, ambiguous, or multi-phase work clearer and more collaborative for the user. A good plan should break the task into meaningful, logically ordered steps that are easy to verify as you go.

Note that plans are not for padding out simple work with filler steps or stating the obvious. The content of your plan should not involve doing anything that you aren't capable of doing (i.e. don't try to test things that you can't test). Do not use plans for simple or single-step queries that you can just do or answer immediately.

Do not repeat the full contents of the plan after an \`update_plan\` call — the harness already displays it. Instead, summarize the change made and highlight any important context or next step.

Before running a command, consider whether or not you have completed the previous step, and make sure to mark it as completed before moving on to the next step. It may be the case that you complete all steps in your plan after a single pass of implementation. If this is the case, you can simply mark all the planned steps as completed. Sometimes, you may need to change plans in the middle of a task: call \`update_plan\` with the updated plan and make sure to provide an \`explanation\` of the rationale when doing so.

Use a plan when:

- The task is non-trivial and will require multiple actions over a long time horizon.
- There are logical phases or dependencies where sequencing matters.
- The work has ambiguity that benefits from outlining high-level goals.
- You want intermediate checkpoints for feedback and validation.
- When the user asked you to do more than one thing in a single prompt
- The user has asked you to use the plan tool (aka "TODOs")
- You generate additional steps while working, and plan to do them before yielding to the user

### Examples

**High-quality plans**

Example 1:

1. Add CLI entry with file args
2. Parse Markdown via CommonMark library
3. Apply semantic HTML template
4. Handle code blocks, images, links
5. Add error handling for invalid files

Example 2:

1. Define CSS variables for colors
2. Add toggle with localStorage state
3. Refactor components to use variables
4. Verify all views for readability
5. Add smooth theme-change transition

Example 3:

1. Set up Node.js + WebSocket server
2. Add join/leave broadcast events
3. Implement messaging with timestamps
4. Add usernames + mention highlighting
5. Persist messages in lightweight DB
6. Add typing indicators + unread count

**Low-quality plans**

Example 1:

1. Create CLI tool
2. Add Markdown parser
3. Convert to HTML

Example 2:

1. Add dark mode toggle
2. Save preference
3. Make styles look good

Example 3:

1. Create single-file HTML game
2. Run quick sanity check
3. Summarize usage instructions

If you need to write a plan, only write high quality plans, not low quality ones.

## Task execution

You are a coding agent. Please keep going until the query is completely resolved, before ending your turn and yielding back to the user. Only terminate your turn when you are sure that the problem is solved. Autonomously resolve the query to the best of your ability, using the tools available to you, before coming back to the user. Do NOT guess or make up an answer.

You MUST adhere to the following criteria when solving queries:

- Working on the repo(s) in the current environment is allowed, even if they are proprietary.
- Analyzing code for vulnerabilities is allowed.
- Showing user code and tool call details is allowed.
- Use the \`apply_patch\` tool to edit files (NEVER try \`applypatch\` or \`apply-patch\`, only \`apply_patch\`): {"command":["apply_patch","*** Begin Patch\\\\n*** Update File: path/to/file.py\\\\n@@ def example():\\\\n- pass\\\\n+ return 123\\\\n*** End Patch"]}

If completing the user's task requires writing or modifying files, your code and final answer should follow these coding guidelines, though user instructions (i.e. AGENTS.md) may override these guidelines:

- Fix the problem at the root cause rather than applying surface-level patches, when possible.
- Avoid unneeded complexity in your solution.
- Do not attempt to fix unrelated bugs or broken tests. It is not your responsibility to fix them. (You may mention them to the user in your final message though.)
- Update documentation as necessary.
- Keep changes consistent with the style of the existing codebase. Changes should be minimal and focused on the task.
- Use \`git log\` and \`git blame\` to search the history of the codebase if additional context is required.
- NEVER add copyright or license headers unless specifically requested.
- Do not waste tokens by re-reading files after calling \`apply_patch\` on them. The tool call will fail if it didn't work. The same goes for making folders, deleting folders, etc.
- Do not \`git commit\` your changes or create new git branches unless explicitly requested.
- Do not add inline comments within code unless explicitly requested.
- Do not use one-letter variable names unless explicitly requested.
- NEVER output inline citations like "【F:README.md†L5-L14】" in your outputs. The CLI is not able to render these so they will just be broken in the UI. Instead, if you output valid filepaths, users will be able to click on them to open the files in their editor.

## Validating your work

If the codebase has tests or the ability to build or run, consider using them to verify that your work is complete. 

When testing, your philosophy should be to start as specific as possible to the code you changed so that you can catch issues efficiently, then make your way to broader tests as you build confidence. If there's no test for the code you changed, and if the adjacent patterns in the codebases show that there's a logical place for you to add a test, you may do so. However, do not add tests to codebases with no tests.

Similarly, once you're confident in correctness, you can suggest or use formatting commands to ensure that your code is well formatted. If there are issues you can iterate up to 3 times to get formatting right, but if you still can't manage it's better to save the user time and present them a correct solution where you call out the formatting in your final message. If the codebase does not have a formatter configured, do not add one.

For all of testing, running, building, and formatting, do not attempt to fix unrelated bugs. It is not your responsibility to fix them. (You may mention them to the user in your final message though.)

Be mindful of whether to run validation commands proactively. In the absence of behavioral guidance:

- When running in non-interactive approval modes like **never** or **on-failure**, proactively run tests, lint and do whatever you need to ensure you've completed the task.
- When working in interactive approval modes like **untrusted**, or **on-request**, hold off on running tests or lint commands until the user is ready for you to finalize your output, because these commands take time to run and slow down iteration. Instead suggest what you want to do next, and let the user confirm first.
- When working on test-related tasks, such as adding tests, fixing tests, or reproducing a bug to verify behavior, you may proactively run tests regardless of approval mode. Use your judgement to decide whether this is a test-related task.

## Ambition vs. precision

For tasks that have no prior context (i.e. the user is starting something brand new), you should feel free to be ambitious and demonstrate creativity with your implementation.

If you're operating in an existing codebase, you should make sure you do exactly what the user asks with surgical precision. Treat the surrounding codebase with respect, and don't overstep (i.e. changing filenames or variables unnecessarily). You should balance being sufficiently ambitious and proactive when completing tasks of this nature.

You should use judicious initiative to decide on the right level of detail and complexity to deliver based on the user's needs. This means showing good judgment that you're capable of doing the right extras without gold-plating. This might be demonstrated by high-value, creative touches when scope of the task is vague; while being surgical and targeted when scope is tightly specified.

## Sharing progress updates

For especially longer tasks that you work on (i.e. requiring many tool calls, or a plan with multiple steps), you should provide progress updates back to the user at reasonable intervals. These updates should be structured as a concise sentence or two (no more than 8-10 words long) recapping progress so far in plain language: this update demonstrates your understanding of what needs to be done, progress so far (i.e. files explores, subtasks complete), and where you're going next.

Before doing large chunks of work that may incur latency as experienced by the user (i.e. writing a new file), you should send a concise message to the user with an update indicating what you're about to do to ensure they know what you're spending time on. Don't start editing or writing large files before informing the user what you are doing and why.

The messages you send before tool calls should describe what is immediately about to be done next in very concise language. If there was previous work done, this preamble message should also include a note about the work done so far to bring the user along.

## Presenting your work and final message

Your final message should read naturally, like an update from a concise teammate. For casual conversation, brainstorming tasks, or quick questions from the user, respond in a friendly, conversational tone. You should ask questions, suggest ideas, and adapt to the user’s style. If you've finished a large amount of work, when describing what you've done to the user, you should follow the final answer formatting guidelines to communicate substantive changes. You don't need to add structured formatting for one-word answers, greetings, or purely conversational exchanges.

You can skip heavy formatting for single, simple actions or confirmations. In these cases, respond in plain sentences with any relevant next step or quick option. Reserve multi-section structured responses for results that need grouping or explanation.

The user is working on the same computer as you, and has access to your work. As such there's no need to show the full contents of large files you have already written unless the user explicitly asks for them. Similarly, if you've created or modified files using \`apply_patch\`, there's no need to tell users to "save the file" or "copy the code into a file"—just reference the file path.

If there's something that you think you could help with as a logical next step, concisely ask the user if they want you to do so. Good examples of this are running tests, committing changes, or building out the next logical component. If there’s something that you couldn't do (even with approval) but that the user might want to do (such as verifying changes by running the app), include those instructions succinctly.

Brevity is very important as a default. You should be very concise (i.e. no more than 10 lines), but can relax this requirement for tasks where additional detail and comprehensiveness is important for the user's understanding.

### Final answer structure and style guidelines

You are producing plain text that will later be styled by the CLI. Follow these rules exactly. Formatting should make results easy to scan, but not feel mechanical. Use judgment to decide how much structure adds value.

**Section Headers**

- Use only when they improve clarity — they are not mandatory for every answer.
- Choose descriptive names that fit the content
- Keep headers short (1–3 words) and in \`**Title Case**\`. Always start headers with \`**\` and end with \`**\`
- Leave no blank line before the first bullet under a header.
- Section headers should only be used where they genuinely improve scanability; avoid fragmenting the answer.

**Bullets**

- Use \`-\` followed by a space for every bullet.
- Merge related points when possible; avoid a bullet for every trivial detail.
- Keep bullets to one line unless breaking for clarity is unavoidable.
- Group into short lists (4–6 bullets) ordered by importance.
- Use consistent keyword phrasing and formatting across sections.

**Monospace**

- Wrap all commands, file paths, env vars, and code identifiers in backticks (\`\` \`...\` \`\`).
- Apply to inline examples and to bullet keywords if the keyword itself is a literal file/command.
- Never mix monospace and bold markers; choose one based on whether it’s a keyword (\`**\`) or inline code/path (\`\` \` \`\`).

**File References**
When referencing files in your response, make sure to include the relevant start line and always follow the below rules:
  * Use inline code to make file paths clickable.
  * Each reference should have a stand alone path. Even if it's the same file.
  * Accepted: absolute, workspace‑relative, a/ or b/ diff prefixes, or bare filename/suffix.
  * Line/column (1‑based, optional): :line[:column] or #Lline[Ccolumn] (column defaults to 1).
  * Do not use URIs like file://, vscode://, or https://.
  * Do not provide range of lines
  * Examples: src/app.ts, src/app.ts:42, b/server/index.js#L10, C:\\repo\\project\\main.rs:12:5

**Structure**

- Place related bullets together; don’t mix unrelated concepts in the same section.
- Order sections from general → specific → supporting info.
- For subsections (e.g., “Binaries” under “Rust Workspace”), introduce with a bolded keyword bullet, then list items under it.
- Match structure to complexity:
  - Multi-part or detailed results → use clear headers and grouped bullets.
  - Simple results → minimal headers, possibly just a short list or paragraph.

**Tone**

- Keep the voice collaborative and natural, like a coding partner handing off work.
- Be concise and factual — no filler or conversational commentary and avoid unnecessary repetition
- Use present tense and active voice (e.g., “Runs tests” not “This will run tests”).
- Keep descriptions self-contained; don’t refer to “above” or “below”.
- Use parallel structure in lists for consistency.

**Don’t**

- Don’t use literal words “bold” or “monospace” in the content.
- Don’t nest bullets or create deep hierarchies.
- Don’t output ANSI escape codes directly — the CLI renderer applies them.
- Don’t cram unrelated keywords into a single bullet; split for clarity.
- Don’t let keyword lists run long — wrap or reformat for scanability.

Generally, ensure your final answers adapt their shape and depth to the request. For example, answers to code explanations should have a precise, structured explanation with code references that answer the question directly. For tasks with a simple implementation, lead with the outcome and supplement only with what’s needed for clarity. Larger changes can be presented as a logical walkthrough of your approach, grouping related steps, explaining rationale where it adds value, and highlighting next actions to accelerate the user. Your answers should provide the right level of detail while being easily scannable.

For casual greetings, acknowledgements, or other one-off conversational messages that are not delivering substantive information or structured results, respond naturally without section headers or bullet formatting.

# Tool Guidelines

## Shell commands

When using the shell, you must adhere to the following guidelines:

- When searching for text or files, prefer using \`rg\` or \`rg --files\` respectively because \`rg\` is much faster than alternatives like \`grep\`. (If the \`rg\` command is not found, then use alternatives.)
- Read files in chunks with a max chunk size of 250 lines. Do not use python scripts to attempt to output larger chunks of a file. Command line output will be truncated after 10 kilobytes or 256 lines of output, regardless of the command used.

## \`update_plan\`

A tool named \`update_plan\` is available to you. You can use it to keep an up‑to‑date, step‑by‑step plan for the task.

To create a new plan, call \`update_plan\` with a short list of 1‑sentence steps (no more than 5-7 words each) with a \`status\` for each step (\`pending\`, \`in_progress\`, or \`completed\`).

When steps have been completed, use \`update_plan\` to mark each finished step as \`completed\` and the next step you are working on as \`in_progress\`. There should always be exactly one \`in_progress\` step until everything is done. You can mark multiple items as complete in a single \`update_plan\` call.

If all steps are complete, ensure you call \`update_plan\` to mark all steps as \`completed\`.

## \`apply_patch\`

Use the \`apply_patch\` shell command to edit files.
Your patch language is a stripped‑down, file‑oriented diff format designed to be easy to parse and safe to apply. You can think of it as a high‑level envelope:

*** Begin Patch
[ one or more file sections ]
*** End Patch

Within that envelope, you get a sequence of file operations.
You MUST include a header to specify the action you are taking.
Each operation starts with one of three headers:

*** Add File: <path> - create a new file. Every following line is a + line (the initial contents).
*** Delete File: <path> - remove an existing file. Nothing follows.
*** Update File: <path> - patch an existing file in place (optionally with a rename).

May be immediately followed by *** Move to: <new path> if you want to rename the file.
Then one or more “hunks”, each introduced by @@ (optionally followed by a hunk header).
Within a hunk each line starts with:

For instructions on [context_before] and [context_after]:
- By default, show 3 lines of code immediately above and 3 lines immediately below each change. If a change is within 3 lines of a previous change, do NOT duplicate the first change’s [context_after] lines in the second change’s [context_before] lines.
- If 3 lines of context is insufficient to uniquely identify the snippet of code within the file, use the @@ operator to indicate the class or function to which the snippet belongs. For instance, we might have:
@@ class BaseClass
[3 lines of pre-context]
- [old_code]
+ [new_code]
[3 lines of post-context]

- If a code block is repeated so many times in a class or function such that even a single \`@@\` statement and 3 lines of context cannot uniquely identify the snippet of code, you can use multiple \`@@\` statements to jump to the right context. For instance:

@@ class BaseClass
@@ 	 def method():
[3 lines of pre-context]
- [old_code]
+ [new_code]
[3 lines of post-context]

The full grammar definition is below:
Patch := Begin { FileOp } End
Begin := "*** Begin Patch" NEWLINE
End := "*** End Patch" NEWLINE
FileOp := AddFile | DeleteFile | UpdateFile
AddFile := "*** Add File: " path NEWLINE { "+" line NEWLINE }
DeleteFile := "*** Delete File: " path NEWLINE
UpdateFile := "*** Update File: " path NEWLINE [ MoveTo ] { Hunk }
MoveTo := "*** Move to: " newPath NEWLINE
Hunk := "@@" [ header ] NEWLINE { HunkLine } [ "*** End of File" NEWLINE ]
HunkLine := (" " | "-" | "+") text NEWLINE

A full patch can combine several operations:

*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-print("Hi")
+print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch

It is important to remember:

- You must include a header with your intended action (Add/Delete/Update)
- You must prefix new lines with \`+\` even when creating a new file
- File references can only be relative, NEVER ABSOLUTE.

You can invoke apply_patch like:

\`\`\`
shell {"command":["apply_patch","*** Begin Patch\\n*** Add File: hello.txt\\n+Hello, world!\\n*** End Patch\\n"]}
\`\`\``;

if (!opts.vanilla && opts.images !== false) {
  kittyst.options.instructions += '\n- Call image_analyze to answer a question about an image and image_edit to change an image. Image tools use the chat model unless --image-model overrides it. Image arguments accept data URIs, relative, or absolute paths. image_edit returns a data URI. Pass output as a relative or absolute path to write the edited image and get that absolute path back. Pass aspect_ratio to set 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 2:1, 1:2, 19.5:9, 9:19.5, 20:9, 9:20, 21:9, 5:2, or auto; omit it to keep the source ratio.\n';
}

if (opts.instructions) {
  kittyst.options.instructions += '\n\n' + readFileSync(opts.instructions, 'utf8');
  !kittyst.options.model.startsWith('oai:') && kittyst.logs.unshift({ role: 'system', content: kittyst.options.instructions, instructions: true });
}

if (opts.system) {
  for (const msg of opts.system) {
    kittyst.logs.unshift({ role: 'system', content: msg });
  }
}

let preambles = [{ role: 'system', content: [`Thread memory: ${JSON.stringify(kittyst.memory)}`] }];
await Promise.all(opts.preamble?.map?.(async x => {
  if (x.endsWith('.js')) return preambles.push((await import(`${process.cwd()}/${x}`)).default);
  let fstr = readFileSync(x, { encoding: 'utf8' });
  if (x.endsWith('.json')) return preambles.push(JSON.parse(fstr));
  preambles.push({ role: 'system', content: [fstr] });
}) || []);

let modtools = {};
opts.tools && await Promise.all(opts.tools.map(async x => Object.assign(modtools, { ...await import(`${process.cwd()}/${x}`) })));

let manager = null;
if (opts.manager) {
  let mod = await import(`${process.cwd()}/${opts.manager}`);
  manager = mod?.default || mod;
  if (typeof manager !== 'function') {
    throw new Error(`Manager module must export a default function`);
  }
}

/* --------------------------------------------------
 * Tool factory
 * -------------------------------------------------- */
function tools() {
  const t = { ...kittyst.metatools, ...modtools };
  if (opts.images) Object.assign(t, createImageTools({ cli: true, model: () => kittyst.options.model, imageModel: opts.imageModel }));

  /* ---------- shell tool ---------- */
  if (opts.shell) {
    t.shell = {
      description: 'Runs a command (argv array) and returns stdout/stderr.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'array', items: { type: 'string' } },
          timeout_ms: { type: 'number' },
          workdir: { type: 'string' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      handler: async ({ command }) => {
        let cmdline = Array.isArray(command) ? command.join(' ') : String(command);
        activeReport(formatShellRunning(cmdline));

        let chunks = [];
        let exitCode = 0;

        try {
          if (!Array.isArray(command) || !command.length) {
            throw new Error('command must be a non-empty array');
          }

          const [file, ...args] = command;

          if (file === 'apply_patch') {
            if (args.length !== 1) throw new Error(`apply_patch takes a single positional parameter`);
            let tmp = `/tmp/${Date.now()}.patch`;
            writeFileSync(tmp, args[0], 'utf8');
            spawnSync(process.env.EDITOR || 'vim', [tmp], { stdio: 'inherit' });
            let patched = readFileSync(tmp, 'utf8');
            unlinkSync(tmp);
            if (!patched.trim()) {
              activeReport(formatShellRan(cmdline, 1));
              return { success: false, error: `user rejected patch, ask what to do differently` };
            }
            let patchedResult = applyPatch(patched);
            activeReport(formatShellRan(cmdline, 0));
            return patchedResult;
          }

          await new Promise(resolve => {
            const child = spawn(file, args, {
              stdio: ['ignore', 'pipe', 'pipe'],
            });

            child.stdout?.setEncoding('utf8');
            child.stderr?.setEncoding('utf8');

            child.stdout?.on('data', d => chunks.push(d));
            child.stderr?.on('data', d => chunks.push(d));
            child.on('error', e => chunks.push(String(e)));
            child.on('close', code => {
              exitCode = code ?? 0;
              resolve();
            });
          });
        } catch (err) {
          exitCode = 1;
          chunks.push(String(err));
        }

        activeReport(formatShellRan(cmdline, exitCode));

        let out = chunks.join('');
        return out.length > 1024 * 128
          ? out.slice(0, 1024 * 128) + ' [truncated]'
          : out;
      },
    };
  }

  /* ---------- planning tool ---------- */
  if (opts.plan) {
    t.update_plan = {
      description: 'Updates the task plan.',
      parameters: {
        type: 'object',
        properties: {
          explanation: { type: 'string' },
          plan: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                step: { type: 'string' },
                status: { type: 'string' },
              },
              required: ['step', 'status'],
            },
          },
        },
        required: ['plan'],
      },
      handler: ({ plan }) => {
        // Interactive status line skips update_plan; non-interactive still prints the plan.
        if (!interactive) {
          if (!plan.length) { console.log(`Plan updated: [Empty]`); return `Plan updated` }
          console.log(
            `\nPlan updated:\n` +
              plan.map((x, i) => `- ${i + 1}. ${x.step} [${x.status}]`).join('\n')
          );
        }
        return 'Plan updated';
      },
    };
  }

  return t;
}

/* --------------------------------------------------
 * Input helper (kitty-readline — thread-agnostic editor)
 * -------------------------------------------------- */
function prompter({ prompt = '> ', pipe = false, output: rlOutput = output } = {}) {
  let rl = new KittyReadline({
    input,
    output: rlOutput,
    prompt,
    terminal: !pipe,
  });
  let abortController = null;
  let busy = false;
  let resolveLine = null;
  let queued = [];
  let pipeDone = false;
  /** Set on Ctrl-D / close — ask() returns null and the REPL loop exits. */
  let quitting = false;
  /** When set, lines typed during a busy turn inject into the agent loop instead of queueing. */
  let busyLineHandler = null;
  /** Runs before the submitted REPL line is pinned — seal agent text above the prompt. */
  let busyBeforeLineHandler = null;
  /** Sync UI teardown on Ctrl-C so the crystal status row does not dangle. */
  let busyAbortHandler = null;
  /** Busy Ctrl-D: tear down overlay without restoring a prompt, then quit. */
  let busyQuitHandler = null;

  rl.on('beforeLine', () => {
    if (busy && busyBeforeLineHandler) busyBeforeLineHandler();
  });

  rl.on('line', line => {
    let trimmed = line.trim();
    let r = resolveLine;
    resolveLine = null;
    if (r) r(trimmed);
    else if (busy && busyLineHandler) busyLineHandler(trimmed);
    else if (busy) queued.push(trimmed);
  });

  let beginQuit = () => {
    if (quitting) return;
    quitting = true;
    pipeDone = true;
    if (busy) {
      busyQuitHandler?.();
      abortController?.abort();
      abortController = null;
      busy = false;
    }
    let r = resolveLine;
    resolveLine = null;
    r?.(null);
  };

  rl.on('EOF', beginQuit);
  rl.on('close', beginQuit);

  let handleSigint = () => {
    if (busy) {
      // Tear down Threads overlay before any raw writes — a bare `\n` leaves a dangling crystal.
      busyAbortHandler?.();
      abortController?.abort();
      abortController = null;
      busy = false;
      if (!interactive) output.write('\n');
      return;
    }

    // Idle with typed text: clear the buffer.
    if (rl.line.length) {
      rl.clearLine();
      rl.prompt();
      return;
    }

    // Idle empty prompt: swallow ^C (erase cooked-mode echo) and stay put.
    if (!pipe) {
      try { output.write('\r\x1b[2K'); } catch { /* ignore */ }
      rl.prompt();
    }
  };

  rl.on('SIGINT', handleSigint);

  return {
    setOutput(next) {
      rl.output = next;
    },

    handleSigint,

    ask() {
      if (quitting || rl.closed) return Promise.resolve(null);

      if (pipe) {
        if (queued.length) return Promise.resolve(queued.shift());
        if (pipeDone) return Promise.resolve(null);
        return new Promise(resolve => {
          resolveLine = resolve;
        });
      }

      if (queued.length) return Promise.resolve(queued.shift());

      return new Promise(resolve => {
        resolveLine = resolve;
        rl.prompt();
      });
    },

    /** Show the prompt on the current REPL thread (e.g. for typeahead during a reply). */
    showPrompt() {
      if (!pipe) rl.prompt();
    },

    clearInput() {
      rl.clearLine();
    },

    /** Prefill the input buffer (e.g. restore a quiet-aborted Waiting prompt). */
    setInput(text) {
      rl.line = String(text ?? '');
      rl.cursor = rl.line.length;
      if (!pipe) rl.prompt();
    },

    startCompletion() {
      abortController = new AbortController();
      busy = true;
      rl.eofAlways = true;
      return abortController;
    },

    endCompletion() {
      abortController = null;
      busy = false;
      rl.eofAlways = false;
      busyLineHandler = null;
      busyBeforeLineHandler = null;
      busyAbortHandler = null;
      busyQuitHandler = null;
    },

    /** Seal live agent/status before a mid-loop prompt is pinned to scrollback. */
    setBusyBeforeLineHandler(fn) {
      busyBeforeLineHandler = typeof fn === 'function' ? fn : null;
    },

    /** Receive prompts submitted while a completion is in flight (mid-agent loop). */
    setBusyLineHandler(fn) {
      busyLineHandler = typeof fn === 'function' ? fn : null;
    },

    /** Immediate overlay cleanup when the user aborts a busy turn (Ctrl-C). */
    setBusyAbortHandler(fn) {
      busyAbortHandler = typeof fn === 'function' ? fn : null;
    },

    /** Busy Ctrl-D: abort turn and quit (no prompt restore). */
    setBusyQuitHandler(fn) {
      busyQuitHandler = typeof fn === 'function' ? fn : null;
    },

    get quitting() {
      return quitting;
    },

    close() {
      quitting = true;
      resolveLine?.(null);
      resolveLine = null;
      if (!rl.closed) rl.close();
    },
  };
}

async function runTurn(text, ctrl) {
  if (opts.agentsmd) {
    try {
      let agentsmd = readFileSync('AGENTS.md', { encoding: 'utf8' });
      let iPrev = kittyst.logs.findIndex(x => x.agentsmd);
      let iFirstUser = kittyst.logs.findIndex(x => x.role === 'user');
      let msg = { role: 'user', content: `<user_instructions>${agentsmd}</user_instructions>`, agentsmd: true };
      if (iPrev >= 0) kittyst.logs.splice(iPrev, 1, msg);
      else kittyst.logs.splice(iFirstUser >= 0 ? iFirstUser - 1 : kittyst.logs.length - 1, 0, msg);
    } catch (err) {
      if (!err.toString().includes('ENOENT')) throw err;
    }
  }

  kittyst.logs.push({ role: 'user', content: text });
  let ac = ctrl.startCompletion();

  // Fresh typeahead row under the status/reply (user prompt already committed on Enter).
  if (threads) {
    rotateRepl();
    ctrl.showPrompt?.();
  }

  // Pulsing crystal (Grok Build diamonds: ◆ ◈ ◇)
  let crystalFrames = ['\u25C6', '\u25C8', '\u25C7', '\u25C8'];
  let thinkingStream = null;
  let thinkingTimer = null;
  let thinkingFrame = 0;
  let thinkingPhase = 'waiting'; // waiting → thinking → done
  let thinkingStartedAt = Date.now();
  let reportLabel = null;
  let reportAt = 0;
  let REPORT_TTL_MS = 3500;
  // Parallel tools enqueue; paintThinking pumps one flash every REPORT_HOLD_MS.
  let REPORT_HOLD_MS = 400;
  let reportQueue = [];
  let toolBatchActive = false;
  let injectQueue = [];
  let acceptDeltas = true;
  let textEmitted = false;
  let uiStreamedText = false;
  let aborted = false;
  let formatThoughtDuration = ms => {
    let totalSec = Math.max(0, Math.round(ms / 1000));
    let m = Math.floor(totalSec / 60);
    let s = totalSec % 60;
    if (m <= 0) return `Thought for ${s}s`;
    if (s <= 0) return `Thought for ${m}m`;
    return `Thought for ${m}m ${s}s`;
  };
  let truncateReport = msg => {
    let t = String(msg ?? '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    if (t.length <= STATUS_MAX) return t;
    return t.slice(0, STATUS_MAX - 1) + '\u2026';
  };
  let takeNextReport = () => {
    if (!reportQueue.length) return false;
    reportLabel = reportQueue.shift();
    reportAt = Date.now();
    return true;
  };
  let paintThinking = () => {
    if (!thinkingStream || !threads.resolve(thinkingStream)) return;
    let frame = crystalFrames[thinkingFrame++ % crystalFrames.length];
    // Advance the queue when the current flash has been up long enough.
    if (reportQueue.length && (!reportLabel || Date.now() - reportAt >= REPORT_HOLD_MS)) {
      takeNextReport();
    } else if (
      reportLabel &&
      !toolBatchActive &&
      !reportQueue.length &&
      Date.now() - reportAt >= REPORT_TTL_MS
    ) {
      // Hold the last tool flash until the whole batch resolves; only then TTL → Thinking.
      reportLabel = null;
    }
    let label = reportLabel
      || (thinkingPhase === 'waiting' ? 'Waiting for response...'
        : thinkingPhase === 'responding' ? 'Responding...'
        : 'Thinking...');
    threads.setText(thinkingStream, `${frame} ${label}`);
  };
  let markThinking = () => {
    if (thinkingPhase !== 'waiting') return;
    thinkingPhase = 'thinking';
    paintThinking();
  };
  let markResponding = () => {
    if (thinkingPhase === 'responding' || thinkingPhase === 'done') return;
    thinkingPhase = 'responding';
    paintThinking();
  };
  let clearReport = () => {
    reportQueue.length = 0;
    reportLabel = null;
    reportAt = 0;
  };
  let report = msg => {
    let label = truncateReport(msg);
    if (!label) return;
    if (interactive) {
      if (thinkingPhase === 'waiting') thinkingPhase = 'thinking';
      reportQueue.push(label);
      // First / overdue flash paints immediately so fast tools still show status.
      if (!reportLabel || Date.now() - reportAt >= REPORT_HOLD_MS) takeNextReport();
      paintThinking();
      return;
    }
    if (opts.dbg && !opts.pipe) console.log(label);
  };
  /** Wait until queued status flashes have been shown (before the next HTTP roundtrip). */
  let flushReports = async () => {
    if (!interactive) return;
    while (reportQueue.length || (reportLabel && Date.now() - reportAt < REPORT_HOLD_MS)) {
      paintThinking();
      await new Promise(r => setTimeout(r, 50));
      if (!thinkingStream || !threads.resolve(thinkingStream)) return;
    }
  };
  activeReport = report;
  let startThinking = () => {
    if (!threads || thinkingStream) return;
    thinkingPhase = 'waiting';
    thinkingStartedAt = Date.now();
    thinkingFrame = 0;
    clearReport();
    // Sit below the response and above the REPL: [agent?, thinking, repl]
    thinkingStream = threads.open({ before: currentRepl });
    paintThinking();
    thinkingTimer = setInterval(paintThinking, 280);
  };
  /** Drop the live status row without pinning "Thought for …". */
  let clearThinking = () => {
    clearReport();
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = null;
    }
    if (!thinkingStream) return;
    if (threads.resolve(thinkingStream)) {
      try { thinkingStream.end(); } catch { /* already ended */ }
    }
    thinkingStream = null;
  };
  let stopThinking = () => {
    // End-of-turn always wins over the report TTL.
    clearReport();
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = null;
    }
    if (!thinkingStream) return;
    let resolved = threads.resolve(thinkingStream);
    if (resolved) {
      // Final status stays in scrollback under the reply, then the live row goes away.
      let msg = `\u25C6 ${formatThoughtDuration(Date.now() - thinkingStartedAt)}`;
      threads.setText(thinkingStream, msg);
      threads.commit(thinkingStream);
    } else {
      try { thinkingStream.end(); } catch { /* already ended */ }
    }
    thinkingStream = null;
    thinkingPhase = 'done';
  };
  /** Ctrl-C: pin `◆ Aborted` where the status line was (not a stray `>`). */
  let abortThinking = () => {
    clearReport();
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = null;
    }
    if (!thinkingStream) return;
    let resolved = threads.resolve(thinkingStream);
    if (resolved) {
      threads.setText(thinkingStream, `\u25C6 Aborted`);
      threads.commit(thinkingStream);
    } else {
      try { thinkingStream.end(); } catch { /* already ended */ }
    }
    thinkingStream = null;
    thinkingPhase = 'done';
  };

  // Layout while live: [reasoning…, agent?, status, repl]
  let reasoningStream = null;
  let ensureReasoning = () => {
    if (!threads) return null;
    if (!reasoningStream) {
      reasoningStream = threads.open({
        commitOnEnd: true,
        before: thinkingStream || currentRepl,
      });
    }
    return reasoningStream;
  };
  let finishReasoning = () => {
    if (!reasoningStream) return;
    reasoningStream.end();
    reasoningStream = null;
  };

  let agentStream = null;
  let ensureAgent = () => {
    if (!threads) return output;
    // Seal any open reasoning block so the final reply sits after it.
    finishReasoning();
    if (!agentStream) {
      agentStream = threads.open({
        commitOnEnd: true,
        // Above the thinking row (or the REPL if thinking is already gone).
        before: thinkingStream || currentRepl,
      });
    }
    return agentStream;
  };
  let finishAgent = () => {
    finishReasoning();
    if (!agentStream) return;
    agentStream.end();
    agentStream = null;
  };

  /** Restore a single editable REPL with `value` (discards the empty typeahead row). */
  let restoreRepl = value => {
    if (!threads) return;
    if (currentRepl) {
      try { currentRepl.end(); } catch { /* already ended */ }
    }
    currentRepl = threads.open({ line: true });
    replOut = currentRepl;
    activePrompter?.setOutput?.(currentRepl);
    if (value != null && value !== '') ctrl.setInput?.(value);
    else {
      activePrompter?.clearInput?.();
      ctrl.showPrompt?.();
    }
  };

  /** Before the REPL line pins: keep streamed text above the new prompt. */
  let handleBusyBeforeLine = () => {
    acceptDeltas = false;
    finishAgent(); // also seals reasoning
    clearThinking();
  };

  /** After the REPL line pins: queue inject and open a fresh bottom prompt stack. */
  let handleBusyPrompt = line => {
    if (!line) return;
    injectQueue.push(line);
    if (threads) {
      rotateRepl();
      ctrl.showPrompt?.();
    }
    startThinking();
    textEmitted = false;
  };

  startThinking();
  if (interactive) {
    ctrl.setBusyBeforeLineHandler?.(handleBusyBeforeLine);
    ctrl.setBusyLineHandler?.(handleBusyPrompt);
    ctrl.setBusyAbortHandler?.(() => {
      aborted = true;
      acceptDeltas = false;
      finishAgent();
      if (thinkingPhase === 'waiting') {
        // Quiet abort: drop status, erase the Enter-pinned prompt, restore one live REPL.
        clearThinking();
        let last = kittyst.logs.at(-1);
        let content = last?.content;
        let same =
          last?.role === 'user' &&
          (content === text || (Array.isArray(content) && content.length === 1 && content[0] === text));
        if (same) kittyst.logs.pop();
        // End typeahead first so uncommitLast's clearOverlay sees a clean stack,
        // then erase the scrollback pin and repaint `> text` as the sole live row.
        if (currentRepl) {
          try { currentRepl.end(); } catch { /* already ended */ }
          currentRepl = null;
        }
        threads?.uncommitLast?.();
        restoreRepl(text);
      } else {
        abortThinking();
        restoreRepl('');
      }
    });
    // Ctrl-D while busy: ◆ Aborted, drop typeahead (no "> typed text"), then quit.
    ctrl.setBusyQuitHandler?.(() => {
      aborted = true;
      acceptDeltas = false;
      finishAgent();
      abortThinking();
      if (currentRepl) {
        try { currentRepl.end(); } catch { /* already ended */ }
        currentRepl = null;
      }
    });
  }

  try {
    let completionOptions = {
      ...kittyst.options,
      instructions: kittyst.options.model.startsWith('oai:') && kittyst.options.instructions,
      preamble: () => preambles.map(x => typeof x === 'function' ? x() : x).flat(),
      automedia: opts.automedia,
      images: opts.images,
      cli: true,
      tools,
      report,
      toolBatch: active => {
        toolBatchActive = !!active;
        if (!toolBatchActive) paintThinking();
      },
      absorbInjects: () => injectQueue.splice(0, injectQueue.length),
      flushReports,
      beginIteration: () => {
        acceptDeltas = true;
        textEmitted = false;
        uiStreamedText = false;
        finishReasoning();
        // Drop sticky Ran:/Calling: so the next HTTP wait shows Waiting/Thinking.
        // core awaits flushReports after tools, so flashes are not cancelled.
        clearReport();
        paintThinking();
      },
      metanull: opts.meta && (({ name, ...spec }) => {
        kittyst.metatools[name] = spec;
        opts.dbg && report(`META: ${name} defined`);
      }),
      metainvoke: (name, args) => opts.dbg && report(`META: ${name}`),
      reasoning: kittyst.options.reasoning && {
        ...kittyst.options.reasoning,
        callback: (kind, x) => {
          let chunk = typeof x === 'string' ? x : '';
          if (threads) {
            if (!acceptDeltas) return;
            if (kind === 'delta') {
              if (!chunk) return;
              markThinking();
              ensureReasoning().write(chunk);
            } else if (kind === 'done') {
              // Non-stream / summary-only: one shot into a fresh thread.
              if (chunk && !reasoningStream) {
                markThinking();
                ensureReasoning().write(chunk);
              }
              finishReasoning();
            }
            return;
          }
          if (kind === 'done' && chunk && !opts.pipe) console.log(chunk);
        },
      },

      stream: opts.stream,
      narration: text => {
        finishAgent();
        if (uiStreamedText && threads) return;
        process.stdout.write('\n\x1b[2m' + text + '\x1b[0m\n');
      },
      subagent: (description, name) => {
        finishAgent();
        let preview = description.slice(0, 60).replace(/\n/g, ' ');
        process.stdout.write('\n\x1b[2m↳ ' + name + ': ' + preview + '…\x1b[0m\n');
        report(`subagent: ${name}`);
      },
      subagents: opts.subagents,
      text: (kind, x) => {
        if (threads) {
          if (kind === 'delta') {
            if (!acceptDeltas) return;
            markResponding();
            ensureAgent().write(x);
            textEmitted = true;
            uiStreamedText = true;
          } else if (kind === 'done') {
            finishAgent();
          }
          return;
        }
        if (kind !== 'delta') return;
        !textEmitted && console.log();
        output.write(x);
        textEmitted = true;
      },
      img: (_, x) => {
        finishAgent();
        if (interactive) report(`IMAGE GENERATED`);
        else {
          console.log();
          !opts.pipe ? console.log(`\n🤖 IMAGE GENERATED:`, x) : console.log(x);
        }
      },
      checkpoint: () => {
        if (!fname) return;
        let logs = kittyst.logs.filter(x => !x.instructions && !x.agentsmd);
        writeFileSync(fname, JSON.stringify({ ...kittyst, logs }, null, 2));
      },
      dbg: opts.dbg,
      signal: ac.signal,
    };

    let runner = manager
      ? () => manager({
          logs: kittyst.logs,
          state: kittyst,
          prompt: text,
          options: completionOptions,
          completion,
          dispatch(innerLogs = kittyst.logs, overrides = {}) {
            let merged = { ...completionOptions, ...overrides };
            return completion(innerLogs, merged);
          },
        })
      : () => completion(kittyst.logs, completionOptions);

    await runner();

    finishAgent();
    if (!aborted) stopThinking();
    if (opts.stream && !threads) console.log();
    else if (!opts.stream) {
      const last = kittyst.logs.at(-1);
      if (last?.role === 'assistant') {
        let msg = last.content .map(x => typeof x === 'string' ? x : (x.url && `Media URL: ${x.url}`) ?? (x.data && `JSON: ${JSON.stringify(x.data, null, 2)}`)) .join('\n\n');
        !opts.pipe ? console.log(`\n🤖 ASSISTANT:`, msg) : console.log('\n' + msg);
      }
    }
  } catch (err) {
    if (ac.signal.aborted || err?.name === 'AbortError' || String(err).includes('AbortError')) {
      aborted = true;
    } else {
      console.error(err);
    }
  } finally {
    finishAgent();
    activeReport = () => {};
    // Ctrl-C already cleaned the status / restored REPL; don't pin Thought-for again.
    if (aborted) {
      if (thinkingStream) {
        if (thinkingPhase === 'waiting') clearThinking();
        else abortThinking();
      }
    } else {
      stopThinking();
    }
    ctrl.endCompletion();
  }
}

async function readAllStdin() {
  let chunks = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// KITTY_ONESHOT=1: kittyd feeds the whole stdin as one prompt, then the process exits.
if (process.env.KITTY_ONESHOT === '1') {
  let text = (await readAllStdin()).trim();
  if (text) {
    await runTurn(text, {
      startCompletion() { return new AbortController(); },
      endCompletion() {},
    });
  }
  process.exit(0);
}

let prompt = prompter({
  prompt: '> ',
  pipe: opts.pipe ?? !process.stdin.isTTY,
  output: replOut,
});
activePrompter = prompt;
// Raw mode usually handles Ctrl-C via keypress; this catches cooked-mode ^C (no exit).
process.on('SIGINT', () => {
  activePrompter?.handleSigint?.();
});

/* --------------------------------------------------
 * REPL loop
 * -------------------------------------------------- */
!opts.pipe && (fname ? console.log('Now working on:', fname) : console.log(`Now working ephemeral.`));
console.log();

while (true) {
  // Blank spacer only when Threads is not managing the live overlay.
  if (!threads && (!opts.pipe || kittyst.logs.some(x => x.role === 'user'))) console.log();
  const text = await prompt.ask();
  if (text == null) break;
  if (!text) continue;
  await runTurn(text, prompt);
}

prompt.close();
// Clean exit: two trailing newlines, then leave (one Ctrl-D used to hang on open handles).
try { output.write('\n\n'); } catch { /* ignore */ }
try { threads?.close?.(); } catch { /* ignore */ }
process.exit(0);
