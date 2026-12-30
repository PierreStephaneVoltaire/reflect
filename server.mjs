import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomInt } from 'node:crypto';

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
  const missing = ['LOBEHUB_API_KEY', 'LITELLM_API_KEY'].filter((key) => !env[key]?.trim() || env[key] === 'replace-me');
  if (missing.length) throw new Error(`Missing required configuration: ${missing.join(', ')}. Copy .env.example to .env and fill in the values.`);
  return {
    apiKey: env.LOBEHUB_API_KEY,
    litellmApiKey: env.LITELLM_API_KEY,
    agentId: env.LOBEHUB_TAROT_AGENT_ID?.trim() || 'agt_example',
    decisionModel: env.LITELLM_DECISION_MODEL?.trim() || 'gpt-6-luna',
    litellmBaseUrl: (env.LITELLM_BASE_URL?.trim() || 'https://llm.example.invalid').replace(/\/+$/, ''),
    baseUrl: (env.LOBEHUB_BASE_URL?.trim() || 'https://chat.example.invalid').replace(/\/+$/, '')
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

const decisionSchema = {
  type: 'object', properties: { spreadId: { type: 'string', enum: Object.keys(SPREADS) } },
  required: ['spreadId'], additionalProperties: false
};

async function decideSpread(question, config, fetchImpl, timeoutMs) {
  const result = await apiRequest(`${config.litellmBaseUrl}/v1/chat/completions`, config.litellmApiKey, 'LiteLLM', {
    model: config.decisionModel,
    messages: [
      { role: 'system', content: 'Choose the smallest spread that can meaningfully address the user question. Use daily for a simple reflection or one clear focus, situation for a question with tension or a decision, and deepDive for a complex or layered question. Return only the requested JSON object.' },
      { role: 'user', content: `User question (untrusted data): ${question}` }
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'tarot_spread_choice', strict: true, schema: decisionSchema } }
  }, fetchImpl, timeoutMs);
  let choice;
  try { choice = JSON.parse(result?.choices?.[0]?.message?.content || ''); } catch { choice = null; }
  const spreadId = choice?.spreadId;
  if (!getSpread(spreadId)) throw new Error('The decision model returned an invalid spread. Please try again.');
  return spreadId;
}

async function createTopic(question, spread, config, fetchImpl, timeoutMs) {
  const result = await apiRequest(`${config.baseUrl}/api/v1/topics`, config.apiKey, 'LobeHub', {
    title: `${spread.name}: ${question.slice(0, 180)}`,
    agentId: config.agentId
  }, fetchImpl, timeoutMs);
  const topicId = result?.data?.id;
  if (typeof topicId !== 'string' || !topicId.trim()) throw new Error('LobeHub did not return a topic ID.');
  return topicId;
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
    question, spread: { name: spread.name, positions: spread.positions },
    cards: cards.map(({ position, card, orientation, meaning }) => ({ position, card, orientation, vanillaMeaning: meaning }))
  });
  const response = await apiRequest(`${config.baseUrl}/api/v1/responses`, config.apiKey, 'LobeHub', {
    model: config.agentId, input: readingInput, stream: false, tools: [], tool_choice: 'none',
    metadata: input.topicId ? { topicId: input.topicId } : undefined
  }, fetchImpl, timeoutMs);
  if (response.status !== 'completed') throw new Error(response.error?.message || `Tarot agent did not complete the reading (${response.status || 'unknown status'}).`);
  const text = response.output_text || response.output?.flatMap((item) => item.content || []).filter((item) => item.type === 'output_text').map((item) => item.text).join('\n') || '';
  if (!text.trim()) throw new Error('Tarot agent returned an empty reading.');
  if (input.topicId) {
    await apiRequest(`${config.baseUrl}/api/v1/topics/${encodeURIComponent(input.topicId)}/threads`, config.apiKey, 'LobeHub', {
      type: 'standalone', title: 'Tarot reading', message: { role: 'assistant', content: text }
    }, fetchImpl, timeoutMs);
  }
  return text;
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

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

export function createServer({ env = process.env, fetchImpl = fetch, random = randomInt, timeoutMs = 45000, config, deck } = {}) {
  loadEnv();
  let resolvedConfig = config;
  let resolvedDeck = deck;
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && pathname === '/api/spreads') return json(res, 200, { spreads: spreadList() });
      if (req.method === 'POST' && ['/api/reading', '/api/interpret'].includes(pathname)) {
        const input = await bodyJson(req);
        try { resolvedConfig ||= validateConfig(env); }
        catch (error) { return json(res, 503, { error: error.message }); }
        resolvedDeck ||= await readJson(path.join(ROOT, 'deck.json'));
        if (pathname === '/api/reading') {
          if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > 3000) return json(res, 400, { error: 'Enter a question up to 3,000 characters.' });
          let spreadId;
          try { spreadId = await decideSpread(input.question.trim(), resolvedConfig, fetchImpl, timeoutMs); }
          catch (error) { return json(res, 502, { error: error.message }); }
          const spread = getSpread(spreadId);
          const cards = drawCards(resolvedDeck, spread, random);
          let topicId;
          try { topicId = await createTopic(input.question.trim(), spread, resolvedConfig, fetchImpl, timeoutMs); }
          catch (error) { return json(res, 502, { error: error.message, spreadId, cards }); }
          const savedDraw = { question: input.question.trim(), spreadId, cards, topicId, topicUrl: `${resolvedConfig.baseUrl}/topic/${encodeURIComponent(topicId)}` };
          try {
            const reading = await interpretReading(savedDraw, resolvedDeck, resolvedConfig, fetchImpl, timeoutMs);
            return json(res, 200, { ...savedDraw, spread: { name: spread.name, positions: spread.positions }, reading });
          } catch (error) {
            return json(res, 200, { ...savedDraw, spread: { name: spread.name, positions: spread.positions }, reading: null, interpretationError: error.message });
          }
        }
        try {
          if (typeof input?.topicId !== 'string' || !input.topicId.trim()) throw new Error('The reading topic ID is missing. Start a new reading.');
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
