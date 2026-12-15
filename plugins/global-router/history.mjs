import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { messageText } from '../../src/official/project-history.mjs';
import { globalMessage } from '../memory/global/sources.mjs';

const turnLimit = 1000;
const eventLimit = 12000;
const byteLimit = 32 * 1024 * 1024;

// Use a completed turn as the only legal cut. A queued prompt can outlive turn/end.
export function segmentBoundary(events) {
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
  if (turns < turnLimit && events.length < eventLimit) {
    let bytes = 0;
    for (const event of events) {
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (bytes >= byteLimit) break;
    }
    if (bytes < byteLimit) return;
  }
  return { model: selected ?? lastUsed, context: recentContext(events) };
}

function recentContext(events) {
  const summary = events.findLast(event => event.type === 'compaction/summary');
  const messages = [];
  let remaining = 12000;
  let turns = 0;
  for (let index = events.length - 1; index >= 0 && turns < 8 && remaining > 0; index--) {
    const event = events[index];
    if (event.type === 'turn/start') turns++;
    const message = globalMessage(event);
    if (!message) continue;
    const text = message.text.slice(-Math.min(remaining, 4000));
    messages.unshift({ role: message.role, text });
    remaining -= text.length;
  }
  return JSON.stringify({ summary: messageText(summary?.data.summary).slice(-4000), messages });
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
    const start = Math.floor((end - 1) / 256) * 256;
    const stored = database().prepare('SELECT data FROM blocks WHERE session = ? AND start = ?').get(row.sessionId, start);
    if (stored) {
      try {
        const events = JSON.parse(zstdDecompressSync(stored.data));
        if (events[0].seq === start && events.at(-1).seq === Math.min(start + 256, row.length) - 1) return events;
      } catch { /* Regenerate an unreadable block from the native log. */ }
    }
    const events = await readLog(persistence, row.sessionId, signal);
    if (events.length !== row.length || !current(row.sessionId)) throw new Error('Marina archive changed');
    save(row.sessionId, events);
    return events.slice(start, start + 256);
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
    block, save, search,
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

// Each segment retains its native event numbers on disk. Only the presentation
// copy uses negative positions, leaving the live stream and memory citations intact.
// DSH requires nonnegative turn identities and sorts turns by their first event.
export async function historyPage(history, before, load) {
  let offset = 0;
  const entries = [];
  let messages = 0;
  for (const [segment, row] of history.entries()) {
    if (!row.length) break; // Older access scopes are isolated from this chat.
    offset += row.length;
    const end = Math.min(row.length, before + offset);
    if (end <= 0) continue;
    let block;
    for (let index = end - 1; index >= 0; index--) {
      if (!block || index < block[0].seq) block = await load(row, index + 1);
      const event = block[index - block[0].seq];
      if (event.type === 'turn/start' && messages >= 50 && entries.length) {
        entries.push(displayEntry(event, offset));
        return { entries: entries.reverse(), hasMore: index > 0 || history[segment + 1]?.length > 0 };
      }
      if (event.type === 'user/message' || event.type === 'assistant/message') messages++;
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
