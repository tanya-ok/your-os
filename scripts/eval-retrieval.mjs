// Retrieval eval over the bundled synthetic vaults. It runs the same agent context path as the
// AI Agent page: every demo note selected, one query per case. Keyword mode always runs. Hybrid
// mode runs only when a local embedding server is configured; nothing is installed or downloaded.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createAgent } from '../lib/agent.js';
import { safeRoot } from '../lib/safe-path.js';
import { readProjects } from '../lib/workspace.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: join(root, '.env'), quiet: true });

const MAIN = 'Main Vault';
const SELF = 'Person-self-model';
const AI = 'AI-Model';
// "keyword" queries reuse words from the target note. "paraphrase" queries describe the note in
// other words, which is the case keyword search is expected to miss.
const CASES = [
  ['keyword', 'tomato seniority soil', MAIN, 'Projects/career-roadmap.md'],
  ['keyword', 'afternoon of making and sharing', MAIN, 'Projects/community-workshop.md'],
  ['keyword', 'forest steward squirrels', MAIN, 'Projects/after-ai.md'],
  ['keyword', 'weekly rotation Tuesday', MAIN, 'Projects/field-guide.md'],
  ['keyword', 'first three books inviting shelf', MAIN, 'Projects/reading-corner.md'],
  ['keyword', 'untrusted data permissions', AI, 'Projects/agent-model.md'],
  ['keyword', 'daily check-in energy mood', SELF, 'Projects/self-model.md'],
  [
    'paraphrase',
    'switching profession from technology to growing plants',
    MAIN,
    'Projects/career-roadmap.md',
  ],
  [
    'paraphrase',
    'organising a neighbourhood event where people craft together',
    MAIN,
    'Projects/community-workshop.md',
  ],
  [
    'paraphrase',
    'what will my identity be once machines do the thinking',
    MAIN,
    'Projects/after-ai.md',
  ],
  [
    'paraphrase',
    'becoming better at hearing others and tolerating doubt',
    MAIN,
    'Projects/field-guide.md',
  ],
  ['paraphrase', 'a calm nook for novels', MAIN, 'Projects/reading-corner.md'],
  ['paraphrase', 'my pending chores and errands', MAIN, 'Tasks.md'],
  ['paraphrase', 'looking back over the last seven days', MAIN, 'Weekly-review.md'],
  ['paraphrase', 'rules the helper must obey about consent', AI, 'Projects/agent-model.md'],
  ['paraphrase', 'which tempo keeps me inquisitive', SELF, 'Projects/self-model.md'],
].map(([kind, query, vault, path]) => ({ kind, query, vault, path }));

const mainRoot = await safeRoot(join(root, 'demo', 'vault'));
const vaultRoots = {
  self: await safeRoot(join(root, 'demo', 'vaults', 'Person-self-model')),
  ai: await safeRoot(join(root, 'demo', 'vaults', 'AI-Model')),
};
const agent = createAgent({ root: mainRoot, env: process.env, vaultRoots });
const selection = {
  projectIds: (await readProjects(mainRoot)).map((project) => project.id),
  includeTasks: true,
  includeReview: true,
  instruction: '',
  vaultProjects: (
    await Promise.all(
      Object.entries(vaultRoots).map(async ([vault, path]) =>
        (await readProjects(path)).map((project) => ({ vault, id: project.id }))
      )
    )
  ).flat(),
};

/** Note-level rank of the expected note among the sources retrieved from its own vault. */
function rankOf(sources, expected) {
  const paths = [];
  for (const source of sources)
    if (source.vault === expected.vault && !paths.includes(source.path)) paths.push(source.path);
  return paths.indexOf(expected.path) + 1;
}

async function run(semantic) {
  const rows = [];
  for (const item of CASES) {
    const preview = await agent.context({
      ...selection,
      query: item.query,
      ...(semantic ? { semantic: true } : {}),
    });
    rows.push({ ...item, rank: rankOf(preview.retrieval.sources, item) });
  }
  return rows;
}

function summary(rows) {
  const share = (count) => (rows.length ? (count / rows.length).toFixed(2) : 'n/a');
  return {
    cases: rows.length,
    'hit@1': share(rows.filter((row) => row.rank === 1).length),
    'hit@3': share(rows.filter((row) => row.rank >= 1 && row.rank <= 3).length),
    mrr: share(rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0)),
  };
}

function report(label, rows) {
  console.log(`\n${label}`);
  for (const row of rows)
    console.log(
      `  ${row.rank === 1 ? 'ok  ' : row.rank ? `#${row.rank}  ` : 'miss'} ${row.kind.padEnd(10)} ${row.vault} · ${row.path} <- "${row.query}"`
    );
  const table = {};
  for (const kind of ['keyword', 'paraphrase'])
    table[kind] = summary(rows.filter((row) => row.kind === kind));
  table.all = summary(rows);
  console.table(table);
  return table;
}

const semanticSearch = agent.providers().semanticSearch;
console.log(
  `Corpus: ${selection.projectIds.length + 2} Main Vault notes, ${selection.vaultProjects.length} model vault notes, ${CASES.length} cases.`
);
const keyword = report('Keyword only (SQLite FTS5 / BM25)', await run(false));
if (semanticSearch.configured) {
  try {
    report(
      `Hybrid (FTS5 + local embeddings, reciprocal rank fusion), model ${semanticSearch.model}`,
      await run(true)
    );
  } catch (error) {
    console.error(`\nHybrid run failed: ${error.message}`);
    process.exitCode = 1;
  }
} else {
  console.log(
    '\nHybrid run skipped: set PERSONAL_OS_EMBEDDING_URL and PERSONAL_OS_EMBEDDING_MODEL to a local embedding server to include it.'
  );
}
// Keyword results are deterministic on the bundled notes, so they guard against regressions.
if (keyword.keyword['hit@3'] !== '1.00') {
  console.error('\nKeyword regression: a keyword case is no longer in the top 3.');
  process.exitCode = 1;
}
