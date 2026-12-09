import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAgent } from '../lib/agent.js';
import { createEmbedder } from '../lib/embeddings.js';
import { defaultProfile } from '../lib/profile.js';
import { createRecordStore } from '../lib/record-store.js';
import { createRetrieval } from '../lib/retrieval.js';
import { safeRoot } from '../lib/safe-path.js';
import { atomicWrite } from '../lib/writer.js';
import { createApp } from '../server.js';

const ENV = {
  PERSONAL_OS_EMBEDDING_URL: 'http://127.0.0.1:11434/v1/embeddings',
  PERSONAL_OS_EMBEDDING_MODEL: 'toy-concepts',
};
// A toy embedding: one dimension per concept, so synonyms land close without shared words.
const CONCEPTS = [
  ['compost', 'soil', 'garden', 'earth', 'dirt', 'planting'],
  ['listening', 'conversation', 'hearing', 'talk'],
  ['shelf', 'books', 'reading', 'novels'],
  ['budget', 'invoice', 'money'],
];
function toyVector(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  const values = new Array(8).fill(0.01);
  for (const [index, concept] of CONCEPTS.entries())
    values[index] += words.filter((word) => concept.includes(word)).length;
  return values;
}
function toyFetch(calls = []) {
  return async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, input: body.input });
    return Response.json({
      data: body.input.map((text, index) => ({ index, embedding: toyVector(text) })),
    });
  };
}
const file = (name, text) => ({ path: `Projects/${name}.md`, text });
const FILES = [
  file('garden', '# Garden\nTurn the compost and check the soil before planting.\n'),
  file('human', '# Human\nPractise listening in one unhurried conversation.\n'),
  file('corner', '# Corner\nChoose three books for the shelf.\n'),
];

test('keyword retrieval is unchanged and needs no embedder when semantic is not requested', async () => {
  const calls = [];
  const embedder = createEmbedder({ env: ENV, fetchImpl: toyFetch(calls) });
  const plain = await createRetrieval().retrieve({ files: FILES, query: 'compost' });
  const withEmbedder = await createRetrieval({ embedder }).retrieve({
    files: FILES,
    query: 'compost',
  });
  assert.deepEqual(withEmbedder, plain);
  assert.equal(plain.retrieval.method, 'sqlite-fts5-bm25');
  assert.equal(calls.length, 0);
  await assert.rejects(
    createRetrieval().retrieve({ files: FILES, query: 'compost', semantic: true }),
    (error) => error.status === 409
  );
});

test('hybrid retrieval finds a passage with no shared words and labels how each one matched', async () => {
  const embedder = createEmbedder({ env: ENV, fetchImpl: toyFetch() });
  const retrieval = createRetrieval({ embedder });
  const keywordOnly = await retrieval.retrieve({ files: FILES, query: 'earth dirt' });
  assert.deepEqual(keywordOnly.notes, []);
  const hybrid = await retrieval.retrieve({
    files: FILES,
    query: 'earth dirt',
    semantic: true,
  });
  assert.equal(hybrid.retrieval.method, 'sqlite-fts5-vector-rrf');
  assert.equal(hybrid.retrieval.embeddingModel, 'toy-concepts');
  assert.deepEqual(hybrid.retrieval.sources[0], {
    path: 'Projects/garden.md',
    startLine: 1,
    endLine: 2,
    match: 'semantic',
  });
  assert.equal(hybrid.notes[0].text, FILES[0].text);
  const both = await retrieval.retrieve({ files: FILES, query: 'listening', semantic: true });
  assert.deepEqual(
    both.retrieval.sources.map((source) => [source.path, source.match]),
    [
      ['Projects/human.md', 'both'],
      ['Projects/corner.md', 'semantic'],
      ['Projects/garden.md', 'semantic'],
    ]
  );
});

test('vectors are cached by content, refreshed on change and dropped with the selection', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'personal-os-hybrid-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const databasePath = join(root, 'retrieval.sqlite');
  const calls = [];
  const embedder = createEmbedder({ env: ENV, fetchImpl: toyFetch(calls) });
  const retrieval = createRetrieval({ databasePath, embedder });
  const texts = () => calls.flatMap((call) => call.input);
  await retrieval.retrieve({ files: FILES, query: 'soil', semantic: true });
  assert.deepEqual(texts(), ['soil', ...FILES.map((item) => item.text)]);
  calls.length = 0;
  await retrieval.retrieve({ files: FILES, query: 'soil', semantic: true });
  assert.deepEqual(texts(), ['soil']);
  calls.length = 0;
  const changed = [file('garden', '# Garden\nA new budget note.\n'), FILES[1]];
  const result = await retrieval.retrieve({ files: changed, query: 'money', semantic: true });
  assert.deepEqual(texts(), ['money', changed[0].text]);
  assert.equal(result.retrieval.sources[0].path, 'Projects/garden.md');
  assert.ok(!result.retrieval.sources.some((source) => source.path === 'Projects/corner.md'));
  const database = new DatabaseSync(databasePath);
  t.after(() => database.close());
  assert.equal(database.prepare('SELECT count(*) AS count FROM vectors').get().count, 2);
  // A different model must not reuse stored vectors.
  const other = createEmbedder({
    env: { ...ENV, PERSONAL_OS_EMBEDDING_MODEL: 'other-toy' },
    fetchImpl: toyFetch(calls),
  });
  calls.length = 0;
  await createRetrieval({ databasePath, embedder: other }).retrieve({
    files: changed,
    query: 'money',
    semantic: true,
  });
  assert.equal(texts().length, 3);
  assert.deepEqual(
    database
      .prepare('SELECT DISTINCT model FROM vectors')
      .all()
      .map((row) => row.model),
    ['other-toy']
  );
});

test('an unavailable embedding server fails the request instead of silently dropping semantics', async () => {
  const embedder = createEmbedder({
    env: ENV,
    fetchImpl: async () => {
      throw new Error('connection refused');
    },
  });
  await assert.rejects(
    createRetrieval({ embedder }).retrieve({ files: FILES, query: 'soil', semantic: true }),
    (error) => error.status === 502 && /embedding/i.test(error.message)
  );
});

async function vault(t) {
  const root = await safeRoot(await mkdtemp(join(tmpdir(), 'personal-os-hybrid-agent-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'vault', 'Projects'), { recursive: true });
  for (const item of FILES)
    await atomicWrite(
      join(root, 'vault', item.path),
      `---\ntitle: ${item.path}\narea: home\nstatus: active\n---\n${item.text}`
    );
  return root;
}
const selection = {
  projectIds: ['garden', 'human', 'corner'],
  includeTasks: false,
  includeReview: false,
  instruction: '',
  query: 'earth dirt',
};

test('agent context stays keyword-only by default and shows hybrid sources when asked', async (t) => {
  const root = join(await vault(t), 'vault');
  const calls = [];
  const agent = createAgent({ root, env: ENV, fetchImpl: toyFetch(calls) });
  assert.deepEqual(agent.providers().semanticSearch, {
    configured: true,
    model: 'toy-concepts',
    endpoint: ENV.PERSONAL_OS_EMBEDDING_URL,
  });
  const keyword = await agent.context(selection);
  assert.equal(keyword.retrieval.method, 'sqlite-fts5-bm25');
  assert.deepEqual(keyword.retrieval.sources, []);
  assert.equal(calls.length, 0);
  const hybrid = await agent.context({ ...selection, semantic: true });
  assert.equal(hybrid.retrieval.method, 'sqlite-fts5-vector-rrf');
  assert.equal(hybrid.retrieval.embeddingModel, 'toy-concepts');
  assert.equal(hybrid.retrieval.sources[0].path, 'Projects/garden.md');
  assert.equal(hybrid.retrieval.sources[0].vault, 'Main Vault');
  assert.equal(hybrid.retrieval.sources[0].match, 'semantic');
  assert.ok(calls.every((call) => call.url === ENV.PERSONAL_OS_EMBEDDING_URL));
  // The preview a person inspects carries the same sources that reach the model.
  assert.deepEqual(JSON.parse(hybrid.text).retrieval.sources, hybrid.retrieval.sources);
  // Without a query nothing is retrieved, so nothing is embedded.
  calls.length = 0;
  const whole = await agent.context({ ...selection, query: undefined, semantic: true });
  assert.equal(whole.retrieval, undefined);
  assert.equal(calls.length, 0);
});

test('agent refuses a semantic request when no embedding server is configured', async (t) => {
  const root = join(await vault(t), 'vault');
  const agent = createAgent({
    root,
    env: {},
    fetchImpl: async () => assert.fail('no request expected'),
  });
  assert.deepEqual(agent.providers().semanticSearch, { configured: false });
  await assert.rejects(
    agent.context({ ...selection, semantic: true }),
    (error) => error.status === 409
  );
  assert.equal((await agent.context(selection)).retrieval.method, 'sqlite-fts5-bm25');
});

test('HTTP context requires the agent opt-in before any passage reaches the embedding server', async (t) => {
  const root = await vault(t);
  const calls = [];
  const records = createRecordStore({ root: join(root, 'vault') });
  const app = createApp({
    vaultRoot: join(root, 'vault'),
    profilePath: join(root, 'profile.json'),
    mode: 'vault',
    writable: false,
    agentEnv: ENV,
    agentFetch: toyFetch(calls),
  });
  const post = async (body) => {
    const response = await app.request('http://localhost/api/agent/context', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await post({ ...selection, semantic: true })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await post(selection)).status, 200);
  assert.equal(calls.length, 0);
  await records.mutate('settings-workspace', (old) => ({
    ...(old || defaultProfile()),
    agent: { enabled: true, persistTranscript: false },
  }));
  const allowed = await post({ ...selection, semantic: true });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.retrieval.sources[0].match, 'semantic');
  assert.ok(calls.length > 0);
  await records.close();
});
