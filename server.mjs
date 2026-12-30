import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomInt, randomUUID } from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SPREADS = {
  daily: { id: 'daily', name: 'One-card daily', positions: ['Guidance for today'] },
  situation: { id: 'situation', name: 'Situation / challenge / advice', positions: ['Situation', 'Challenge', 'Advice'] },
  deepDive: { id: 'deepDive', name: 'Cross / deep dive', positions: ['Present', 'Challenge', 'Foundation / past', 'Near future', 'Outcome / advice'] }
};

function loadEnv(file = path.join(ROOT, '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    process.env[match[1]] = value;
  }
}

export function validateConfig(env = process.env) {
  const missing = ['LOBEHUB_BOT_ID', 'LOBEHUB_WEBHOOK_SECRET', 'LITELLM_API_KEY'].filter((key) => !env[key]?.trim() || env[key] === 'replace-me');
  if (missing.length) throw new Error(`Missing required configuration: ${missing.join(', ')}. Copy .env.example to .env and fill in the values.`);
  return {
    litellmApiKey: env.LITELLM_API_KEY,
    agentId: env.LOBEHUB_TAROT_AGENT_ID?.trim() || 'agt_example',
    botId: env.LOBEHUB_BOT_ID.trim(),
    webhookSecret: env.LOBEHUB_WEBHOOK_SECRET.trim(),
    webhookOwnerId: env.LOBEHUB_WEBHOOK_OWNER_ID?.trim() || 'demo-user',
    decisionModel: env.LITELLM_DECISION_MODEL?.trim() || 'gpt-6-luna',
    litellmBaseUrl: (env.LITELLM_BASE_URL?.trim() || 'https://llm.example.invalid').replace(/\/+$/, ''),
    baseUrl: (env.LOBEHUB_BASE_URL?.trim() || 'https://chat.example.invalid').replace(/\/+$/, ''),
    pollIntervalMs: 250
  };
}

async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')); }
export const getSpread = (id) => SPREADS[id] || null;
export const spreadList = () => Object.values(SPREADS).map(({ id, name, positions }) => ({ id, name, positions }));

async function apiRequest(url, apiKey, service, payload, fetchImpl, timeoutMs, extraHeaders = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(payload), signal: controller.signal
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`${service} returned non-JSON (${response.status})`); }
    if (!response.ok) throw new Error(data?.message || data?.error?.message || `${service} request failed (${response.status})`);
    return data;
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') throw new Error(`${service} request timed out. Your draw is saved; retry the reading.`);
    throw error;
  } finally { clearTimeout(timer); }
}

async function decideSpread(question, config, fetchImpl, timeoutMs) {
  const result = await apiRequest(`${config.litellmBaseUrl}/v1/decisions`, config.litellmApiKey, 'LiteLLM', {
    model: config.decisionModel,
    input: question,
    questions: [{
      type: 'choice',
      name: 'spread',
      instructions: 'Pick the tarot spread that best fits the user question.',
      choices: [
        { value: 'daily', description: 'Simple 1-card daily guidance or quick check-in.' },
        { value: 'situation', description: '3-card situation, challenge, and advice for a specific question or dilemma.' },
        { value: 'deepDive', description: '5-card cross for complex, multi-factor, or long-horizon situations.' }
      ]
    }]
  }, fetchImpl, timeoutMs);
  const spreadId = result?.answers?.find((answer) => answer.name === 'spread' || answer.type === 'choice')?.choice;
  if (!getSpread(spreadId)) throw new Error('The decision model returned an invalid spread. Please try again.');
  return spreadId;
}

function webhookSignature(text, secret, timestamp) {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${text}`).digest('hex')}`;
}

function signedHeaders(text, config) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { 'x-lobehub-signature': webhookSignature(text, config.webhookSecret, timestamp), 'x-lobehub-timestamp': timestamp };
}

function isPlaceholder(text) { return !text?.trim() || text.trim() === '...'; }

function replyText(value) {
  if (typeof value?.reply === 'string') return value.reply;
  if (typeof value?.content === 'string') return value.content;
  if (typeof value?.result?.content === 'string') return value.result.content;
  return '';
}

function historyMessages(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.messages)) return body.messages;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.data?.messages)) return body.data.messages;
  if (Array.isArray(body?.data?.items)) return body.data.items;
  if (Array.isArray(body?.data)) return body.data;
  return [];
}

async function webhookRequest(url, method, body, config, fetchImpl, timeoutMs, signedText) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
  try {
    const headers = { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...signedHeaders(signedText, config) };
    const response = await fetchImpl(url, { method, headers, ...(body === undefined ? {} : { body }), signal: controller.signal });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`LobeHub returned non-JSON (${response.status})`); }
    if (!response.ok) throw new Error(data?.message || data?.error || `LobeHub request failed (${response.status})`);
    return data;
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') throw new Error('LobeHub request timed out. Your draw is saved; retry the reading.');
    throw error;
  } finally { clearTimeout(timer); }
}

async function callTarotWebhook(input, readingInput, config, fetchImpl, timeoutMs) {
  const conversationId = input.conversationId || input.topicId;
  if (!conversationId) throw new Error('The reading conversation ID is missing. Start a new reading.');
  const pathName = `/api/agent/webhooks/custom/${encodeURIComponent(config.botId)}`;
  const payload = { type: 'message', message: {
    id: randomUUID(), conversationId, isDirect: true, text: readingInput,
    user: { id: config.webhookOwnerId }
  } };
  const rawBody = JSON.stringify(payload);
  const immediate = await webhookRequest(`${config.baseUrl}${pathName}`, 'POST', rawBody, config, fetchImpl, timeoutMs, rawBody);
  const immediateText = replyText(immediate);
  if (!isPlaceholder(immediateText)) return immediateText;

  const deadline = Date.now() + timeoutMs;
  do {
    const params = new URLSearchParams({ conversationId, isDirect: 'true' });
    const search = `?${params.toString()}`;
    const historyPath = `${pathName}/messages${search}`;
    const history = await webhookRequest(`${config.baseUrl}${historyPath}`, 'GET', undefined, config, fetchImpl, Math.max(1, Math.min(timeoutMs, deadline - Date.now())), historyPath);
    const messages = historyMessages(history);
    const sentIndex = messages.findIndex((message) => message?.id === payload.message.id || message?.messageId === payload.message.id);
    const candidates = sentIndex >= 0 ? messages.slice(sentIndex + 1) : messages;
    for (let index = candidates.length - 1; index >= 0; index--) {
      const message = candidates[index];
      const role = String(message?.role || message?.sender || 'assistant').toLowerCase();
      if (!['assistant', 'bot', 'agent'].includes(role) && message?.isBot !== true) continue;
      const value = message?.text ?? message?.content;
      const text = typeof value === 'string' ? value : Array.isArray(value)
        ? value.map((part) => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n')
        : '';
      if (isPlaceholder(text)) continue;
      return text;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(config.pollIntervalMs || 250, Math.max(0, deadline - Date.now()))));
  } while (Date.now() < deadline);
  throw new Error('Tarot agent did not return a reading before the request timed out. Your draw is saved; retry the reading.');
}

function drawCards(deck, spread, random = randomInt) {
  const pool = [...deck];
  const cards = [];
  for (const position of spread.positions) {
    const index = random(pool.length);
    const [card] = pool.splice(index, 1);
    const orientation = random(2) === 0 ? 'upright' : 'reversed';
    cards.push({ position, card: card.name, orientation, meaning: card[orientation] });
  }
  return cards;
}

function validateDraw(input, deck) {
  if (!input || typeof input.question !== 'string' || !input.question.trim() || input.question.length > 3000) throw new Error('Enter a question up to 3,000 characters.');
  const spread = getSpread(input.spreadId);
  if (!spread || !Array.isArray(input.cards) || input.cards.length !== spread.positions.length) throw new Error('The spread or card draw is invalid. Start a new reading.');
  const names = new Set();
  const cards = input.cards.map((entry, index) => {
    if (entry.position !== spread.positions[index] || !['upright', 'reversed'].includes(entry.orientation)) throw new Error('The card draw is invalid. Start a new reading.');
    const card = deck.find((item) => item.name === entry.card);
    if (!card || names.has(card.name) || entry.meaning !== card[entry.orientation]) throw new Error('The card draw is invalid. Start a new reading.');
    names.add(card.name);
    return { position: entry.position, card: card.name, orientation: entry.orientation, meaning: card[entry.orientation] };
  });
  return { question: input.question.trim(), spread, cards };
}

async function interpretReading(input, deck, config, fetchImpl, timeoutMs) {
  const { question, spread, cards } = validateDraw(input, deck);
  const readingInput = JSON.stringify({
    instruction: `You are a tarot reader. Help the person interpret their cards in the context of their question. They draw their own conclusion.

- Offer one or more plausible ways the cards could apply to their specific situation.
- Show how orientation changes the meaning. A reversed card can mean blocked, excessive, inward or misdirected energy. It does not automatically mean "no".
- With several cards, explain how position and order affect each one, then how they relate: what reinforces, what pulls against what.
- Be concrete about the situation asked about. The topic can be anything.
- Do not give a verdict or tell them what to do.
- No disclaimers, generic self-help or coaching.
- Use natural, plain language. Length follows the spread: short for one card, longer for five.

Example of the approach only, not wording to reuse
Question: should i squat in today's workout
Card: Queen of Swords, reversed
Reading: Reversed, the Queen's clear judgment gets clouded. That could be your inner critic pushing you to prove something with the weight, so be honest about your load selection. It could also be that you're talking yourself out of squatting because you expect it to go badly. Which one sounds more like today?`,
    question, spread: { name: spread.name, positions: spread.positions },
    cards: cards.map(({ position, card, orientation, meaning }) => ({ position, card, orientation, vanillaMeaning: meaning }))
  });
  return callTarotWebhook(input, readingInput, config, fetchImpl, timeoutMs);
}

async function bodyJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 200_000) throw new Error('Request is too large.');
  }
  try { return JSON.parse(raw); } catch { throw new Error('Request body must be valid JSON.'); }
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

const mime = { '.jpg': 'image/jpeg', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

export function createServer({ env = process.env, fetchImpl = fetch, random = randomInt, timeoutMs = 45000, config, deck } = {}) {
  loadEnv();
  let resolvedConfig = config;
  let resolvedDeck = deck;
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && pathname === '/api/spreads') return json(res, 200, { spreads: spreadList() });
      if (req.method === 'POST' && ['/api/draw', '/api/reading', '/api/interpret'].includes(pathname)) {
        const input = await bodyJson(req);
        try { resolvedConfig ||= validateConfig(env); }
        catch (error) { return json(res, 503, { error: error.message }); }
        resolvedDeck ||= await readJson(path.join(ROOT, 'deck.json'));
        if (pathname !== '/api/interpret') {
          if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > 3000) return json(res, 400, { error: 'Enter a question up to 3,000 characters.' });
          let spreadId;
          try { spreadId = await decideSpread(input.question.trim(), resolvedConfig, fetchImpl, timeoutMs); }
          catch (error) { return json(res, 502, { error: error.message }); }
          const spread = getSpread(spreadId);
          const cards = drawCards(resolvedDeck, spread, random);
          const conversationId = randomUUID();
          const topicId = conversationId;
          const savedDraw = { question: input.question.trim(), spreadId, cards, conversationId, topicId };
          if (pathname === '/api/draw') return json(res, 200, savedDraw);
          try {
            const reading = await interpretReading(savedDraw, resolvedDeck, resolvedConfig, fetchImpl, timeoutMs);
            return json(res, 200, { ...savedDraw, spread: { name: spread.name, positions: spread.positions }, reading });
          } catch (error) {
            return json(res, 200, { ...savedDraw, spread: { name: spread.name, positions: spread.positions }, reading: null, interpretationError: error.message });
          }
        }
        try {
          if (typeof (input?.conversationId || input?.topicId) !== 'string' || !(input.conversationId || input.topicId).trim()) throw new Error('The reading conversation ID is missing. Start a new reading.');
          if (!input.conversationId) input.conversationId = input.topicId;
          const reading = await interpretReading(input, resolvedDeck, resolvedConfig, fetchImpl, timeoutMs);
          return json(res, 200, { reading });
        } catch (error) { return json(res, 502, { error: error.message }); }
      }
      if (req.method === 'GET') {
        const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
        const file = path.resolve(ROOT, 'public', relative);
        if (!file.startsWith(path.resolve(ROOT, 'public') + path.sep)) return json(res, 404, { error: 'Not found.' });
        try { const data = await readFile(file); res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'x-content-type-options': 'nosniff' }); res.end(data); }
        catch { json(res, 404, { error: 'Not found.' }); }
        return;
      }
      json(res, 404, { error: 'Not found.' });
    } catch (error) { json(res, 400, { error: error.message || 'Request failed.' }); }
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  const port = Number(process.env.PORT || 3000);
  const server = createServer();
  server.listen(port, '127.0.0.1', () => console.log(`Daily Tarot is running at http://127.0.0.1:${port}`));
}
