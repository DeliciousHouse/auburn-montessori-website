// The school's website chat. One public endpoint, no tools, no database, no access to anything but public school text.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { loadKnowledge } from './knowledge.mjs';

export const MODEL = 'claude-haiku-5-5';
// Claude API list prices and model limits: platform.claude.com/docs/en/models/haiku-5-5/overview
const PRICE = { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 };
const LONG_CONTEXT = 100_000;
const LONG_CONTEXT_MULTIPLIER = 5;
const US_MULTIPLIER = 1.1;
const MAX_INPUT = 1_000_000;
const MAX_OUTPUT = 3000;
const USD_UNITS = 1e10; // Keep the ledger exact to a tenth of a nanodollar, including regional rates.
// Reserve against the full 1M-token context at the highest applicable input rate (5m cache writes).
const REQUEST_RESERVE = Math.ceil((MAX_INPUT * PRICE.cacheWrite + MAX_OUTPUT * PRICE.output) *
  LONG_CONTEXT_MULTIPLIER * US_MULTIPLIER * (USD_UNITS / 1e6)) / USD_UNITS;
const MAX_CHARS = 500; // one question
const MAX_TURNS = 9; // messages sent along, the new question included
const PER_HOUR = 20; // questions per visitor address
const HOUR = 3_600_000;

export function costOf(usage) {
  const { input_tokens: input, cache_creation_input_tokens, cache_read_input_tokens, output_tokens: output, inference_geo } = usage;
  const write = cache_creation_input_tokens ?? 0;
  const read = cache_read_input_tokens ?? 0;
  if (![input, write, read, output].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new TypeError('Invalid model usage');
  }
  const tier = input + write + read > LONG_CONTEXT ? LONG_CONTEXT_MULTIPLIER : 1;
  const region = inference_geo === 'global' ? 1 : US_MULTIPLIER;
  const cost = (input * PRICE.input + write * PRICE.cacheWrite + read * PRICE.cacheRead + output * PRICE.output) * tier * region / 1e6;
  return Math.round(cost * USD_UNITS) / USD_UNITS;
}

export function cleanMessages(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TURNS || value.length % 2 === 0) return null;
  const messages = [];
  for (const [i, item] of value.entries()) {
    const role = i % 2 ? 'assistant' : 'user';
    const content = typeof item?.content === 'string' ? item.content.trim() : '';
    if (item?.role !== role || !content || content.length > (role === 'user' ? MAX_CHARS : 2000)) return null;
    messages.push({ role, content });
  }
  return messages;
}

// Langfuse keeps the question, so take out what identifies a person first.
export function redact(text) {
  return text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/[+(]*\d[\d\s().-]{7,}\d/g, (match) => (match.replace(/\D/g, '').length >= 10 ? '[number]' : match));
}

export function createLimiter(limit = PER_HOUR, now = Date.now) {
  const seen = new Map();
  return (address) => {
    const since = now() - HOUR;
    for (const [key, times] of seen) if (times.at(-1) <= since) seen.delete(key);
    const times = (seen.get(address) ?? []).filter((time) => time > since);
    if (times.length >= limit) return false;
    seen.set(address, [...times, now()]);
    return true;
  };
}

export function createBudget(file, cap, now = () => new Date()) {
  const month = () => now().toISOString().slice(0, 7);
  const units = (usd) => {
    const value = Math.round(usd * USD_UNITS);
    if (!Number.isFinite(usd) || usd < 0 || !Number.isSafeInteger(value)) throw new TypeError('Invalid chat budget');
    return value;
  };
  const capUnits = units(cap);
  let state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { month: month(), spent: 0 };
  units(state.spent);
  const current = () => {
    const key = month();
    return state.month === key ? state : (state = { month: key, spent: 0 });
  };
  const save = (month, spent) => {
    const next = { month, spent: spent / USD_UNITS };
    writeFileSync(`${file}.tmp`, JSON.stringify(next));
    renameSync(`${file}.tmp`, file);
    state = next;
  };
  return {
    left: () => (capUnits - units(current().spent)) / USD_UNITS,
    add(cost) {
      const { month, spent } = current();
      save(month, units(spent) + units(cost));
    },
    reserve(cost) {
      const { month, spent } = current();
      const reserved = units(cost);
      if (reserved > capUnits - units(spent)) return null;
      save(month, units(spent) + reserved);
      // A failed or interrupted call may still be billed; only known usage gives a refund.
      return (actual) => {
        const active = current();
        if (active.month === month) save(month, units(active.spent) - reserved + units(actual));
      };
    }
  };
}

function trace(config, { session, question, answer, usage, cost, start, stop }) {
  if (!config?.publicKey) return Promise.resolve();
  const attribute = (key, value) => ({ key, value: typeof value === 'number' ? { doubleValue: value } : { stringValue: String(value) } });
  const span = {
    traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), name: 'school-chat', kind: 1,
    startTimeUnixNano: `${start}000000`, endTimeUnixNano: `${Date.now()}000000`,
    attributes: Object.entries({
      'langfuse.environment': 'auburn-school-chat', 'langfuse.trace.name': 'school-chat', 'langfuse.session.id': session,
      'langfuse.observation.type': 'generation', 'langfuse.observation.model.name': MODEL,
      'langfuse.observation.input': redact(question), 'langfuse.observation.output': redact(answer),
      'langfuse.observation.usage_details': JSON.stringify({
        input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? 0, cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0
      }),
      'langfuse.observation.cost_details': JSON.stringify({ total: cost }),
      'langfuse.observation.metadata.stop_reason': stop
    }).map(([key, value]) => attribute(key, value))
  };
  return fetch(`${config.baseUrl}/api/public/otel/v1/traces`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json', 'x-langfuse-ingestion-version': '4',
      authorization: `Basic ${Buffer.from(`${config.publicKey}:${config.secretKey}`).toString('base64')}`
    },
    body: JSON.stringify({ resourceSpans: [{
      resource: { attributes: [attribute('service.name', 'auburn-school-chat')] },
      scopeSpans: [{ scope: { name: 'auburn-school-chat' }, spans: [span] }]
    }] })
  }).then((r) => { if (!r.ok) console.error('langfuse', r.status); }, (error) => console.error('langfuse', error.name));
}

export function createApp({ client, knowledge, budget, allow = createLimiter(), langfuse, log = trace }) {
  const { system, links, site } = knowledge;
  const school = `Please call the school at ${site.phone} or email ${site.email}.`;
  const resting = { error: `The chat is resting right now. ${school}` };
  const ready = () => Boolean(client) && budget.left() >= REQUEST_RESERVE;
  const format = { type: 'json_schema', schema: {
    type: 'object', additionalProperties: false, required: ['answer', 'links'],
    properties: { answer: { type: 'string' }, links: { type: 'array', items: { type: 'string', enum: Object.keys(links) } } }
  } };

  async function ask(messages, session, settle) {
    const start = Date.now();
    const today = new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', dateStyle: 'full' });
    const question = messages.at(-1).content;
    const response = await client.messages.create({
      model: MODEL, max_tokens: MAX_OUTPUT, service_tier: 'standard_only',
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'medium', format },
      messages: [...messages.slice(0, -1), { role: 'user', content: `<today>${today}</today>\n<question>${question}</question>` }]
    });
    const cost = costOf(response.usage);
    settle(cost);
    if (cost > REQUEST_RESERVE) throw new RangeError('Model cost exceeded its reservation');
    let result = { answer: `I can't help with that here. ${school}`, links: [] };
    if (response.stop_reason === 'end_turn') {
      const parsed = JSON.parse(response.content.find(({ type }) => type === 'text')?.text ?? '{}');
      if (typeof parsed.answer === 'string' && parsed.answer.trim()) {
        const paths = [...new Set(Array.isArray(parsed.links) ? parsed.links : [])].filter((path) => Object.hasOwn(links, path));
        result = { answer: parsed.answer.trim(), links: paths.slice(0, 2).map((href) => ({ href, label: links[href] })) };
      }
    }
    void log(langfuse, { session, question, answer: result.answer, usage: response.usage, cost, start, stop: response.stop_reason });
    return result;
  }

  return createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.url !== '/api/chat') return send(404, { error: 'Not found' });
      if (request.method === 'GET') return send(200, { ready: ready() });
      if (request.method !== 'POST') return send(405, { error: 'Not allowed' });
      if (!request.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'Send JSON' });
      if (!ready()) return send(503, resting);
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) {
        body += chunk;
        if (body.length > 20_000) { send(413, { error: 'That message is too long.' }); return request.destroy(); }
      }
      let input;
      try { input = JSON.parse(body); } catch { return send(400, { error: 'Send JSON' }); }
      const messages = cleanMessages(input?.messages);
      if (!messages) return send(400, { error: `Please keep each question under ${MAX_CHARS} characters.` });
      if (!allow(request.headers['x-real-ip'] ?? request.socket.remoteAddress)) {
        return send(429, { error: `That's a lot of questions in one hour. ${school}` });
      }
      const session = /^[\w-]{8,64}$/.test(input.session) ? input.session : 'none';
      const settle = budget.reserve(REQUEST_RESERVE);
      if (!settle) return send(503, resting);
      return send(200, await ask(messages, session, settle));
    } catch (error) {
      console.error('chat', error instanceof Anthropic.APIError ? `${error.name} ${error.status}` : error.name);
      if (!response.headersSent) send(502, { error: `Something went wrong. ${school}` });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // One JSON file, readable only by this service: { "anthropicApiKey", "monthlyCapUsd", "langfuse": { "baseUrl", "publicKey", "secretKey" } }
  const file = process.env.CHAT_CONFIG ?? '/run/chat/config.json';
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!config.anthropicApiKey) console.error('no API key: the chat stays hidden');
  const app = createApp({
    client: config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey, timeout: 30_000, maxRetries: 0 }) : null,
    knowledge: loadKnowledge(pathToFileURL(process.env.CHAT_DATA ?? '/app/data/')),
    budget: createBudget(process.env.CHAT_BUDGET_FILE ?? '/state/budget.json', config.monthlyCapUsd ?? 5),
    langfuse: config.langfuse
  });
  app.listen(process.env.PORT ?? 8787, () => console.log('chat ready'));
  process.on('SIGTERM', () => app.close(() => process.exit(0)));
}
