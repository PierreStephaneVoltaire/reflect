import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, validateConfig } from '../server.mjs';

const config = { apiKey: 'test-key', litellmApiKey: 'llm-test-key', agentId: 'agt_tarot_test', decisionModel: 'gpt-6-luna', litellmBaseUrl: 'https://llm.test', baseUrl: 'https://chat.example.invalid' };
const deck = JSON.parse(await readFile(new URL('../deck.json', import.meta.url), 'utf8'));
const completed = (output_text = 'Consider what this card invites you to notice.') => ({ status: 'completed', output_text });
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

for (const [spreadId, count, expectedPositions] of [
  ['daily', 1, ['Guidance for today']],
  ['situation', 3, ['Situation', 'Challenge', 'Advice']],
  ['deepDive', 5, ['Present', 'Challenge', 'Foundation / past', 'Near future', 'Outcome / advice']]
]) {
  test(`${spreadId} spread draws distinct cards with upright/reversed meanings`, async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      const payload = JSON.parse(options.body); calls.push({ url, payload });
      if (url.endsWith('/v1/chat/completions')) return jsonResponse({ choices: [{ message: { content: JSON.stringify({ spreadId }) } }] });
      if (url.endsWith('/api/v1/topics')) return jsonResponse({ data: { id: `topic-${spreadId}` } });
      return jsonResponse(completed());
    };
    await withServer({ fetchImpl }, async (base) => {
      const { status, data } = await post(base, '/api/reading', { question: 'What should I pay attention to?' });
      assert.equal(status, 200);
      assert.equal(data.spreadId, spreadId);
      assert.equal(data.topicId, `topic-${spreadId}`);
      assert.equal(data.topicUrl, `https://chat.example.invalid/topic/topic-${spreadId}`);
      assert.equal(data.cards.length, count);
      assert.deepEqual(data.cards.map((card) => card.position), expectedPositions);
      assert.equal(new Set(data.cards.map((card) => card.card)).size, count);
      for (const card of data.cards) {
        assert.ok(['upright', 'reversed'].includes(card.orientation));
        const canonical = deck.find((entry) => entry.name === card.card);
        assert.equal(card.meaning, canonical[card.orientation]);
      }
      assert.equal(data.reading, 'Consider what this card invites you to notice.');
      assert.equal(calls.length, 4);
      assert.equal(calls[0].url, 'https://llm.test/v1/chat/completions');
      assert.equal(calls[0].payload.model, 'gpt-6-luna');
      assert.equal(calls[0].payload.response_format.json_schema.schema.properties.spreadId.enum.length, 3);
      assert.equal(calls[1].url, 'https://chat.example.invalid/api/v1/topics');
      assert.equal(calls[1].payload.agentId, config.agentId);
      assert.equal(calls[2].payload.model, config.agentId);
      assert.equal(calls[2].payload.metadata.topicId, `topic-${spreadId}`);
      assert.deepEqual(calls[2].payload.tools, []);
      assert.equal(calls[3].url, `https://chat.example.invalid/api/v1/topics/topic-${spreadId}/threads`);
      assert.equal(calls[3].payload.type, 'standalone');
      assert.equal(calls[3].payload.message.role, 'assistant');
    });
  });
}

test('rejects invalid spread choice from decision model without drawing', async () => {
  let calls = 0;
  await withServer({ fetchImpl: async () => { calls++; return jsonResponse({ choices: [{ message: { content: '{"spreadId":"six-card"}' } }] }); } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'Help me reflect' });
    assert.equal(result.status, 502);
    assert.match(result.data.error, /invalid spread/i);
    assert.equal(calls, 1);
  });
});

test('defaults to IF and gpt-6-luna, supports overrides, and requires both API keys', async () => {
  assert.throws(() => validateConfig({}), /LOBEHUB_API_KEY, LITELLM_API_KEY/);
  assert.throws(() => validateConfig({ LOBEHUB_API_KEY: 'test-key' }), /LITELLM_API_KEY/);
  assert.throws(() => validateConfig({ LITELLM_API_KEY: 'llm-key' }), /LOBEHUB_API_KEY/);
  assert.equal(validateConfig({ LOBEHUB_API_KEY: 'test-key', LITELLM_API_KEY: 'llm-key' }).agentId, 'agt_example');
  assert.equal(validateConfig({ LOBEHUB_API_KEY: 'test-key', LITELLM_API_KEY: 'llm-key' }).decisionModel, 'gpt-6-luna');
  assert.equal(validateConfig({ LOBEHUB_API_KEY: 'test-key', LITELLM_API_KEY: 'llm-key', LOBEHUB_TAROT_AGENT_ID: 'agt_custom' }).agentId, 'agt_custom');
  assert.equal(validateConfig({ LOBEHUB_API_KEY: 'test-key', LITELLM_API_KEY: 'llm-key', LITELLM_DECISION_MODEL: 'custom-model' }).decisionModel, 'custom-model');
});

test('reports missing API config clearly and reports upstream API failures', async () => {
  await withServer({ config: undefined, env: {}, fetchImpl: async () => { throw new Error('must not call network'); } }, async (base) => {
    // createServer uses the explicit empty env for config validation.
    const result = await post(base, '/api/reading', { question: 'Will I need a key?' });
    assert.equal(result.status, 503);
    assert.match(result.data.error, /LOBEHUB_API_KEY/);
  });
  await withServer({ config: undefined, env: { LOBEHUB_API_KEY: 'present' }, fetchImpl: async () => { throw new Error('must not call network'); } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'Does LiteLLM need its own key?' });
    assert.equal(result.status, 503);
    assert.match(result.data.error, /LITELLM_API_KEY/);
  });
  await withServer({ fetchImpl: async () => jsonResponse({ message: 'scope denied' }, 403) }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'Will this work?' });
    assert.equal(result.status, 502);
    assert.match(result.data.error, /scope denied/);
  });
});

test('timeout keeps the same draw and retry interpretation receives identical card data', async () => {
  let interpretationAttempts = 0;
  const interpretationInputs = [];
  const topicMetadata = [];
  const topicThreadUrls = [];
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/v1/chat/completions')) return jsonResponse({ choices: [{ message: { content: '{"spreadId":"situation"}' } }] });
    if (url.endsWith('/api/v1/topics')) return jsonResponse({ data: { id: 'topic-retry' } });
    if (url.endsWith('/threads')) { topicThreadUrls.push(url); return jsonResponse({ data: { id: 'thread-retry' } }, 201); }
    interpretationAttempts++;
    const payload = JSON.parse(options.body);
    interpretationInputs.push(payload.input);
    topicMetadata.push(payload.metadata?.topicId);
    if (interpretationAttempts === 1) return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
    return jsonResponse(completed('A fresh angle appears through the same cards.'));
  };
  await withServer({ fetchImpl, timeoutMs: 12 }, async (base) => {
    const first = await post(base, '/api/reading', { question: 'How can I approach a change?' });
    assert.equal(first.status, 200);
    assert.equal(first.data.reading, null);
    assert.match(first.data.interpretationError, /timed out/i);
    assert.equal(first.data.cards.length, 3);
    const saved = structuredClone(first.data);
    const retry = await post(base, '/api/interpret', { question: saved.question, spreadId: saved.spreadId, cards: saved.cards, topicId: saved.topicId });
    assert.equal(retry.status, 200);
    assert.match(retry.data.reading, /same cards/);
    assert.deepEqual(JSON.parse(interpretationInputs[0]), JSON.parse(interpretationInputs[1]));
    assert.deepEqual(saved.cards.map((card) => card.card), first.data.cards.map((card) => card.card));
    assert.equal(saved.topicId, 'topic-retry');
    assert.equal(interpretationAttempts, 2);
    assert.deepEqual(topicMetadata, ['topic-retry', 'topic-retry']);
    assert.deepEqual(topicThreadUrls, ['https://chat.example.invalid/api/v1/topics/topic-retry/threads']);
  });
});

test('reading failure also returns visible cards for retry', async () => {
  let calls = 0;
  await withServer({ fetchImpl: async (url) => {
    calls++;
    if (url.endsWith('/v1/chat/completions')) return jsonResponse({ choices: [{ message: { content: '{"spreadId":"daily"}' } }] });
    if (url.endsWith('/api/v1/topics')) return jsonResponse({ data: { id: 'topic-reading-error' } });
    return jsonResponse({ message: 'agent unavailable' }, 502);
  } }, async (base) => {
    const result = await post(base, '/api/reading', { question: 'What is worth noticing?' });
    assert.equal(result.status, 200);
    assert.equal(result.data.cards.length, 1);
    assert.equal(result.data.reading, null);
    assert.match(result.data.interpretationError, /agent unavailable/);
  });
});
