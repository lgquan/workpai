import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openMemoryStore } from '../../plugins/memory/store.mjs';
import { searchTokens } from '../../src/official/search-text.mjs';

const { docs, queries } = JSON.parse(await readFile(new URL('./fixtures.json', import.meta.url), 'utf8'));
// Match the terms stored by the memory plugin for the Edge comparison.
const terms = text => [searchTokens(text), ...(text.match(/[A-Za-z0-9]+(?:[._/\\:-][A-Za-z0-9]+)+/gu) ?? [])
  .map(identifier => identifier.toLowerCase().replace(/[^a-z0-9]+/gu, ' '))].join(' ');

const folder = await mkdtemp(join(tmpdir(), 'workpai-memory-benchmark-'));
const db = openMemoryStore(folder, searchTokens);
try {
  const occurredAt = '2026-12-08T00:00:00Z';
  const started = performance.now();
  db.index('project', 'project-notes', docs.map(([id, text]) => ({ id, text, role: 'user', occurredAt })), true);
  const indexMs = performance.now() - started;
  db.index('external', 'external', [{ id: 'out-of-scope', text: '390px E_LAYOUT-42', role: 'user', occurredAt }], true);
  const timings = [];
  const rankings = [];
  for (let repeat = 0; repeat < 8; repeat++) {
    for (const [kind, query, expected] of queries) {
      const started = performance.now();
      const lexical = db.search('project', ['project-notes'], query, 12).map(hit => hit.messageId);
      timings.push(performance.now() - started);
      if (lexical.includes('out-of-scope')) throw new Error('Search returned an outside workspace');
      if (repeat === 0) rankings.push({ kind, query, truth: expected ? expected.split('|') : [], lexical, terms: terms(query) });
    }
  }
  timings.sort((left, right) => left - right);
  console.log(JSON.stringify({ docs: docs.map(([id, text]) => ({ id, text, terms: terms(text) })), rankings,
    indexMs, p50: timings[Math.floor(timings.length * 0.5)], p95: timings[Math.floor(timings.length * 0.95)] }));
} finally {
  db.close();
  if (dirname(folder).toLowerCase() === tmpdir().toLowerCase()) await rm(folder, { recursive: true, force: true });
}
