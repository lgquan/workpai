import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { messageText } from '../../src/official/project-history.mjs';
import { globalMessage } from '../memory/global/sources.mjs';

const turnLimit = 1000;
const eventLimit = 12000;
const byteLimit = 32 * 1024 * 1024;
const day = 24 * 60 * 60 * 1000;

function requestInput(data) {
  const usage = data.usage ?? data.stream?.findLast(item => item.chunk?.type === 'usage')?.chunk.usage;
  if (!usage) return 0;
  // DSH reports three disjoint input counters. totalTokens also includes output.
  const counts = [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)) return 0;
  const input = counts.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(input) ? input : 0;
}

// Read only as far back as the last settled step. A compaction or a
// newer step without usage invalidates the previous request's context size.
export function idleBoundaryEligible(events, now) {
  if (!Number.isSafeInteger(now)) return false;
  let end;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    const { type, data, time } = event;
    if (type === 'turn/end') {
      if (end || data.reason.kind !== 'completed' || !Number.isSafeInteger(time) || time <= 0 || now - time < day) return false;
      end = event;
    }
    if (type === 'turn/start' || type === 'step/start' || type === 'assistant/attempt' || type.startsWith('compaction/')) return false;
    if (type !== 'assistant/message') continue;
    if (!end || data.interrupted || data.turn !== end.data.turn) return false;
    const threshold = now - end.time >= 3 * day ? 16_000 : 32_000;
    return requestInput(data) > threshold;
  }
  return false;
}

// Use a completed turn as the only legal cut. A queued prompt can outlive turn/end.
export function segmentBoundary(events, now) {
  let turns = 0;
  let pending = 0;
  let completed = false;
  let compacting = false;
  let selected;
  let lastUsed;
  for (const { type, data } of events) {
    if (type === 'turn/start') completed = false;
    if (type === 'turn/end') {
      completed = data.reason.kind === 'completed';
      turns++;
    }
    if (type === 'compaction/start') compacting = true;
    if (type === 'compaction/end') compacting = false;
    if (type === 'agent/inbox/spliced') pending += data.inserted.length - (data.removedCount ?? 0);
    if (type === 'model/selection') selected = data;
    if (type === 'request/header') {
      const { config, adapterDefaults } = data.header;
      lastUsed = { provider: config.provider, model: config.model };
      if (config.reasoningEffort && !adapterDefaults?.reasoningEffort) lastUsed.reasoningEffort = config.reasoningEffort;
      if (selected?.provider === lastUsed.provider && selected.model === lastUsed.model
          && selected.reasoningEffort === lastUsed.reasoningEffort) selected = undefined;
    }
  }
  if (!completed || pending || compacting) return;
  const idle = idleBoundaryEligible(events, now);
  if (!idle && turns < turnLimit && events.length < eventLimit) {
    let bytes = 0;
    for (const event of events) {
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (bytes >= byteLimit) break;
    }
    if (bytes < byteLimit) return;
  }
  return { model: selected ?? lastUsed, context: recentContext(events, idle), idle };
}

// Bound the serialized excerpt without splitting Unicode characters. A byte
// budget keeps both CJK prose and escape-heavy code small across tokenizers.
function excerpt(text, bytes) {
  const chars = Array.from(text.slice(-bytes - 1));
  let start = chars.length;
  while (start > 0) {
    bytes -= Buffer.byteLength(JSON.stringify(chars[start - 1])) - 2;
    if (bytes < 0) break;
    start--;
  }
  return chars.slice(start).join('');
}

function recentContext(events, idle) {
  const summary = events.findLast(event => event.type === 'compaction/summary');
  const summaryText = messageText(summary?.data.summary);
  const messages = [];
  let remaining = idle ? 8192 : 12000;
  let turns = 0;
  for (let index = events.length - 1; index >= 0 && turns < 8 && remaining > 0; index--) {
    const event = events[index];
    if (event.type === 'turn/start') turns++;
    const message = globalMessage(event);
    if (!message) continue;
    const { role } = message;
    if (idle) {
      remaining -= Buffer.byteLength(JSON.stringify({ role, text: '' })) + 1;
      if (remaining <= 0) break;
    }
    const text = idle ? excerpt(message.text, Math.min(remaining, 3072)) : message.text.slice(-Math.min(remaining, 4000));
    if (!text) break;
    remaining -= idle ? Buffer.byteLength(JSON.stringify(text)) - 2 : text.length;
    messages.unshift({ role, text });
  }
  return JSON.stringify({ summary: idle ? excerpt(summaryText, 2048) : summaryText.slice(-4000), messages });
}

export async function readLog(persistence, id, signal) {
  const handle = await persistence.open(id, 'read', { signal });
  try {
    return (await handle.read(0, undefined, { signal })).events;
  } finally {
    await handle.close();
  }
}

// DSH decodes its entire compressed log even for a range read. Index immutable
// segments in independent local blocks. The original log remains authoritative.
export function historyIndex(directory, persistence, current) {
  let db;
  function database() {
    if (db) return db;
    const connection = new DatabaseSync(join(directory, 'history.sqlite'));
    try {
      connection.exec(`
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS blocks (
          session TEXT NOT NULL, start INTEGER NOT NULL, data BLOB NOT NULL,
          PRIMARY KEY (session, start)
        ) WITHOUT ROWID;
      `);
    } catch (error) {
      connection.close();
      throw error;
    }
    db = connection;
    return db;
  }

  function transaction(write) {
    const connection = database();
    connection.exec('BEGIN IMMEDIATE');
    try {
      write(connection);
      connection.exec('COMMIT');
    } catch (error) {
      connection.exec('ROLLBACK');
      throw error;
    }
  }

  function save(id, events) {
    transaction(connection => {
      const insert = connection.prepare('INSERT OR REPLACE INTO blocks VALUES (?, ?, ?)');
      for (let start = 0; start < events.length; start += 256) {
        const bytes = Buffer.from(JSON.stringify(events.slice(start, start + 256)));
        insert.run(id, start, zstdCompressSync(bytes));
      }
    });
  }

  async function block(row, end, signal) {
    signal?.throwIfAborted();
    // A legacy segment has no known length. Its final block gives us the
    // presentation offset without reopening the original log on each page.
    const start = end === undefined ? undefined : Math.floor((end - 1) / 256) * 256;
    const stored = start === undefined
      ? database().prepare('SELECT start, data FROM blocks WHERE session = ? ORDER BY start DESC LIMIT 1').get(row.sessionId)
      : database().prepare('SELECT start, data FROM blocks WHERE session = ? AND start = ?').get(row.sessionId, start);
    if (stored) {
      try {
        const events = JSON.parse(zstdDecompressSync(stored.data));
        if (events[0].seq === stored.start && events.at(-1).seq === stored.start + events.length - 1
            && (start === undefined || events.at(-1).seq === Math.min(start + 256, row.length) - 1)) return events;
      } catch { /* Regenerate an unreadable block from the native log. */ }
    }
    const events = await readLog(persistence, row.sessionId, signal);
    signal?.throwIfAborted();
    if (!current(row.sessionId) || (start !== undefined && events.length !== row.length)) throw new Error('Marina archive changed');
    if (start === undefined && !events.some(isMessage)) return [];
    save(row.sessionId, events);
    const first = start ?? Math.floor((events.length - 1) / 256) * 256;
    return events.slice(first, first + 256);
  }

  function page(history, before, signal) {
    return historyPage(history, before, async (row, end) => {
      try {
        return await block(row, end, signal);
      } catch (error) {
        if (error.name === 'SessionPersistenceNotFoundError' || error.code === 'ENOENT') return [];
        throw error;
      }
    });
  }

  // Build on first search, including segments written before chat search existed.
  // Only immutable logs go on disk. Commit each batch with its resume position.
  async function search(rows, { query, from, to }, offset, limit, signal, checkAccess) {
    const connection = database();
    connection.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS chat_text USING fts5(
        text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, role UNINDEXED, tokenize='trigram'
      );
      CREATE TABLE IF NOT EXISTS chat_progress (session TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    `);
    const progress = connection.prepare('SELECT cursor FROM chat_progress WHERE session = ?');
    const advance = connection.prepare('INSERT OR REPLACE INTO chat_progress VALUES (?, ?)');
    const insert = connection.prepare('INSERT INTO chat_text(text, session, seq, time, role) VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) {
      const id = row.sessionId;
      let start = progress.get(id)?.cursor ?? 0;
      while (start < row.length) {
        const messages = [];
        let end = start;
        while (end < Math.min(start + 2048, row.length)) {
          const events = await block(row, end + 1, signal);
          checkAccess();
          for (const event of events) {
            const message = globalMessage(event);
            if (message) messages.push(message);
          }
          end += events.length;
        }
        // A concurrent lookup may have indexed the same batch while reading.
        if ((progress.get(id)?.cursor ?? 0) === start) {
          transaction(() => {
            for (const { text, seq, time, role } of messages) insert.run(text, id, seq, time, role);
            advance.run(id, end);
          });
        }
        await yieldToHost();
        checkAccess();
        start = progress.get(id).cursor;
      }
    }
    // Trigrams match literal phrases including punctuation. One or two characters
    // (e.g. 海獭) need a substring check against the stored text instead.
    const short = [...query].length < 3;
    const condition = short ? 'instr(lower(text), lower(?)) > 0' : 'chat_text MATCH ?';
    const term = short ? query : '"' + query.replaceAll('"', '""') + '"';
    return connection.prepare(`SELECT session AS sessionId, seq, time, role, text FROM chat_text
      WHERE ${condition} AND time BETWEEN ? AND ? AND session IN (SELECT value FROM json_each(?))
      ORDER BY time DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(term, from, to, JSON.stringify(rows.map(row => row.sessionId)), limit, offset);
  }

  return {
    block, save, search, page,
    clear() {
      transaction(connection => connection.exec(`
        DELETE FROM blocks;
        DROP TABLE IF EXISTS chat_text;
        DROP TABLE IF EXISTS chat_progress;
      `));
    },
    close() { db?.close(); },
  };
}

function isMessage(event) {
  return event.type === 'user/message' || event.type === 'assistant/message';
}

// Each segment retains its native event numbers on disk. Only the presentation
// copy uses negative positions, leaving the live stream and memory citations intact.
// DSH requires nonnegative turn identities and sorts turns by their first event.
export async function historyPage(history, before, load) {
  let offset = 0;
  const entries = [];
  let messages = 0;
  for (const [segment, source] of history.entries()) {
    // A missing length is a model access boundary. Recover the display offset
    // lazily from the retired log's tail without changing that boundary.
    let block;
    let row = source;
    if (!source.length) {
      block = await load(source);
      if (!block.length) continue;
      row = { ...source, length: block.at(-1).seq + 1 };
    }
    offset += row.length;
    const end = Math.min(row.length, before + offset);
    if (end <= 0) continue;
    for (let index = end - 1; index >= 0; index--) {
      if (!block || index < block[0].seq) block = await load(row, index + 1);
      if (!block.length) break;
      const event = block[index - block[0].seq];
      if (event.type === 'turn/start' && messages >= 50 && entries.length) {
        entries.push(displayEntry(event, offset));
        return { entries: entries.reverse(), hasMore: index > 0 || segment + 1 < history.length };
      }
      if (isMessage(event)) messages++;
      entries.push(displayEntry(event, offset));
    }
  }
  return { entries: entries.reverse(), hasMore: false };
}

function displayEntry(event, offset) {
  const copy = { ...event, seq: event.seq - offset };
  if (Number.isInteger(event.data?.turn)) copy.data = { ...event.data, turn: Number.MAX_SAFE_INTEGER - offset + event.data.turn };
  if (event.sourceEventSeqs) copy.sourceEventSeqs = event.sourceEventSeqs.map(seq => seq - offset);
  return { type: 'event', event: copy };
}
