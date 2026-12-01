import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), '2ndbrain-search-')));
const root = path.join(tmp, 'Downloads');
fs.mkdirSync(root, { recursive: true });
process.env.SECONDBRAIN_DATA = path.join(tmp, 'data');
process.env.SECONDBRAIN_DOWNLOADS = root;

const { DatabaseSync } = await import('node:sqlite');
const { getDb, closeDb } = await import('../src/db.mjs');
const { searchFiles } = await import('../src/queries.mjs');

const triggerSql = () => getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'files_au'").get().sql;

// Run searches in this process and keep the SQL they use.
function captureSql(fn) {
  const real = DatabaseSync.prototype.prepare;
  const seen = [];
  DatabaseSync.prototype.prepare = function (sql) { seen.push(sql); return real.call(this, sql); };
  try { fn(); } finally { DatabaseSync.prototype.prepare = real; }
  return seen;
}

test('a filtered search runs the text search once, not once for each file', () => {
  for (const o of [{ q: 'a' }, { q: 'logo', category: 'image' }, { q: 'logo', root }, { q: 'a', folder: 'Docs', sort: 'newest' }, { q: 'a', subfolders: false }]) {
    const sqls = captureSql(() => searchFiles(o)).filter((s) => s.includes('files_fts MATCH'));
    assert.equal(sqls.length, o.subfolders === false ? 3 : 2); // the extra one counts matches in subfolders
    for (const sql of sqls) {
      const st = getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`);
      const args = Array.from({ length: (sql.match(/\?/g) || []).length }, (_, i) => (i === 0 ? '"a"*' : 1));
      const plan = st.all(...args).map((r) => r.detail);
      assert.match(plan[0], /SCAN files_fts VIRTUAL TABLE/, plan.join(' | '));
    }
  }
});

test('an index made by an older version gets the lighter update trigger, and search stays correct', () => {
  getDb().exec(`DROP TRIGGER files_au; CREATE TRIGGER files_au AFTER UPDATE ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, name, rel_path, source_url, tags, content)
    VALUES ('delete', old.id, old.name, old.rel_path, old.source_url, old.tags, old.content);
    INSERT INTO files_fts(rowid, name, rel_path, source_url, tags, content)
    VALUES (new.id, new.name, new.rel_path, new.source_url, new.tags, new.content); END;`);
  closeDb();
  assert.match(triggerSql(), /UPDATE OF name/);

  const db = getDb();
  const id = db.prepare(`INSERT INTO files (path, root, rel_path, name, ext, size, mtime, birthtime, category, seen_at)
    VALUES (?, ?, 'first.md', 'first.md', 'md', 1, 1, 1, 'text', 1)`).run(path.join(root, 'first.md'), root).lastInsertRowid;
  const ftsWrites = () => db.prepare('SELECT total_changes() n').get().n;
  let before = ftsWrites();
  db.prepare('UPDATE files SET seen_at = 2 WHERE id = ?').run(id);
  assert.equal(ftsWrites() - before, 1); // only the row itself
  db.prepare("UPDATE files SET name = 'second.md', rel_path = 'second.md', content = 'zebra' WHERE id = ?").run(id);
  assert.equal(searchFiles({ q: 'first' }).total, 0);
  assert.equal(searchFiles({ q: 'second' }).total, 1);
  assert.equal(searchFiles({ q: 'zebra' }).total, 1);
  closeDb();
});
