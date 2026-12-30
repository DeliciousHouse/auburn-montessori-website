// The school's website chat. One public endpoint, no tools, no database, no access to anything but public school text.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadKnowledge } from './knowledge.mjs';

const MODEL = 'gpt-6.2-sol'; // for the log only; the Hermes profile's config.yaml decides
const MAX_CHARS = 500; // one question
const MAX_TURNS = 9; // messages sent along, the new question included
const PER_HOUR = 20; // questions per visitor address
const PER_DAY = 200; // questions from everyone together
const HOUR = 3_600_000;
const MODEL_RETRY_DELAY = 60_000;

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

// Questions are kept in the logs, so take out what identifies a person first.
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

// ponytail: counted in memory, so a restart starts the day over; keep it in a file if that is ever abused.
export function createDailyCap(limit, now = () => new Date()) {
  let state = { day: '', used: 0 };
  const current = () => {
    const day = now().toISOString().slice(0, 10);
    return state.day === day ? state : (state = { day, used: 0 });
  };
  return { left: () => limit - current().used, take: () => current().used < limit && Boolean(current().used += 1) };
}

// The Hermes profile "school-chat" on the same server: no tools, no memory, nothing to go on but this text.
export function createHermes({ hermesUrl, hermesKey }) {
  if (typeof hermesKey !== 'string' || !hermesKey.trim()) return null;
  if (typeof hermesUrl !== 'string' || !/^https?:\/\//i.test(hermesUrl)) return null;
  const endpoint = URL.parse(hermesUrl);
  if (!endpoint || endpoint.username || endpoint.password || /[?#]/.test(hermesUrl)) return null;
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/v1/chat/completions`;
  return async (messages) => {
    const response = await fetch(endpoint, {
      method: 'POST', signal: AbortSignal.timeout(45_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hermesKey}` },
      body: JSON.stringify({ model: 'school-chat', messages })
    });
    if (!response.ok) throw new Error(`Hermes ${response.status}`);
    const { choices, usage } = await response.json();
    return { text: choices?.[0]?.message?.content ?? '', usage: usage ?? {} };
  };
}

// The agent ends every answer with a LINKS line. Without one it is an error text; with a sign of the server in it, a leak.
export function readReply(text) {
  const [, answer = '', links = ''] = text.trim().match(/^([\s\S]*?)\s*\bLINKS:(.*)\s*$/) ?? [];
  if (!answer.trim() || /MEDIA:|data:\w+\/|\/root\b|\/var\/|hermes/i.test(answer)) return null;
  return { answer: answer.trim(), links: links.split(/[\s,]+/) };
}

function trace(config, { session, question, answer, usage, start, stop }) {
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
        input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0
      }),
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

export function createApp({ model, knowledge, cap = createDailyCap(PER_DAY), allow = createLimiter(), langfuse, log = trace, now = Date.now }) {
  const { system, links, site } = knowledge;
  const school = `Please call the school at ${site.phone} or email ${site.email}.`;
  let retryAt = 0;

  async function ask(messages, session) {
    const start = Date.now();
    const today = new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', dateStyle: 'full' });
    // Hermes keeps its own history, so personal details come out before anything is sent.
    const safe = messages.map(({ role, content }) => ({ role, content: redact(content) }));
    const question = safe.at(-1).content;
    let completion;
    try {
      completion = await model([
        { role: 'system', content: system }, ...safe.slice(0, -1),
        { role: 'user', content: `<today>${today}</today>\n<question>${question}</question>` }
      ]);
    } catch (error) {
      retryAt = now() + MODEL_RETRY_DELAY;
      throw error;
    }
    retryAt = 0;
    const { text, usage } = completion;
    const reply = readReply(text);
    const paths = [...new Set(reply?.links)].filter((path) => Object.hasOwn(links, path)).slice(0, 2);
    const result = {
      answer: reply?.answer ?? `I can't help with that here. ${school}`,
      links: paths.map((href) => ({ href, label: links[href] }))
    };
    void log(langfuse, { session, question, answer: result.answer, usage, start, stop: reply ? 'answered' : 'blocked' });
    return result;
  }

  return createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.url !== '/api/chat') return send(404, { error: 'Not found' });
      if (request.method === 'GET') return send(200, { ready: Boolean(model) && cap.left() > 0 && now() >= retryAt });
      if (request.method !== 'POST') return send(405, { error: 'Not allowed' });
      if (!request.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'Send JSON' });
      if (!model || cap.left() <= 0) return send(503, { error: `The chat is resting right now. ${school}` });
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
      // Checked and counted in one step, so questions arriving together cannot pass the limit.
      if (!cap.take()) return send(503, { error: `The chat is resting right now. ${school}` });
      return send(200, await ask(messages, session));
    } catch (error) {
      console.error('chat', /^Hermes \d+$/.test(error.message) ? error.message : error.name);
      if (!response.headersSent) send(502, { error: `Something went wrong. ${school}` });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // One JSON file, readable only by this service: { "hermesUrl", "hermesKey", "langfuse": { "baseUrl", "publicKey", "secretKey" } }
  const file = process.env.CHAT_CONFIG ?? '/run/chat/config.json';
  const config = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null) ?? {};
  const model = createHermes(config);
  if (!model) console.error('missing or invalid Hermes URL or key: the chat stays hidden');
  const app = createApp({
    model,
    knowledge: loadKnowledge(pathToFileURL(process.env.CHAT_DATA ?? '/app/data/')),
    langfuse: config.langfuse
  });
  app.listen(process.env.PORT ?? 8787, () => console.log('chat ready'));
  process.on('SIGTERM', () => app.close(() => process.exit(0)));
}
