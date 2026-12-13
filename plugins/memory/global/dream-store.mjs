export function createDreamStore(db, transaction, tokenize) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_reviews (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, period TEXT NOT NULL, day TEXT NOT NULL,
      signature TEXT NOT NULL, revision INTEGER NOT NULL, document TEXT NOT NULL,
      UNIQUE(scope, period, day)
    );
    CREATE INDEX IF NOT EXISTS memory_reviews_by_date ON memory_reviews(period, day DESC, scope);
    CREATE TABLE IF NOT EXISTS memory_review_archives (
      scope TEXT PRIMARY KEY, title TEXT NOT NULL, pending INTEGER NOT NULL, removed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_review_jobs (
      scope TEXT NOT NULL, period TEXT NOT NULL, day TEXT NOT NULL, signature TEXT NOT NULL,
      attempts INTEGER NOT NULL, due INTEGER, failure TEXT, PRIMARY KEY(scope, period, day)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_review_terms USING fts5(terms);
    INSERT INTO memory_review_terms(memory_review_terms, rank)
      SELECT 'secure-delete', 1 WHERE NOT EXISTS (SELECT 1 FROM memory_review_terms_config WHERE k = 'secure-delete');
  `);
  const get = db.prepare('SELECT id, signature, revision, document FROM memory_reviews WHERE scope = ? AND period = ? AND day = ?');
  const getJob = db.prepare('SELECT signature, attempts, due, failure FROM memory_review_jobs WHERE scope = ? AND period = ? AND day = ?');
  const begin = db.prepare(`INSERT INTO memory_review_jobs VALUES (?, ?, ?, ?, 1, NULL, NULL)
    ON CONFLICT(scope, period, day) DO UPDATE SET attempts =
      CASE WHEN memory_review_jobs.signature = excluded.signature THEN attempts + 1 ELSE 1 END,
      signature = excluded.signature, due = NULL, failure = NULL RETURNING attempts`);
  const finish = db.prepare('DELETE FROM memory_review_jobs WHERE scope = ? AND period = ? AND day = ?');
  const removeTerms = db.prepare('DELETE FROM memory_review_terms WHERE rowid = ?');
  const metadata = db.prepare('SELECT scope, period, day, signature, revision FROM memory_reviews');
  const failures = db.prepare('SELECT count(*) AS count FROM memory_review_jobs WHERE failure IS NOT NULL AND due IS NULL');
  const jobs = db.prepare('SELECT scope, period, day FROM memory_review_jobs');
  function parse(row) {
    return row && { ...JSON.parse(row.document), revision: row.revision };
  }
  return {
    get: (scope, period, day) => parse(get.get(scope, period, day)),
    inventory: () => metadata.all(),
    jobs: () => jobs.all(),
    archive(scope) {
      return db.prepare('SELECT title, pending, removed_at AS removedAt FROM memory_review_archives WHERE scope = ?').get(scope);
    },
    archives() {
      return db.prepare('SELECT scope AS id, title, pending FROM memory_review_archives ORDER BY removed_at DESC, scope').all();
    },
    stageArchive(scope, title, at, retained) {
      transaction(() => {
        for (const row of metadata.all().filter(row => row.scope === scope)) {
          if (retained.some(item => item.day === row.day && item.period === row.period)) continue;
          const stale = get.get(scope, row.period, row.day);
          if (stale) removeTerms.run(stale.id);
          db.prepare('DELETE FROM memory_reviews WHERE scope = ? AND period = ? AND day = ?').run(scope, row.period, row.day);
        }
        db.prepare('INSERT OR REPLACE INTO memory_review_archives VALUES (?, ?, 1, ?)').run(scope, title, at);
      });
    },
    settleArchive(scope, removed) {
      if (removed) {
        transaction(() => {
          db.prepare('UPDATE memory_review_archives SET pending = 0 WHERE scope = ?').run(scope);
          db.prepare('DELETE FROM memory_review_jobs WHERE scope = ?').run(scope);
        });
      } else db.prepare('DELETE FROM memory_review_archives WHERE scope = ? AND pending = 1').run(scope);
    },
    removeArchive(scope, period, day) {
      transaction(() => {
        const rows = db.prepare('SELECT id, period, day, document FROM memory_reviews WHERE scope = ?').all(scope);
        for (const row of rows) {
          const dependent = period === 'day' && JSON.parse(row.document).days?.some(source => source.day === day);
          if (period && !dependent && (row.period !== period || row.day !== day)) continue;
          removeTerms.run(row.id);
          db.prepare('DELETE FROM memory_reviews WHERE id = ?').run(row.id);
        }
        if (!db.prepare('SELECT 1 FROM memory_reviews WHERE scope = ? LIMIT 1').get(scope)) {
          db.prepare('DELETE FROM memory_review_archives WHERE scope = ?').run(scope);
        }
      });
    },
    failedCount: () => failures.get().count,
    job: (scope, period, day) => getJob.get(scope, period, day),
    begin: (scope, period, day, signature) => begin.get(scope, period, day, signature).attempts,
    failed(scope, period, day, due, code) {
      db.prepare('UPDATE memory_review_jobs SET due = ?, failure = ? WHERE scope = ? AND period = ? AND day = ?')
        .run(due, code, scope, period, day);
    },
    defer(scope, period, day) {
      db.prepare('UPDATE memory_review_jobs SET attempts = attempts - 1 WHERE scope = ? AND period = ? AND day = ?')
        .run(scope, period, day);
    },
    recoverInterruptedJobs() {
      db.exec("UPDATE memory_review_jobs SET failure = 'review-interrupted' WHERE attempts >= 3 AND failure IS NULL;");
    },
    cancel: (scope, period, day) => finish.run(scope, period, day),
    save(scope, period, day, signature, review) {
      transaction(() => {
        const saved = db.prepare(`INSERT INTO memory_reviews(scope, period, day, signature, revision, document)
          VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(scope, period, day) DO UPDATE SET signature = excluded.signature,
          revision = revision + 1, document = excluded.document RETURNING id`)
          .get(scope, period, day, signature, JSON.stringify(review));
        removeTerms.run(saved.id);
        db.prepare('INSERT INTO memory_review_terms(rowid, terms) VALUES (?, ?)')
          .run(saved.id, tokenize([review.project, review.title, review.body].filter(Boolean).join('\n')));
        finish.run(scope, period, day);
      });
    },
    retry() {
      db.exec('UPDATE memory_review_jobs SET attempts = 0, due = NULL, failure = NULL WHERE failure IS NOT NULL;');
    },
    remove(scope, period, day) {
      transaction(() => {
        const row = get.get(scope, period, day);
        if (row) removeTerms.run(row.id);
        db.prepare('DELETE FROM memory_reviews WHERE scope = ? AND period = ? AND day = ?').run(scope, period, day);
        finish.run(scope, period, day);
      });
    },
    clearPersonal() {
      db.exec(`DELETE FROM memory_review_terms WHERE rowid IN (SELECT id FROM memory_reviews WHERE scope = '');
        DELETE FROM memory_reviews WHERE scope = ''; DELETE FROM memory_review_jobs WHERE scope = '';`);
    },
    list({ scope, project, historical = false, period, before }) {
      return db.prepare(`SELECT revision, document FROM memory_reviews WHERE
        (scope <> '') = ? AND (scope IN (SELECT scope FROM memory_review_archives WHERE pending = 0)) = ?
        AND (? IS NULL OR scope = ?) AND period = ? AND (day < ? OR (day = ? AND scope > ?))
        ORDER BY day DESC, scope LIMIT 100`).all(Number(project), Number(historical), scope ?? null, scope ?? null, period, before?.day ?? '9999-12-31',
        before?.day ?? '9999-12-31', before?.scope ?? '').map(parse);
    },
    search(query, { scope, project, historical = false, from, to }) {
      const words = [...new Set(tokenize(query).split(/\s+/u).filter(Boolean))].slice(0, 60);
      if (!words.length) return [];
      const expression = words.map(word => `"${word.replaceAll('"', '""')}"`).join(' OR ');
      return db.prepare(`SELECT r.revision, r.document FROM memory_review_terms
        JOIN memory_reviews r ON r.id = memory_review_terms.rowid WHERE memory_review_terms MATCH ?
        AND (r.scope <> '') = ? AND (? IS NULL OR r.scope = ?) AND r.day >= ? AND r.day <= ?
        AND (r.scope IN (SELECT scope FROM memory_review_archives a WHERE a.pending = 0)) = ?
        ORDER BY bm25(memory_review_terms), r.day DESC LIMIT 24`)
        .all(expression, Number(project), scope ?? null, scope ?? null, from, to, Number(historical)).map(parse);
    },
  };
}
