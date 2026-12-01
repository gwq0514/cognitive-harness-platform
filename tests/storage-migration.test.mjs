import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SqliteImportRepository } from '../packages/storage-sqlite/dist/index.js'

test('legacy candidate uniqueness migration preserves confirmed memories and evidence', () => {
  const location = join(mkdtempSync(join(tmpdir(), 'cognitive-migration-')), 'memory.sqlite')
  const database = new DatabaseSync(location)
  database.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE import_batches (import_batch_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,namespace TEXT NOT NULL,source_agent TEXT NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL);
    CREATE TABLE conversation_events (event_key TEXT PRIMARY KEY,event_id TEXT NOT NULL,import_batch_id TEXT,user_id TEXT NOT NULL,namespace TEXT NOT NULL,source_agent TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,role TEXT NOT NULL,occurred_at TEXT NOT NULL,content TEXT NOT NULL,provenance_json TEXT NOT NULL,FOREIGN KEY(import_batch_id) REFERENCES import_batches(import_batch_id));
    CREATE TABLE memory_candidates (candidate_id TEXT PRIMARY KEY,event_key TEXT UNIQUE NOT NULL,user_id TEXT NOT NULL,namespace TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL,reason TEXT NOT NULL,FOREIGN KEY(event_key) REFERENCES conversation_events(event_key));
    CREATE TABLE memories (memory_id TEXT PRIMARY KEY,candidate_id TEXT UNIQUE NOT NULL,user_id TEXT NOT NULL,namespace TEXT NOT NULL,type TEXT NOT NULL,content_json TEXT NOT NULL,domain_json TEXT NOT NULL,depth TEXT NOT NULL,scope_json TEXT NOT NULL,confidence REAL NOT NULL,rule_status TEXT,associations_json TEXT NOT NULL,is_dynamic INTEGER NOT NULL,pending_follow_up INTEGER NOT NULL,version INTEGER NOT NULL,predecessor_memory_id TEXT,created_at TEXT NOT NULL,last_verified_at TEXT NOT NULL,FOREIGN KEY(candidate_id) REFERENCES memory_candidates(candidate_id));
    CREATE TABLE memory_evidence (memory_id TEXT NOT NULL,event_key TEXT NOT NULL,PRIMARY KEY(memory_id,event_key),FOREIGN KEY(memory_id) REFERENCES memories(memory_id),FOREIGN KEY(event_key) REFERENCES conversation_events(event_key));
    CREATE TABLE memory_versions (memory_id TEXT NOT NULL,version INTEGER NOT NULL,snapshot_json TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(memory_id,version));
    INSERT INTO import_batches VALUES ('batch-1','user','personal','chatgpt','2026-01-01T00:00:00Z','review_ready');
    INSERT INTO conversation_events VALUES ('event-key','event-1','batch-1','user','personal','chatgpt','conversation','message','user','2026-01-01T00:00:00Z','hello','{}');
    INSERT INTO memory_candidates VALUES ('candidate-1','event-key','user','personal','hello','2026-01-01T00:00:00Z','accepted','reviewed');
    INSERT INTO memories VALUES ('memory-1','candidate-1','user','personal','fact','"User writes."','{"primary":"growth","secondary":[]}','D1','[]',0.8,NULL,'[]',0,0,1,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    INSERT INTO memory_evidence VALUES ('memory-1','event-key');
  `)
  database.close()

  const repository = new SqliteImportRepository(location)
  assert.equal(repository.listMemories('user', 'personal').length, 1)
  repository.close()
  const backups = readdirSync(join(dirname(location), 'backups')).filter((name) => name.endsWith('.backup.sqlite'))
  assert.equal(backups.length, 1)
  const backup = new DatabaseSync(join(dirname(location), 'backups', backups[0]), { readOnly: true })
  assert.equal(backup.prepare(`SELECT COUNT(*) count FROM memories`).get().count, 1)
  backup.close()
  const migrated = new DatabaseSync(location, { readOnly: true })
  assert.equal(migrated.prepare(`SELECT COUNT(*) count FROM memory_evidence`).get().count, 1)
  assert.equal(migrated.prepare(`PRAGMA foreign_key_check`).all().length, 0)
  const schema = migrated.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_candidates'`).get().sql
  assert.equal(String(schema).includes('event_key TEXT UNIQUE'), false)
  migrated.close()
})
