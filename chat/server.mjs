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
const TOURS_PER_HOUR = 3; // tour requests per visitor address
const TOURS_PER_DAY = 30; // tour requests from everyone together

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
    // A slash counts only between groups of three digits or more, so that dates still reach the AI.
    .replace(/[+(]*\d(?:[\d\s().\p{Pd}]|(?<=\d{3})\/(?=\d{3})){7,}\d/gu, (match) => (match.replace(/\D/g, '').length >= 10 ? '[number]' : match));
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
  // With onText the answer is also handed over piece by piece while it is being written.
  return async (messages, { onText, signal } = {}) => {
    const timeout = AbortSignal.timeout(45_000);
    const response = await fetch(endpoint, {
      method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hermesKey}` },
      body: JSON.stringify({ model: 'school-chat', messages, ...(onText && { stream: true }) })
    });
    if (!response.ok) throw new Error(`Hermes ${response.status}`);
    if (onText) return readStream(response.body, onText);
    const { choices, usage } = await response.json();
    return { text: choices?.[0]?.message?.content ?? '', usage: usage ?? {} };
  };
}

// Reads Hermes' event stream. A failed run also has status 200: it shows as an error, a finish reason, or a stream that just ends.
export async function readStream(body, onText) {
  let text = '';
  let latest = '';
  let usage = {};
  let finish;
  let event = '';
  const read = (line) => {
    if (!line) { event = ''; return; }
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (!line.startsWith('data:')) return;
    if (event === 'error') throw new Error('Hermes stream error');
    const data = line.slice(5).trim();
    if (event || data === '[DONE]') return; // named events are Hermes' own status notes
    const chunk = JSON.parse(data);
    const choice = chunk?.choices?.[0];
    if (chunk?.error || ['error', 'cancelled'].includes(choice?.finish_reason)) throw new Error('Hermes stream error');
    usage = chunk?.usage ?? usage;
    finish = choice?.finish_reason ?? finish;
    const content = choice?.delta?.content;
    if (typeof content !== 'string' || !content) return;
    text += content;
    // One piece behind: a failed run sends its error text as a single piece, and only then says that it failed.
    if (latest) onText(latest);
    latest = content;
  };
  let rest = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop();
    lines.forEach(read);
  }
  read(rest);
  if (!finish) throw new Error('Hermes stream ended early');
  return { text, usage };
}

const LEAK = /MEDIA:|data:\w+\/|\/root\b|\/var\/|hermes/i;

// The agent starts every answer with a LINKS line. Without one it is an error text; with a sign of the server in it, a leak.
// The word GAP on that line, or just below it, means the school information did not have the answer. Visitors never see it.
// It comes first so that a live answer is known to be one before any of it is shown. One at the end still counts.
export function readReply(text) {
  const reply = text.trim();
  const [, first = '', below = ''] = reply.match(/^LINKS:(.*)\n([\s\S]+)$/) ?? [];
  const [, body = '', links = ''] = below ? [, below.replace(/\nLINKS:.*$/, ''), first] : reply.match(/^([\s\S]*?)\s*\bLINKS:(.*)(?:\s+GAP\b\.?)?\s*$/) ?? [];
  const answer = body.replace(/\s*\bGAP\b/g, '').trim();
  if (!answer || answer.includes('LINKS:') || LEAK.test(answer)) return null;
  return { answer, links: links.split(/[\s,]+/), gap: /\bGAP\b/.test(text) };
}

// Passes on an answer while it is being written, but only below a complete LINKS line: without one, readReply may still
// refuse all of it. Nothing LEAK looks for contains a space, so the last word waits until a space follows it, and
// everything stops for good at the first word that must not be shown.
export function createStreamGuard(onText) {
  let waiting = '';
  let open = false;
  let started = false;
  let stopped = false;
  return (text) => {
    if (stopped) return;
    waiting += text;
    if (!open) {
      const [line] = waiting.match(/^\s*[^\n]*\S[^\n]*\n/) ?? [];
      if (!line) return;
      if (!line.trimStart().startsWith('LINKS:')) { stopped = true; return; }
      open = true;
      waiting = waiting.slice(line.length);
    }
    const end = waiting.search(/\s+\S*$/);
    if (end < 0) return;
    const words = waiting.slice(0, end).split(/(\s+)/);
    waiting = waiting.slice(end);
    const bad = words.findIndex((word) => LEAK.test(word) || /links:/i.test(word) || /\b(?:LINKS|GAP)\b/.test(word));
    if (bad >= 0) { stopped = true; words.length = bad; }
    let safe = words.join('');
    if (stopped) safe = safe.trimEnd();
    if (!started) safe = safe.trimStart();
    if (!safe) return;
    started = true;
    onText(safe);
  };
}

const EMAIL = /^[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/i;
// Same rule as in src/components/SchoolChat.astro. Digits are counted separately.
const PHONE = /^[+\d\s().,/\p{Pd}]+(?:(?:ext(?:ension)?|x)\.?\s*\d{1,6})?$/iu;
const isEmail = (value) => typeof value === 'string' && value.length <= 254 && EMAIL.test(value);

const TOUR_FIELDS = {
  name: ['name', 100], email: ['email address', 254], phone: ['phone number', 30],
  childAge: ["child's age", 40], when: ['preferred time', 200], message: ['message', 1000]
};

// Returns { fields }, or { problem } in words for the visitor.
export function cleanTour(input) {
  const fields = {};
  for (const [key, [label, max]] of Object.entries(TOUR_FIELDS)) {
    const raw = typeof input?.[key] === 'string' ? input[key] : '';
    // No control or text-direction characters anywhere, and only the message may have more than one line.
    fields[key] = (key === 'message' ? raw.split(/\r\n?|\n/) : [raw])
      .map((line) => line.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()).join('\n').trim();
    if (fields[key].length > max) return { problem: `Please keep the ${label} under ${max} characters.` };
  }
  const { name, email, phone } = fields;
  if (!name) return { problem: 'Please add your name.' };
  if (!email && !phone) return { problem: 'Please add an email address or a phone number so the school can reach you.' };
  if (email && !isEmail(email)) return { problem: 'Please check the email address.' };
  if (phone && !(PHONE.test(phone) && /^\d{10,15}$/.test(phone.replace(/\D/g, '')))) {
    return { problem: 'Please check the phone number and include the area code.' };
  }
  return { fields };
}

// Emails a tour request to the school staff. The address is read every time, so changing the contact file needs no restart.
export function createTour(config, contactFile, post = fetch) {
  const { resendKey, from } = config ?? {};
  if (![resendKey, from].every((value) => typeof value === 'string' && value.trim())) return null;
  const recipient = () => {
    try {
      const { email } = JSON.parse(readFileSync(contactFile, 'utf8'));
      return isEmail(email) ? email : null;
    } catch { return null; }
  };
  return {
    ready: () => recipient() !== null,
    async send({ name, email, phone, childAge, when, message }) {
      const response = await post('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${resendKey}`, 'user-agent': 'auburn-montessori-website/1.0' },
        body: JSON.stringify({
          from, to: [recipient()], subject: 'Tour request from the website chat', ...(email && { reply_to: email }),
          text: [
            'Someone asked for a tour with the form in the website chat. They have not been promised a time.', '',
            `Name: ${name}`, `Email: ${email || '-'}`, `Phone: ${phone || '-'}`,
            `Child's age: ${childAge || '-'}`, `Preferred time: ${when || '-'}`, '', 'Message:', message || '-'
          ].join('\n')
        })
      });
      if (!response.ok) throw new Error(`Resend ${response.status}`);
    }
  };
}

// One entry in Langfuse: a question with its answer, or only the fact that a tour request was sent or failed.
function trace(config, { tour, session, question, answer, usage, start, stop, gap, links }) {
  if (!config?.publicKey) return Promise.resolve();
  const name = tour ? 'tour-request' : 'school-chat';
  const attribute = (key, value) => ({ key, value: typeof value === 'number' ? { doubleValue: value } : { stringValue: String(value) } });
  const span = {
    traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), name, kind: 1,
    startTimeUnixNano: `${start}000000`, endTimeUnixNano: `${Date.now()}000000`,
    attributes: Object.entries({
      'langfuse.environment': 'auburn-school-chat', 'langfuse.trace.name': name,
      ...(tour ? { 'langfuse.observation.type': 'span', 'langfuse.observation.metadata.result': tour } : {
        'langfuse.session.id': session,
        'langfuse.observation.type': 'generation', 'langfuse.observation.model.name': MODEL,
        'langfuse.observation.input': redact(question), 'langfuse.observation.output': redact(answer),
        'langfuse.observation.usage_details': JSON.stringify({
          input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0
        }),
        'langfuse.observation.metadata.stop_reason': stop,
        'langfuse.observation.metadata.gap': gap,
        'langfuse.observation.metadata.links': links.join(' ')
      })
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

// The whole body as text, or null when it is too long.
async function readBody(request) {
  let body = '';
  // destroyOnReturn: the visitor still has to get the "too long" answer.
  for await (const chunk of request.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (body.length > 20_000) return null;
  }
  return body;
}

export function createApp({
  model, knowledge, cap = createDailyCap(PER_DAY), allow = createLimiter(), langfuse, log = trace, now = Date.now,
  tour = null, tourCap = createDailyCap(TOURS_PER_DAY), allowTour = createLimiter(TOURS_PER_HOUR)
}) {
  const { system, links, site } = knowledge;
  const contact = `call the school at ${site.phone} or email ${site.email}.`;
  const school = `Please ${contact}`;
  let retryAt = 0;

  const tourReady = () => Boolean(tour?.ready()) && tourCap.left() > 0;

  async function ask(messages, session, { onText, signal } = {}) {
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
      ], onText && { onText: createStreamGuard(onText), signal });
    } catch (error) {
      if (signal?.aborted) throw error; // the visitor left; nothing is wrong with the chat
      retryAt = now() + MODEL_RETRY_DELAY;
      void log(langfuse, { session, question, answer: '', usage: {}, start, stop: 'failed', gap: false, links: [] });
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
    void log(langfuse, { session, question, answer: result.answer, usage, start, stop: reply ? 'answered' : 'blocked', gap: reply?.gap ?? false, links: paths });
    return result;
  }

  async function requestTour(request, send) {
    const fail = (status, text) => send(status, { error: `${text} You can also ${contact}` });
    const off = "Tour requests can't be sent from here right now.";
    if (request.method !== 'POST') return fail(405, 'Not allowed.');
    if (!request.headers['content-type']?.startsWith('application/json')) return fail(415, 'Send JSON.');
    if (!tourReady()) return fail(503, off);
    const body = await readBody(request);
    if (body === null) { fail(413, 'That message is too long.'); return request.destroy(); }
    let input;
    try { input = JSON.parse(body); } catch { return fail(400, 'Send JSON.'); }
    if (input?.website) return send(200, { ok: true }); // only a robot fills in the hidden field
    const { fields, problem } = cleanTour(input);
    if (problem) return fail(400, problem);
    if (!allowTour(request.headers['x-real-ip'] ?? request.socket.remoteAddress)) return fail(429, 'You have already sent a few tour requests.');
    if (!tourCap.take()) return fail(503, off);
    const start = Date.now();
    try {
      await tour.send(fields);
    } catch (error) {
      // Never the error's own text: it could repeat what the parent typed.
      console.error('tour', /^Resend \d+$/.test(error.message) ? error.message : error.name);
      void log(langfuse, { tour: 'failed', start });
      return fail(502, "Your tour request didn't go through.");
    }
    void log(langfuse, { tour: 'sent', start });
    return send(200, { ok: true });
  }

  return createServer(async (request, response) => {
    const left = new AbortController();
    response.on('close', () => left.abort());
    let streaming = false;
    const line = (data) => { if (!response.destroyed) response.write(`${JSON.stringify(data)}\n`); };
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.url === '/api/tour') return await requestTour(request, send);
      if (request.url !== '/api/chat') return send(404, { error: 'Not found' });
      if (request.method === 'GET') {
        const working = Boolean(model) && now() >= retryAt;
        return send(200, { ready: working && cap.left() > 0, tour: tourReady(), limit: working && cap.left() <= 0 });
      }
      if (request.method !== 'POST') return send(405, { error: 'Not allowed' });
      if (!request.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'Send JSON' });
      if (!model || cap.left() <= 0) return send(503, { error: `The chat is resting right now. ${school}` });
      const body = await readBody(request);
      if (body === null) { send(413, { error: 'That message is too long.' }); return request.destroy(); }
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
      if (input.stream !== true) return send(200, await ask(messages, session));
      streaming = true;
      response.writeHead(200, {
        'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff'
      });
      response.flushHeaders();
      line({ done: true, ...await ask(messages, session, { onText: (text) => line({ text }), signal: left.signal }) });
      response.end();
    } catch (error) {
      if (left.signal.aborted) return; // nobody is there to read an answer
      console.error('chat', /^Hermes (\d+|stream [a-z ]+)$/.test(error.message) ? error.message : error.name);
      if (streaming) {
        line({ error: `Something went wrong. ${school}` });
        response.end();
      } else if (!response.headersSent) send(502, { error: `Something went wrong. ${school}` });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // One JSON file, readable only by this service: { "hermesUrl", "hermesKey", "langfuse": { "baseUrl", "publicKey", "secretKey" }, "tour": { "resendKey", "from" } }
  const file = process.env.CHAT_CONFIG ?? '/run/chat/config.json';
  const config = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null) ?? {};
  const model = createHermes(config);
  if (!model) console.error('missing or invalid Hermes URL or key: the chat stays hidden');
  const app = createApp({
    model,
    knowledge: loadKnowledge(pathToFileURL(process.env.CHAT_DATA ?? '/app/data/')),
    langfuse: config.langfuse,
    tour: createTour(config.tour, process.env.CHAT_CONTACT ?? '/run/contact/inquiry-contact.json')
  });
  app.listen(process.env.PORT ?? 8787, () => console.log('chat ready'));
  process.on('SIGTERM', () => app.close(() => process.exit(0)));
}
