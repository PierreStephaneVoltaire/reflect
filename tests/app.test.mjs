import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, validateConfig } from '../server.mjs';

const config = { litellmApiKey: 'llm-test-key', agentId: 'agt_tarot_test', botId: 'tarot-bot', webhookSecret: 'webhook-test-secret', webhookOwnerId: 'owner-test', decisionModel: 'gpt-6-luna', litellmBaseUrl: 'https://llm.test', baseUrl: 'https://chat.example.invalid', pollIntervalMs: 1 };
const deck = JSON.parse(await readFile(new URL('../deck.json', import.meta.url), 'utf8'));
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function withServer(options, run) {
  const server = createServer({ config, deck, random: (max) => max - 1, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

async function post(base, endpoint, body) {
  const response = await fetch(`${base}${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}

function verifySignature(text, headers) {
  const timestamp = headers.get('x-lobehub-timestamp');
  const signature = headers.get('x-lobehub-signature');
  const expected = `v1=${createHmac('sha256', config.webhookSecret).update(`${timestamp}.${text}`).digest('hex')}`;
  assert.equal(signature, expected);
}

function spreadDecision(spreadId) {
  return jsonResponse({ answers: [{ type: 'choice', name: 'spread', choice: spreadId, confidence: 0.99 }] });
}

test('defaults and environment config require webhook credentials and LiteLLM key', () => {
  assert.throws(() => validateConfig({}), /LOBEHUB_BOT_ID, LOBEHUB_WEBHOOK_SECRET, LITELLM_API_KEY/);
  assert.throws(() => validateConfig({ LOBEHUB_BOT_ID: 'bot', LOBEHUB_WEBHOOK_SECRET: 'secret' }), /LITELLM_API_KEY/);
  assert.throws(() => validateConfig({ LOBEHUB_WEBHOOK_SECRET: 'secret', LITELLM_API_KEY: 'llm' }), /LOBEHUB_BOT_ID/);
  assert.throws(() => validateConfig({ LOBEHUB_BOT_ID: 'bot', LITELLM_API_KEY: 'llm' }), /LOBEHUB_WEBHOOK_SECRET/);
  const valid = validateConfig({ LOBEHUB_BOT_ID: 'bot', LOBEHUB_WEBHOOK_SECRET: 'secret', LITELLM_API_KEY: 'llm' });
  assert.equal(valid.agentId, 'agt_example');
  assert.equal(valid.decisionModel, 'gpt-6-luna');
  assert.equal(valid.baseUrl, 'https://chat.example.invalid');
  assert.equal(valid.litellmBaseUrl, 'https://llm.example.invalid');
  assert.equal(validateConfig({ LOBEHUB_BOT_ID: 'bot', LOBEHUB_WEBHOOK_SECRET: 'secret', LITELLM_API_KEY: 'llm', LOBEHUB_TAROT_AGENT_ID: 'agt_custom', LITELLM_DECISION_MODEL: 'custom' }).agentId, 'agt_custom');
});

test('missing configuration is reported before network requests', async () => {
  for (const [env, expected] of [
    [{ LOBEHUB_WEBHOOK_SECRET: 'secret', LITELLM_API_KEY: 'llm' }, /LOBEHUB_BOT_ID/],
    [{ LOBEHUB_BOT_ID: 'bot', LITELLM_API_KEY: 'llm' }, /LOBEHUB_WEBHOOK_SECRET/],
    [{ LOBEHUB_BOT_ID: 'bot', LOBEHUB_WEBHOOK_SECRET: 'secret' }, /LITELLM_API_KEY/]
  ]) await withServer({ config: undefined, env, fetchImpl: async () => { throw new Error('network must not be called'); } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'What should I notice?' });
    assert.equal(result.status, 503);
    assert.match(result.data.error, expected);
  });
});

for (const [spreadId, count, expectedPositions] of [
  ['daily', 1, ['Guidance for today']],
  ['situation', 3, ['Situation', 'Challenge', 'Advice']],
  ['deepDive', 5, ['Present', 'Challenge', 'Foundation / past', 'Near future', 'Outcome / advice']]
]) {
  test(`${spreadId} spread signs webhook, filters placeholders, and returns polled reply`, async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/v1/decisions')) return spreadDecision(spreadId);
      if (options.method === 'POST') {
        const payload = JSON.parse(options.body);
        verifySignature(options.body, new Headers(options.headers));
        assert.equal(payload.type, 'message');
        assert.equal(payload.message.isDirect, true);
        assert.equal(payload.message.user.id, 'owner-test');
        assert.match(payload.message.conversationId, /^[0-9a-f-]{36}$/i);
        assert.equal(typeof payload.message.id, 'string');
        assert.match(payload.message.text, /vanillaMeaning/);
        assert.match(JSON.parse(payload.message.text).instruction, /^You are a tarot reader\./);
        return jsonResponse({ status: 'queued', reply: '...' }, 202);
      }
      const parsed = new URL(url);
      const pathAndQuery = `${parsed.pathname}${parsed.search}`;
      verifySignature(pathAndQuery, new Headers(options.headers));
      assert.equal(parsed.pathname, '/api/agent/webhooks/custom/tarot-bot/messages');
      assert.equal(parsed.searchParams.get('isDirect'), 'true');
      return jsonResponse({ messages: [
        { id: 'request-1', role: 'user', text: 'input' },
        { id: 'placeholder', role: 'assistant', text: '...' },
        { id: 'answer', role: 'assistant', text: 'A grounded reflection.' }
      ] });
    };
    await withServer({ fetchImpl }, async (base) => {
      const { status, data } = await post(base, '/api/reading', { question: 'What should I pay attention to?' });
      assert.equal(status, 200);
      assert.equal(data.spreadId, spreadId);
      assert.equal(data.cards.length, count);
      assert.deepEqual(data.cards.map((card) => card.position), expectedPositions);
      assert.equal(new Set(data.cards.map((card) => card.card)).size, count);
      assert.equal(data.reading, 'A grounded reflection.');
      assert.equal(data.topicId, data.conversationId);
      assert.equal('topicUrl' in data, false);
      assert.equal(calls[0].url, 'https://llm.test/v1/decisions');
      assert.equal(calls[0].options.headers.authorization, 'Bearer llm-test-key');
      assert.deepEqual(JSON.parse(calls[0].options.body), {
        model: 'gpt-6-luna',
        input: 'What should I pay attention to?',
        questions: [{
          type: 'choice', name: 'spread',
          instructions: 'Pick the tarot spread that best fits the user question.',
          choices: [
            { value: 'daily', description: 'Simple 1-card daily guidance or quick check-in.' },
            { value: 'situation', description: '3-card situation, challenge, and advice for a specific question or dilemma.' },
            { value: 'deepDive', description: '5-card cross for complex, multi-factor, or long-horizon situations.' }
          ]
        }]
      });
      assert.equal(calls[1].url, 'https://chat.example.invalid/api/agent/webhooks/custom/tarot-bot');
      assert.equal(calls[1].options.method, 'POST');
      assert.equal(calls[1].options.headers['content-type'], 'application/json');
      assert.ok(calls[1].options.headers['x-lobehub-signature'].startsWith('v1='));
      assert.ok(calls[1].options.headers['x-lobehub-timestamp']);
      assert.equal(calls[2].options.method, 'GET');
    });
  });
}

test('immediate non-placeholder webhook reply skips history polling', async () => {
  let historyCalls = 0;
  await withServer({ fetchImpl: async (url, options) => {
    if (url.endsWith('/v1/decisions')) return spreadDecision('daily');
    if (options.method === 'GET') historyCalls++;
    else { verifySignature(options.body, new Headers(options.headers)); }
    return options.method === 'GET' ? jsonResponse({ messages: [] }) : jsonResponse({ reply: 'Immediate reading.' });
  } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'A simple reflection' });
    assert.equal(result.data.reading, 'Immediate reading.');
    assert.equal(historyCalls, 0);
  });
});

test('each of the three spread choices receives a fresh conversation/topic', async () => {
  const topics = [];
  let choice = 0;
  await withServer({ fetchImpl: async (url, options) => {
    if (url.endsWith('/v1/decisions')) return spreadDecision(['daily', 'situation', 'deepDive'][choice++]);
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body); topics.push(payload.message.conversationId);
      return jsonResponse({ reply: 'Reading.' });
    }
    throw new Error('history should not be polled');
  } }, async (base) => {
    for (let index = 0; index < 3; index++) {
      const result = await post(base, '/api/reading', { question: `Question ${index}` });
      assert.equal(result.data.topicId, result.data.conversationId);
    }
  });
  assert.equal(new Set(topics).size, 3);
});

test('rejects invalid spread choice from decision model without webhook request', async () => {
  let calls = 0;
  await withServer({ fetchImpl: async () => { calls++; return jsonResponse({ answers: [{ type: 'choice', name: 'spread', choice: 'six-card' }] }); } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'Help me reflect' });
    assert.equal(result.status, 502);
    assert.match(result.data.error, /invalid spread/i);
    assert.equal(calls, 1);
  });
});

test('retry preserves exact card draw and conversation/topic identity', async () => {
  const posts = [];
  let webhookAttempt = 0;
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/v1/decisions')) return spreadDecision('situation');
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body); posts.push(payload);
      if (webhookAttempt++ === 0) return jsonResponse({ status: 'queued', reply: '...' });
      return jsonResponse({ reply: 'Retry worked with the same cards.' });
    }
    const parsed = new URL(url);
    verifySignature(`${parsed.pathname}${parsed.search}`, new Headers(options.headers));
    return jsonResponse({ messages: [{ role: 'assistant', text: '...' }] });
  };
  await withServer({ fetchImpl, timeoutMs: 8 }, async (base) => {
    const first = await post(base, '/api/reading', { question: 'How can I approach a change?' });
    assert.equal(first.data.reading, null);
    const saved = structuredClone(first.data);
    const retry = await post(base, '/api/interpret', { question: saved.question, spreadId: saved.spreadId, cards: saved.cards, topicId: saved.topicId, conversationId: saved.conversationId });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.reading, 'Retry worked with the same cards.');
    assert.deepEqual(posts[0].message.conversationId, posts[1].message.conversationId);
    assert.deepEqual(JSON.parse(posts[0].message.text).cards, JSON.parse(posts[1].message.text).cards);
    for (const post of posts) {
      const { instruction } = JSON.parse(post.message.text);
      assert.match(instruction, /They draw their own conclusion/);
      assert.match(instruction, /blocked, excessive, inward or misdirected/);
      assert.match(instruction, /position and order/);
      assert.match(instruction, /Do not give a verdict or tell them what to do/);
      assert.match(instruction, /No disclaimers, generic self-help or coaching/);
      assert.match(instruction, /short for one card, longer for five/);
      assert.match(instruction, /Example of the approach only, not wording to reuse/);
      assert.doesNotMatch(instruction, /Not yet|3 sentences|medical, legal|Commit to one answer|Judgement upright/i);
    }
    assert.deepEqual(saved.cards, first.data.cards);
    assert.equal(saved.topicId, saved.conversationId);
  });
});

test('upstream webhook errors are surfaced', async () => {
  await withServer({ fetchImpl: async (url) => url.endsWith('/v1/decisions') ? spreadDecision('daily') : jsonResponse({ error: 'scope denied' }, 403) }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'Will this work?' });
    assert.equal(result.status, 200);
    assert.match(result.data.interpretationError, /scope denied/);
  });
});

test('every card has a distinct local JPEG', async () => {
  await withServer({}, async base => {
    const hashes = new Set();
    for (const { name } of deck) {
      const slug = name.toLowerCase().replaceAll(' ', '-');
      const response = await fetch(`${base}/cards/${slug}.jpg`);
      assert.equal(response.headers.get('content-type'), 'image/jpeg', name);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.readUInt16BE(), 0xffd8, name);
      hashes.add(createHash('sha256').update(bytes).digest('hex'));
    }
    assert.equal(hashes.size, 78);
  });
});

test('draw returns the spread before interpretation and preserves it on the webhook', async () => {
  let calls = 0;
  await withServer({ fetchImpl: async (url, options) => {
    calls++;
    if (url.endsWith('/v1/decisions')) return spreadDecision('deepDive');
    const prompt = JSON.parse(JSON.parse(options.body).message.text);
    assert.match(prompt.instruction, /tarot reader/);
    assert.equal(prompt.cards.length, 5);
    return jsonResponse({ reply: 'Reading' });
  } }, async base => {
    const { data } = await post(base, '/api/draw', { question: 'What might change?' });
    assert.equal(calls, 1);
    assert.equal(data.cards.length, 5);
    assert.equal((await post(base, '/api/interpret', data)).data.reading, 'Reading');
    assert.equal(calls, 2);
  });
});
