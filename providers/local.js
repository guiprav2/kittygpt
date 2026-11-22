// providers/local.js — Ollama via OpenAI-compatible chat completions (reuses oail).
import oail from './oail.js';
import { openaiError } from './errors.js';

/** Resolve Ollama base URL from $OLLAMA_HOST (scheme optional; default http://127.0.0.1:11434). */
function ollamaBase() {
  let host = globalThis.process?.env?.OLLAMA_HOST || 'http://127.0.0.1:11434';
  if (!/^https?:\/\//i.test(host)) host = 'http://' + host;
  return host.replace(/\/$/, '');
}

export default {
  ...oail,
  name: 'Ollama',
  parseError: (status, body, headers) => openaiError(status, body, headers, 'Ollama'),
  get endpoint() { return `${ollamaBase()}/v1/chat/completions`; },
  get modelsEndpoint() { return `${ollamaBase()}/v1/models`; },
  // Local Ollama ignores the key; cloud (ollama.com) uses $OLLAMA_API_KEY.
  get key() { return globalThis.process?.env?.OLLAMA_API_KEY || 'ollama'; },
};
