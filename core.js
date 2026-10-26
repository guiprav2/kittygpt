// core.js
import oai from './providers/oai.js';
import xai from './providers/xai.js';
import oail from './providers/oail.js';
import { createImageTools } from './image_tools.js';

export { createImageTools };

export function attachImageTools(opts = {}) {
  if (opts.images === false) return opts;
  let original = opts.tools;
  let extra = createImageTools({
    cli: !!opts.cli,
    model: typeof opts.model === 'function' ? opts.model : () => opts.model,
    imageModel: opts.imageModel,
  });
  let tools = () => {
    let current = typeof original === 'function' ? original() : original;
    let t = { ...(current || {}) };
    if (!t.image_analyze) t.image_analyze = extra.image_analyze;
    if (!t.image_edit) t.image_edit = extra.image_edit;
    return t;
  };
  return { ...opts, tools };
}
let { lookup: mimeLookup } = await (typeof process !== 'undefined' && process.versions?.node
  ? import('mrmime')
  : import('https://esm.sh/mrmime'));

let arrayify = x => Array.isArray(x) ? x : [x];
let STATUS_MAX = 64;

let providerMap = { oai, xai, oail };

function resolveProvider(model) {
  let [prov, ...rest] = model.split(':');
  let cmodel = rest.join(':');
  let provider = providerMap[prov];
  if (!provider) throw new Error(`Unknown provider: ${prov}`);
  return { provider, cmodel };
}

/** Compact single-line preview: `{ x: 1, reason: "Long text" }`. */
function previewValue(v, depth = 0) {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v === 'function') return '[Function]';
  if (depth > 3) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) {
    return `[${v.map(x => previewValue(x, depth + 1)).join(', ')}]`;
  }
  if (typeof v === 'object') {
    let parts = Object.entries(v).map(([k, val]) => `${k}: ${previewValue(val, depth + 1)}`);
    return `{ ${parts.join(', ')} }`;
  }
  try {
    return String(v);
  } catch {
    return '[unprintable]';
  }
}

/** `Calling name { args } ...` — fixed trailing ellipsis; trim args to fit STATUS_MAX. */
function formatToolCalling(name, args) {
  let prefix = `Calling ${name} `;
  let suffix = ' ...';
  let budget = STATUS_MAX - prefix.length - suffix.length;
  let body = previewValue(args ?? {});
  if (body.length > budget) body = body.slice(0, Math.max(0, budget));
  return prefix + body + suffix;
}

/** `Called name: result` — ellipsis only if result was truncated. */
function formatToolCalled(name, result) {
  let prefix = `Called ${name}: `;
  let budget = STATUS_MAX - prefix.length;
  let body = previewValue(result);
  if (body.length > budget) {
    let ell = '\u2026';
    body = body.slice(0, Math.max(0, budget - ell.length)) + ell;
  }
  return prefix + body;
}

let silentTools = new Set(['shell', 'update_plan']);

export async function runTools(calls, toolset, opts) {
  let report = typeof opts.report === 'function' ? opts.report : () => {};
  let shouldReport = name => !silentTools.has(name);
  opts.toolBatch?.(true);
  try {
    let execute = async call => {
      try {
        if (call.name === 'define_tool') {
          return await opts.metanull?.({
            meta: true,
            name: call.args.tool_name,
            description: call.args.tool_description,
            parameters: call.args.parameters_schema,
          });
        }
        if (toolset?.[call.name]?.meta) return await opts.metainvoke?.(call.name, call.args);
        if (call.name === 'spawn_agent' && opts.subagents) return await spawnAgent(call.args, opts);
        // shell reports Running:/Ran:; update_plan stays off the status line
        if (shouldReport(call.name)) report(formatToolCalling(call.name, call.args));
        try {
          let ret = await toolset?.[call.name]?.handler?.(call.args);
          if (shouldReport(call.name)) report(formatToolCalled(call.name, ret));
          return ret;
        } catch (err) {
          if (shouldReport(call.name)) report(formatToolCalled(call.name, err?.message || String(err)));
          throw err;
        }
      } catch (err) {
        return { success: false, error: err.toString() };
      }
    };
    return await Promise.all(calls.map(execute));
  } finally {
    opts.toolBatch?.(false);
  }
}

export async function spawnAgent({ name, description, prompt, instructions, model }, parentOpts) {
  parentOpts.subagent?.(description || prompt, name);
  let subLogs = [{ type: 'message', role: 'user', content: [prompt] }];
  let resolvedModel = !model ? parentOpts.model
    : model.includes(':') ? model
    : parentOpts.model.split(':')[0] + ':' + model;
  let [resultLogs] = await run(subLogs, {
    ...parentOpts,
    model: resolvedModel,
    instructions: instructions !== undefined ? instructions : parentOpts.instructions,
    subagent: undefined,
    text: undefined,
    img: undefined,
    narration: text => parentOpts.narration?.('\x1b[2m[' + name + ']\x1b[0m ' + text),
  });
  let last = resultLogs.at(-1);
  return last?.content?.join?.('\n') || 'No response';
}

function automedia(x) {
  if (!Array.isArray(x.content)) return x;
  let media = [];
  for (let part of x.content) {
    if (typeof part !== 'string') continue;
    let urls = part.match(/\bhttps?:\/\/[^\s<>"']+/gi);
    if (!urls) continue;
    for (let url of urls) {
      let mime = mimeLookup(url);
      if (!mime) continue;
      if (mime.startsWith('image/')) media.push({ type: 'img', url });
      else if (mime.startsWith('audio/')) media.push({ type: 'audio', url });
      else if (mime.startsWith('video/')) media.push({ type: 'video', url });
    }
  }
  if (!media.length) return x;
  return { ...x, content: [...x.content, ...media] };
}

export async function run(logs, opts = {}) {
  opts = attachImageTools(opts);
  let model = opts.model || 'oai:gpt-5';
  let { provider, cmodel } = resolveProvider(model);
  let resolvedOpts = { ...opts, cmodel };

  let toolResults = [];
  let signal = opts.signal;

  function checkAbort() {
    if (!signal?.aborted) return false;
    if (signal.reason != null) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
    return true;
  }

  // Normalize logs
  for (let [i, x] of logs.entries()) {
    if (x.type) continue;
    if (!Array.isArray(x.content)) x.content = [x.content];
    logs[i] = { type: 'message', ...x };
  }

  // Automedia expansion
  if (opts.automedia) {
    for (let i = 0; i < logs.length; i++) {
      if (logs[i].role !== 'user') continue;
      let expanded = automedia(logs[i]);
      if (expanded !== logs[i]) logs[i] = expanded;
    }
  }

  let msgs = logs.flatMap(m => provider.fmt(m)).filter(Boolean);
  let toolset = typeof opts.tools === 'function' ? opts.tools() : opts.tools;

  /** Mid-loop user prompts queued by the UI; append into logs/msgs without aborting. */
  function absorbInjects() {
    let batch = opts.absorbInjects?.();
    if (!batch?.length) return false;
    for (let text of batch) {
      let userMsg = { type: 'message', role: 'user', content: Array.isArray(text) ? text : [String(text)] };
      if (opts.automedia) userMsg = automedia(userMsg);
      logs.push(userMsg);
      msgs.push(...arrayify(provider.fmt(userMsg)));
    }
    return true;
  }

  while (true) {
    if (checkAbort()) return [logs, ...toolResults];

    opts.beginIteration?.();
    absorbInjects();

    let useStream = (opts.stream ?? true) && provider.supportsStreamingWithTools !== false;
    let payload = provider.buildPayload(msgs, opts.preamble, { ...resolvedOpts, stream: useStream });
    let headers = provider.buildHeaders(resolvedOpts);

    let res = await fetch(opts.endpoint || provider.endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal });

    // ── Streaming path ─────────────────────────────────────────
    if (useStream && !res.headers.get('content-type')?.startsWith?.('application/json')) {
      if (!res.body) throw new Error('Missing streaming body');

      let assembled = [];
      let pendingCalls = [];
      let toolsInvoked = false;

      await provider.stream(res.body, {
        text: (kind, chunk) => {
          if (kind === 'delta') assembled.push(chunk);
          opts.text?.(kind, chunk);
        },
        reasoning: (kind, chunk) => {
          if (kind === 'done') {
            let msg = { type: 'reasoning', summary: [{ type: 'summary_text', text: chunk }] };
            logs.push(msg);
            msgs.push(...arrayify(provider.fmt(msg)));
          }
          opts.reasoning?.callback?.(kind, chunk);
        },
        tool: async (_, wireCall) => {
          toolsInvoked = true;
          let internal = provider.defmt(wireCall);
          logs.push(internal);
          msgs.push(wireCall);
          pendingCalls.push({ wire: wireCall, call: internal.calls[0] });
        },
      });

      // Execute all tool calls in parallel
      if (pendingCalls.length) {
        let rawCalls = pendingCalls.map(p => p.call);
        let outputs = await runTools(rawCalls, toolset, resolvedOpts);
        for (let [i, { call }] of pendingCalls.entries()) {
          let output = outputs[i] ?? 'OK';
          toolResults.push({ name: call.name, args: call.args, output });
          let resultMsg = { type: 'tool_call_result', call: call.call, output };
          logs.push(resultMsg);
          msgs.push(...arrayify(provider.fmt(resultMsg)));
        }
        opts.checkpoint?.(logs);
        await opts.flushReports?.();
      }

      let text = assembled.join('');
      if (text) {
        let assistantMsg = { type: 'message', role: 'assistant', content: [text] };
        logs.push(assistantMsg);
        msgs.push(...arrayify(provider.fmt(assistantMsg)));
        if (toolsInvoked) {
          opts.narration?.(text);
        } else {
          opts.checkpoint?.(logs);
          // Pending mid-loop prompts keep the agent cycle alive.
          if (absorbInjects()) continue;
          return [logs, ...toolResults];
        }
      }

      opts.checkpoint?.(logs);
      continue;
    }

    // ── Non-streaming path ─────────────────────────────────────
    let data = await res.json();
    let report = typeof resolvedOpts.report === 'function' ? resolvedOpts.report : () => {};
    if (!data.output && !data.choices) { report('Invalid response'); throw new Error('Invalid response'); }

    // Responses API (oai / xai)
    if (data.output) {
      let allCalls = [];
      let assistantText = null;

      for (let item of data.output) {
        if (checkAbort()) return [logs, ...toolResults];
        let internal = provider.defmt(item);

        if (internal.type === 'reasoning') {
          internal.summary.filter(s => s.type === 'summary_text').forEach(s => opts.reasoning?.callback?.('done', s.text));
          delete internal.id;
          logs.push(internal);
          msgs.push(...arrayify(provider.fmt(internal)));
          continue;
        }
        if (internal.type === 'tool_call') {
          logs.push(internal);
          msgs.push(...arrayify(provider.fmt(internal)));
          allCalls.push(...internal.calls);
          continue;
        }
        if (internal.type === 'message') {
          logs.push(internal);
          msgs.push(...arrayify(provider.fmt(internal)));
          assistantText = internal.content.join('');
          opts.text?.('done', internal.content);
          continue;
        }
      }

      if (allCalls.length) {
        let outputs = await runTools(allCalls, toolset, resolvedOpts);
        for (let [i, call] of allCalls.entries()) {
          let output = outputs[i] ?? 'OK';
          toolResults.push({ name: call.name, args: call.args, output });
          let resultMsg = { type: 'tool_call_result', call: call.call, output };
          logs.push(resultMsg);
          msgs.push(...arrayify(provider.fmt(resultMsg)));
        }
        opts.checkpoint?.(logs);
        await opts.flushReports?.();
        if (assistantText) opts.narration?.(assistantText);
        continue;
      }

      opts.checkpoint?.(logs);
      let last = logs.at(-1);
      if (last?.type === 'message' && last.role === 'assistant') {
        if (absorbInjects()) continue;
        return [logs, ...toolResults];
      }
      continue;
    }

    // Chat Completions (oail)
    if (data.choices) {
      let msg = data.choices?.[0]?.message;
      if (!msg) { report('Invalid response'); throw new Error('Invalid response'); }
      if (msg.role === 'assistant' && !msg.content?.trim()) { report('LLM got lazy, retrying...'); continue; }

      let internal = provider.defmt(msg);
      logs.push(internal);
      msgs.push(...arrayify(provider.fmt(internal)));

      if (internal.type === 'tool_call') {
        let outputs = await runTools(internal.calls, toolset, resolvedOpts);
        for (let [i, call] of internal.calls.entries()) {
          let output = outputs[i] ?? 'OK';
          toolResults.push({ name: call.name, args: call.args, output });
          let result = { type: 'tool_call_result', call: call.call, output };
          logs.push(result);
          msgs.push(...arrayify(provider.fmt(result)));
        }
        opts.checkpoint?.(logs);
        await opts.flushReports?.();
        continue;
      }

      opts.checkpoint?.(logs);
      if (absorbInjects()) continue;
      return [logs, ...toolResults];
    }
  }
}
