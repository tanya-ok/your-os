import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createEmbedder, embeddingEndpoint } from '../lib/embeddings.js';

const URL_OK = 'http://127.0.0.1:11434/v1/embeddings';
const env = (overrides = {}) => ({
  PERSONAL_OS_EMBEDDING_URL: URL_OK,
  PERSONAL_OS_EMBEDDING_MODEL: 'example-embedder',
  ...overrides,
});
const reply = (vectors) =>
  Response.json({ data: vectors.map((embedding, index) => ({ index, embedding })) });
const vector = (first) => [first, 0, 0, 0, 0, 0, 0, 4];

test('embedding endpoint accepts only a literal loopback host and the exact path', () => {
  for (const url of [
    URL_OK,
    'http://localhost:8080/v1/embeddings',
    'http://[::1]:8080/v1/embeddings',
    'https://127.0.0.1/v1/embeddings',
  ])
    assert.equal(embeddingEndpoint(url), url);
  for (const url of [
    'http://example.com/v1/embeddings',
    'http://127.0.0.1.example.com/v1/embeddings',
    'http://127.1:11434/v1/embeddings',
    'http://2130706433/v1/embeddings',
    'http://0.0.0.0:11434/v1/embeddings',
    'http://user:pass@127.0.0.1:11434/v1/embeddings',
    'http://127.0.0.1:11434/v1/embeddings?key=1',
    'http://127.0.0.1:11434/v1/embeddings/',
    'http://127.0.0.1:11434/api/embed',
    'http://127.0.0.1:99999/v1/embeddings',
    'file:///v1/embeddings',
    undefined,
  ])
    assert.equal(embeddingEndpoint(url), null);
});

test('embedder is off unless both a safe endpoint and a local model are configured', () => {
  const never = async () => assert.fail('no request expected');
  assert.equal(createEmbedder({ env: {}, fetchImpl: never }), null);
  assert.equal(
    createEmbedder({ env: { PERSONAL_OS_EMBEDDING_URL: URL_OK }, fetchImpl: never }),
    null
  );
  assert.equal(
    createEmbedder({ env: { PERSONAL_OS_EMBEDDING_MODEL: 'example' }, fetchImpl: never }),
    null
  );
  assert.equal(
    createEmbedder({
      env: env({ PERSONAL_OS_EMBEDDING_URL: 'https://api.example.com/v1/embeddings' }),
      fetchImpl: never,
    }),
    null
  );
  assert.equal(
    createEmbedder({
      env: env({ PERSONAL_OS_EMBEDDING_MODEL: 'example:cloud' }),
      fetchImpl: never,
    }),
    null
  );
  assert.equal(createEmbedder({ env: env(), fetchImpl: never }).model, 'example-embedder');
});

test('requests carry no credentials, refuse redirects and return normalized vectors in order', async () => {
  const calls = [];
  const embedder = createEmbedder({
    env: env({ OTHER_API_KEY: 'secret-value' }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const { input } = JSON.parse(options.body);
      // Reversed order checks that the index field is honoured.
      return Response.json({
        data: input.map((_, index) => ({ index, embedding: vector(index + 1) })).reverse(),
      });
    },
  });
  const texts = Array.from({ length: 20 }, (_, index) => `passage ${index}`);
  const vectors = await embedder.embed(texts);
  assert.equal(vectors.length, 20);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, URL_OK);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.redirect, 'error');
    assert.deepEqual(Object.keys(call.options.headers).sort(), ['accept', 'content-type']);
    assert.ok(!call.options.body.includes('secret-value'));
    assert.equal(JSON.parse(call.options.body).model, 'example-embedder');
  }
  assert.deepEqual(JSON.parse(calls[1].options.body).input, texts.slice(16));
  for (const item of vectors) {
    assert.ok(item instanceof Float32Array);
    assert.ok(Math.abs(item.reduce((sum, value) => sum + value * value, 0) - 1) < 1e-5);
  }
  assert.ok(vectors[1][0] > vectors[0][0]);
});

test('invalid embedding responses fail closed', async () => {
  const cases = [
    () => Response.json({ data: [] }),
    () => Response.json({ data: [{ index: 0, embedding: [1, 2] }] }),
    () => Response.json({ data: [{ index: 0, embedding: vector('x') }] }),
    () => Response.json({ data: [{ index: 0, embedding: new Array(8).fill(0) }] }),
    () => Response.json({ data: [{ index: 3, embedding: vector(1) }] }),
    () => new Response('not json'),
    () => new Response('{}', { status: 500 }),
    () => {
      throw new Error('connection refused');
    },
  ];
  for (const respond of cases) {
    const embedder = createEmbedder({ env: env(), fetchImpl: async () => respond() });
    await assert.rejects(embedder.embed(['text']), (error) => error.status === 502);
  }
  const embedder = createEmbedder({ env: env(), fetchImpl: async () => reply([vector(1)]) });
  await assert.rejects(embedder.embed(['']), (error) => error.status === 400);
});

test('a redirect from the local embedding server is refused by real fetch', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(307, { location: 'http://127.0.0.1:1/v1/embeddings' });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const embedder = createEmbedder({
    env: env({
      PERSONAL_OS_EMBEDDING_URL: `http://127.0.0.1:${server.address().port}/v1/embeddings`,
    }),
  });
  await assert.rejects(embedder.embed(['text']), (error) => error.status === 502);
});
