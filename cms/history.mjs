import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { applySources, changedFiles, childPath, sources, writeAtomic } from './files.mjs';

export class History {
  constructor(root) {
    this.root = root;
    this.dir = join(root, '.cms');
    mkdirSync(this.dir, { recursive: true });
    if (!lstatSync(this.dir).isDirectory()) throw new Error('.cms はサイト内の通常のフォルダである必要があります。');
    this.work = join(this.dir, 'work');
    this.db = new DatabaseSync(join(this.dir, 'history.sqlite'));
  }

  async transaction(action) {
    try {
      this.db.exec(`PRAGMA busy_timeout=1500; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS revisions (id INTEGER PRIMARY KEY, parent INTEGER, created TEXT NOT NULL, label TEXT NOT NULL, files TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);`);
      this.recover();
      const result = await action(this);
      this.db.exec('COMMIT');
      // Cleanup needs its own lock. A second process may have started since COMMIT.
      if (existsSync(this.work)) {
        try {
          this.db.exec('BEGIN IMMEDIATE');
          this.recover();
          this.db.exec('COMMIT');
        } catch {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
          // The following operation will finish removing the committed scratch area.
        }
      }
      return result;
    } catch (error) {
      if (this.db.isTransaction) {
        try { this.recover(true); } finally { this.db.exec('ROLLBACK'); }
      }
      if (error.errcode === 5) throw new Error('別のCMS操作が進行中です。完了後にもう一度実行してください。');
      throw error;
    } finally {
      this.db.close();
    }
  }

  get(key) { return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value; }
  set(key, value) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, String(value)); }
  head() { return Number(this.get('head')) || null; }

  revision(id = this.head()) {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM revisions WHERE id=?').get(id);
    if (!row) throw new Error(`履歴 ${id} が見つかりません。`);
    return { ...row, files: JSON.parse(row.files) };
  }

  list() { return this.db.prepare('SELECT id,parent,created,label FROM revisions ORDER BY id DESC').all(); }

  capture(label) {
    const store = this.db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
    const files = sources(this.root, (_file, hash, bytes) => store.run(hash, bytes));
    const parent = this.revision();
    if (parent && !changedFiles(parent.files, files).length) return parent.id;
    const saved = this.db.prepare('INSERT INTO revisions(parent,created,label,files) VALUES (?,?,?,?)')
      .run(parent?.id ?? null, new Date().toISOString(), label, JSON.stringify(files));
    const id = Number(saved.lastInsertRowid);
    this.set('head', id);
    return id;
  }

  extract(root, revision) {
    const getBytes = this.db.prepare('SELECT bytes FROM blobs WHERE hash=?');
    applySources(root, revision.files, (_file, hash) => getBytes.get(hash).bytes);
  }

  fileFromRevision(revision, name) {
    const hash = revision?.files[name];
    if (!hash) return null;
    return this.db.prepare('SELECT bytes FROM blobs WHERE hash=?').get(hash)?.bytes;
  }

  apply(revision) {
    this.extract(this.root, revision);
    this.set('head', revision.id);
  }

  cleanWork() {
    // work is a fixed, private scratch directory under this site's .cms.
    rmSync(this.work, { recursive: true, force: true });
  }

  startWork(backupSources = false) {
    const output = join(this.root, 'public');
    if (existsSync(output) && !lstatSync(output).isDirectory()) throw new Error('public は通常のフォルダである必要があります。');
    mkdirSync(this.work, { recursive: true });
    if (backupSources) sources(this.root, (file, _hash, bytes) => writeAtomic(childPath(join(this.work, 'sources'), file), bytes));
    const plan = { id: randomUUID(), backupSources, hadOutput: existsSync(output) };
    writeAtomic(join(this.work, 'plan.json'), JSON.stringify(plan));
    this.set('operation', plan.id);
    mkdirSync(join(this.work, 'new-public'));
    return join(this.work, 'new-public');
  }

  installOutput() {
    const output = join(this.root, 'public');
    if (existsSync(output)) renameSync(output, join(this.work, 'old-public'));
    renameSync(join(this.work, 'new-public'), output);
  }

  recover(failed = false) {
    const planFile = join(this.work, 'plan.json');
    if (!existsSync(planFile)) { this.cleanWork(); return; }
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    if (failed || this.get('operation') !== plan.id) {
      const output = join(this.root, 'public');
      const previous = join(this.work, 'old-public');
      if (existsSync(previous)) {
        rmSync(output, { recursive: true, force: true });
        renameSync(previous, output);
      } else if (!plan.hadOutput && !existsSync(join(this.work, 'new-public'))) {
        rmSync(output, { recursive: true, force: true });
      }
      if (plan.backupSources) {
        const backup = join(this.work, 'sources');
        applySources(this.root, sources(backup), file => readFileSync(childPath(backup, file)));
      }
    }
    // A crash during cleanup must never make a partially deleted backup eligible for replay.
    unlinkSync(planFile);
    this.cleanWork();
  }
}
