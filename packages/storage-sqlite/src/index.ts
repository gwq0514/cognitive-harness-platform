import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { AssociationType, CognitiveInference, ConversationEvent, ImportBatch, InitializationRun, MemoryAssociation, MemoryAssociationCandidate, MemoryCandidate, MemoryDraft, MemoryPatch, MemoryRecord, MemoryVersion } from '../../core/dist/index.js'
import { absolutizeLegacyRelativeTime, canCreateMemoryCandidate, importDeduplicationKey } from '../../core/dist/index.js'

export interface StoredImportResult {
  insertedEvents: number
  skippedDuplicates: number
  candidates: MemoryCandidate[]
}

export interface PendingInitializationBatch {
  importBatchId: string
  sourceAgent: ConversationEvent['sourceAgent']
  createdAt: string
  eventCount: number
}

export interface StoredSemanticEmbedding {
  memoryId: string
  chunkKey: string
  modelId: string
  contentHash: string
  vector: number[]
  updatedAt: string
}

function identifier(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Local SQLite repository. It intentionally stores a raw event before any
 * memory candidate so every inference can be traced back and reverted.
 */
export class SqliteImportRepository {
  private readonly db: DatabaseSync

  constructor(location: string) {
    this.db = new DatabaseSync(location)
    this.db.exec('PRAGMA busy_timeout = 5000;')
    const schemaVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (schemaVersion < 1) {
      this.backupExistingMemoriesBeforeMigration(location)
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA wal_autocheckpoint = 1000;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS import_batches (
        import_batch_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_events (
        event_key TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        import_batch_id TEXT,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        content TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        FOREIGN KEY(import_batch_id) REFERENCES import_batches(import_batch_id)
      );
      CREATE TABLE IF NOT EXISTS import_batch_events (
        import_batch_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        PRIMARY KEY(import_batch_id, event_key),
        FOREIGN KEY(import_batch_id) REFERENCES import_batches(import_batch_id),
        FOREIGN KEY(event_key) REFERENCES conversation_events(event_key)
      );
      CREATE TABLE IF NOT EXISTS memory_candidates (
        candidate_id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        derivation_kind TEXT NOT NULL DEFAULT 'raw_message',
        evidence_event_ids_json TEXT,
        suggested_draft_json TEXT,
        source_import_batch_id TEXT,
        FOREIGN KEY(event_key) REFERENCES conversation_events(event_key)
      );
      CREATE TABLE IF NOT EXISTS memories (
        memory_id TEXT PRIMARY KEY,
        candidate_id TEXT UNIQUE NOT NULL,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        type TEXT NOT NULL,
        content_json TEXT NOT NULL,
        domain_json TEXT NOT NULL,
        depth TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        temporal_json TEXT,
        confidence REAL NOT NULL,
        rule_status TEXT,
        associations_json TEXT NOT NULL,
        is_dynamic INTEGER NOT NULL,
        pending_follow_up INTEGER NOT NULL,
        version INTEGER NOT NULL,
        predecessor_memory_id TEXT,
        created_at TEXT NOT NULL,
        last_verified_at TEXT NOT NULL,
        FOREIGN KEY(candidate_id) REFERENCES memory_candidates(candidate_id)
      );
      CREATE TABLE IF NOT EXISTS memory_evidence (
        memory_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        PRIMARY KEY(memory_id, event_key),
        FOREIGN KEY(memory_id) REFERENCES memories(memory_id),
        FOREIGN KEY(event_key) REFERENCES conversation_events(event_key)
      );
      CREATE TABLE IF NOT EXISTS memory_versions (
        memory_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(memory_id, version)
      );
      CREATE TABLE IF NOT EXISTS memory_association_candidates (
        candidate_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        source_memory_id TEXT NOT NULL,
        target_memory_id TEXT NOT NULL,
        type TEXT NOT NULL,
        strength REAL NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        UNIQUE(user_id, namespace, source_memory_id, target_memory_id, type),
        FOREIGN KEY(source_memory_id) REFERENCES memories(memory_id),
        FOREIGN KEY(target_memory_id) REFERENCES memories(memory_id)
      );
      CREATE TABLE IF NOT EXISTS initialization_runs (
        run_id TEXT PRIMARY KEY,
        import_batch_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        status TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        conversation_count INTEGER NOT NULL,
        completed_chunks INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        produced_candidates INTEGER NOT NULL,
        message TEXT NOT NULL,
        error TEXT,
        model_provider TEXT NOT NULL,
        model_base_url TEXT NOT NULL,
        model_name TEXT NOT NULL,
        worker_pid INTEGER,
        created_at TEXT NOT NULL,
        started_at TEXT,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY(import_batch_id) REFERENCES import_batches(import_batch_id)
      );
      CREATE TABLE IF NOT EXISTS memory_embeddings (
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(user_id, namespace, memory_id, model_id),
        FOREIGN KEY(memory_id) REFERENCES memories(memory_id)
      );
      CREATE TABLE IF NOT EXISTS memory_embedding_chunks (
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        chunk_key TEXT NOT NULL,
        model_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(user_id, namespace, memory_id, chunk_key, model_id),
        FOREIGN KEY(memory_id) REFERENCES memories(memory_id)
      );
      CREATE INDEX IF NOT EXISTS idx_events_owner ON conversation_events(user_id, namespace, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_candidates_owner ON memory_candidates(user_id, namespace, status);
      CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(user_id, namespace, created_at);
      CREATE INDEX IF NOT EXISTS idx_association_candidates_owner ON memory_association_candidates(user_id, namespace, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_initialization_runs_owner ON initialization_runs(user_id, namespace, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_embeddings_owner ON memory_embeddings(user_id, namespace, model_id);
      CREATE INDEX IF NOT EXISTS idx_memory_embedding_chunks_owner ON memory_embedding_chunks(user_id, namespace, model_id);
    `)
    if (schemaVersion < 1) {
      this.addColumnIfMissing('memory_candidates', 'derivation_kind', "TEXT NOT NULL DEFAULT 'raw_message'")
      this.addColumnIfMissing('memory_candidates', 'evidence_event_ids_json', 'TEXT')
      this.addColumnIfMissing('memory_candidates', 'suggested_draft_json', 'TEXT')
      this.addColumnIfMissing('memory_candidates', 'source_import_batch_id', 'TEXT')
      this.addColumnIfMissing('memories', 'temporal_json', 'TEXT')
      this.backfillMissingMemoryTemporal()
      this.removeCandidateEventUniqueness()
      this.db.exec(`
        INSERT OR IGNORE INTO import_batch_events (import_batch_id, event_key)
        SELECT import_batch_id, event_key FROM conversation_events WHERE import_batch_id IS NOT NULL;
        UPDATE memory_candidates SET source_import_batch_id = (
          SELECT conversation_events.import_batch_id FROM conversation_events
          WHERE conversation_events.event_key = memory_candidates.event_key
        ) WHERE source_import_batch_id IS NULL;
        CREATE INDEX IF NOT EXISTS idx_batch_events_batch ON import_batch_events(import_batch_id);
        CREATE INDEX IF NOT EXISTS idx_candidates_owner ON memory_candidates(user_id, namespace, status);
      `)
      this.absolutizeLegacyMemoryContent()
      this.db.exec('PRAGMA user_version = 1;')
    }
  }

  private backupExistingMemoriesBeforeMigration(location: string): void {
    if (location === ':memory:') return
    const hasMemoriesTable = Boolean(this.db.prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).get())
    if (!hasMemoriesTable) return
    const count = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM memories`).get()?.count ?? 0)
    if (!count) return
    const backupDirectory = join(dirname(location), 'backups')
    mkdirSync(backupDirectory, { recursive: true })
    const prefix = `${basename(location)}.`
    const suffix = '.backup.sqlite'
    const backupName = `${prefix}${new Date().toISOString().replace(/[:.]/gu, '-')}.${process.pid}${suffix}`
    const backupPath = join(backupDirectory, backupName)
    this.db.exec(`VACUUM INTO '${backupPath.replace(/'/gu, "''")}'`)
    const backups = readdirSync(backupDirectory).filter((name) => name.startsWith(prefix) && name.endsWith(suffix)).sort().reverse()
    for (const stale of backups.slice(10)) unlinkSync(join(backupDirectory, stale))
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
    if (!columns.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }

  /** Existing records gain a safe observation anchor without inventing event dates. */
  private backfillMissingMemoryTemporal(): void {
    const rows = this.db.prepare(`
      SELECT memories.memory_id, memories.type, memories.is_dynamic, memories.last_verified_at,
             MAX(conversation_events.occurred_at) AS observed_at
      FROM memories
      LEFT JOIN memory_evidence ON memory_evidence.memory_id = memories.memory_id
      LEFT JOIN conversation_events ON conversation_events.event_key = memory_evidence.event_key
      WHERE memories.temporal_json IS NULL
      GROUP BY memories.memory_id
    `).all()
    const update = this.db.prepare(`UPDATE memories SET temporal_json = ? WHERE memory_id = ? AND temporal_json IS NULL`)
    for (const row of rows) {
      const isEpisode = String(row.type) === 'episodic'
      const isDynamic = Boolean(row.is_dynamic)
      const observedAt = String(row.observed_at ?? row.last_verified_at)
      update.run(JSON.stringify({
        kind: isEpisode ? 'event' : isDynamic ? 'state' : 'timeless',
        status: isEpisode ? 'uncertain' : isDynamic ? 'current' : 'current',
        observedAt,
        anchorAt: observedAt,
        precision: 'unknown',
      }), String(row.memory_id))
    }
  }

  /** One-time, versioned migration for legacy content containing relative time. */
  private absolutizeLegacyMemoryContent(): void {
    const rows = this.db.prepare(`SELECT memory_id, user_id, namespace, content_json, created_at FROM memories`).all()
    for (const row of rows) {
      const content = JSON.parse(String(row.content_json))
      const normalized = absolutizeLegacyRelativeTime(content, String(row.created_at))
      if (!normalized) continue
      const memory = this.listMemories(String(row.user_id), String(row.namespace))
        .find((item) => item.memoryId === String(row.memory_id))
      if (!memory) continue
      this.updateMemory(memory.memoryId, memory.userId, memory.namespace, {
        content: normalized.content,
        temporal: {
          ...(memory.temporal ?? {
            kind: memory.type === 'episodic' ? 'event' : memory.isDynamic ? 'state' : 'timeless',
            status: memory.type === 'episodic' ? 'uncertain' : 'current',
            observedAt: memory.createdAt,
            precision: 'unknown',
          }),
          ...(normalized.impliesState && memory.temporal?.kind !== 'event' ? { kind: 'state' as const, status: 'current' as const } : {}),
          anchorAt: normalized.anchorAt,
          originalExpression: normalized.originalExpression,
          precision: 'approximate',
        },
      }, '按记忆写入时间将旧记忆中的相对时间绝对化')
    }
  }

  private removeCandidateEventUniqueness(): void {
    const hasUniqueEventIndex = this.db.prepare(`PRAGMA index_list(memory_candidates)`).all().some((index) => {
      if (!Boolean(index.unique)) return false
      const columns = this.db.prepare(`PRAGMA index_info(${String(index.name)})`).all().map((row) => String(row.name))
      return columns.length === 1 && columns[0] === 'event_key'
    })
    if (!hasUniqueEventIndex) return
    this.db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN IMMEDIATE;
      CREATE TEMP TABLE migration_memories_backup AS SELECT * FROM memories;
      CREATE TEMP TABLE migration_evidence_backup AS SELECT * FROM memory_evidence;
      CREATE TEMP TABLE migration_versions_backup AS SELECT * FROM memory_versions;
      CREATE TABLE memory_candidates_v2 (
        candidate_id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        derivation_kind TEXT NOT NULL DEFAULT 'raw_message',
        evidence_event_ids_json TEXT,
        suggested_draft_json TEXT,
        source_import_batch_id TEXT,
        FOREIGN KEY(event_key) REFERENCES conversation_events(event_key)
      );
      INSERT INTO memory_candidates_v2
      SELECT candidate_id, event_key, user_id, namespace, content, created_at, status, reason,
             derivation_kind, evidence_event_ids_json, suggested_draft_json, source_import_batch_id
      FROM memory_candidates;
      DROP TABLE memory_candidates;
      ALTER TABLE memory_candidates_v2 RENAME TO memory_candidates;
      INSERT OR IGNORE INTO memories SELECT * FROM migration_memories_backup;
      INSERT OR IGNORE INTO memory_evidence SELECT * FROM migration_evidence_backup;
      INSERT OR IGNORE INTO memory_versions SELECT * FROM migration_versions_backup;
      DROP TABLE migration_memories_backup;
      DROP TABLE migration_evidence_backup;
      DROP TABLE migration_versions_backup;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `)
  }

  createBatch(input: Omit<ImportBatch, 'importBatchId' | 'createdAt' | 'status'>): ImportBatch {
    const batch: ImportBatch = {
      importBatchId: identifier('batch'),
      userId: input.userId,
      namespace: input.namespace,
      sourceAgent: input.sourceAgent,
      createdAt: new Date().toISOString(),
      status: 'open',
    }
    this.db.prepare(`INSERT INTO import_batches VALUES (?, ?, ?, ?, ?, ?)`).run(
      batch.importBatchId, batch.userId, batch.namespace, batch.sourceAgent, batch.createdAt, batch.status,
    )
    return batch
  }

  ingest(batch: ImportBatch, events: ConversationEvent[]): StoredImportResult {
    let insertedEvents = 0
    let skippedDuplicates = 0
    const candidates: MemoryCandidate[] = []
    const insertEvent = this.db.prepare(`
      INSERT OR IGNORE INTO conversation_events
      (event_key, event_id, import_batch_id, user_id, namespace, source_agent, conversation_id, message_id, role, occurred_at, content, provenance_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertCandidate = this.db.prepare(`
      INSERT INTO memory_candidates
      (candidate_id, event_key, user_id, namespace, content, created_at, status, reason, source_import_batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const linkBatchEvent = this.db.prepare(`INSERT OR IGNORE INTO import_batch_events (import_batch_id, event_key) VALUES (?, ?)`)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const event of events) {
        if (event.userId !== batch.userId || event.namespace !== batch.namespace || event.sourceAgent !== batch.sourceAgent) {
          throw new Error('An import batch may only contain events for its own user, namespace, and source agent.')
        }
        const eventKey = importDeduplicationKey(event)
        const result = insertEvent.run(
          eventKey, event.eventId, batch.importBatchId, event.userId, event.namespace, event.sourceAgent,
          event.conversationId, event.messageId, event.role, event.timestamp, event.content, JSON.stringify(event.provenance),
        )
        linkBatchEvent.run(batch.importBatchId, eventKey)
        if (result.changes === 0) {
          skippedDuplicates += 1
          continue
        }
        insertedEvents += 1
        if (!canCreateMemoryCandidate(event)) continue

        const candidate: MemoryCandidate = {
          candidateId: identifier('candidate'),
          userId: event.userId,
          namespace: event.namespace,
          eventId: event.eventId,
          content: event.content,
          createdAt: new Date().toISOString(),
          status: 'pending_review',
          reason: 'Imported user message; requires memory extraction and review before becoming a long-term memory.',
          derivationKind: 'raw_message',
          evidenceEventIds: [event.eventId],
        }
        insertCandidate.run(
          candidate.candidateId, eventKey, candidate.userId, candidate.namespace, candidate.content,
          candidate.createdAt, candidate.status, candidate.reason,
          batch.importBatchId,
        )
        candidates.push(candidate)
      }
      this.db.prepare(`UPDATE import_batches SET status = 'review_ready' WHERE import_batch_id = ?`).run(batch.importBatchId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return { insertedEvents, skippedDuplicates, candidates }
  }

  listCandidates(userId: string, namespace: string, status: MemoryCandidate['status'] = 'pending_review'): MemoryCandidate[] {
    return this.db.prepare(`
      SELECT memory_candidates.candidate_id, conversation_events.event_id,
             memory_candidates.user_id, memory_candidates.namespace,
             memory_candidates.content, memory_candidates.created_at,
             memory_candidates.status, memory_candidates.reason, memory_candidates.derivation_kind,
             memory_candidates.evidence_event_ids_json, memory_candidates.suggested_draft_json
      FROM memory_candidates JOIN conversation_events USING(event_key)
      WHERE memory_candidates.user_id = ? AND memory_candidates.namespace = ? AND memory_candidates.status = ?
      ORDER BY memory_candidates.created_at ASC
    `).all(userId, namespace, status).map((row) => ({
      candidateId: String(row.candidate_id), eventId: String(row.event_id), userId: String(row.user_id),
      namespace: String(row.namespace), content: String(row.content), createdAt: String(row.created_at),
      status: row.status as MemoryCandidate['status'], reason: String(row.reason),
      derivationKind: (row.derivation_kind ?? 'raw_message') as MemoryCandidate['derivationKind'],
      evidenceEventIds: row.evidence_event_ids_json ? JSON.parse(String(row.evidence_event_ids_json)) : [String(row.event_id)],
      suggestedDraft: row.suggested_draft_json ? JSON.parse(String(row.suggested_draft_json)) : undefined,
    }))
  }

  listBatchEvents(importBatchId: string, userId: string, namespace: string): ConversationEvent[] {
    return this.db.prepare(`
      SELECT conversation_events.* FROM conversation_events
      JOIN import_batch_events USING(event_key)
      WHERE import_batch_events.import_batch_id = ? AND user_id = ? AND namespace = ?
      ORDER BY occurred_at ASC, conversation_events.rowid ASC
    `).all(importBatchId, userId, namespace).map((row) => ({
      eventId: String(row.event_id), userId: String(row.user_id), namespace: String(row.namespace),
      sourceAgent: row.source_agent as ConversationEvent['sourceAgent'], conversationId: String(row.conversation_id),
      messageId: String(row.message_id), role: row.role as ConversationEvent['role'], timestamp: String(row.occurred_at),
      content: String(row.content), importBatchId: String(row.import_batch_id), provenance: JSON.parse(String(row.provenance_json)),
    }))
  }

  recoverEmptyDuplicateBatch(importBatchId: string, userId: string, namespace: string): number {
    const target = this.db.prepare(`
      SELECT source_agent, created_at FROM import_batches
      WHERE import_batch_id = ? AND user_id = ? AND namespace = ?
    `).get(importBatchId, userId, namespace)
    if (!target) return 0
    const existing = this.db.prepare(`SELECT COUNT(*) count FROM import_batch_events WHERE import_batch_id = ?`).get(importBatchId)
    if (Number(existing?.count ?? 0) > 0) return 0
    const previous = this.db.prepare(`
      SELECT b.import_batch_id FROM import_batches b
      WHERE b.user_id = ? AND b.namespace = ? AND b.source_agent = ? AND b.created_at < ?
        AND EXISTS (SELECT 1 FROM import_batch_events l WHERE l.import_batch_id = b.import_batch_id)
      ORDER BY b.created_at DESC LIMIT 1
    `).get(userId, namespace, target.source_agent, target.created_at)
    if (!previous) return 0
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO import_batch_events (import_batch_id, event_key)
      SELECT ?, event_key FROM import_batch_events WHERE import_batch_id = ?
    `).run(importBatchId, previous.import_batch_id)
    return Number(result.changes)
  }

  getLatestPendingInitializationBatch(userId: string, namespace: string): PendingInitializationBatch | null {
    const batch = this.db.prepare(`
      SELECT b.import_batch_id, b.source_agent, b.created_at
      FROM import_batches b
      WHERE b.user_id = ? AND b.namespace = ? AND b.status != 'reverted'
        AND NOT EXISTS (
          SELECT 1 FROM memory_candidates c
          WHERE c.source_import_batch_id = b.import_batch_id AND c.derivation_kind = 'model_summary'
        )
      ORDER BY b.created_at DESC LIMIT 1
    `).get(userId, namespace)
    if (!batch) return null
    this.recoverEmptyDuplicateBatch(String(batch.import_batch_id), userId, namespace)
    const count = this.db.prepare(`SELECT COUNT(*) count FROM import_batch_events WHERE import_batch_id = ?`).get(batch.import_batch_id)
    const eventCount = Number(count?.count ?? 0)
    if (!eventCount) return null
    return {
      importBatchId: String(batch.import_batch_id), sourceAgent: batch.source_agent as ConversationEvent['sourceAgent'],
      createdAt: String(batch.created_at), eventCount,
    }
  }

  createInitializationRun(input: {
    importBatchId: string
    userId: string
    namespace: string
    modelProvider: string
    modelBaseUrl: string
    modelName: string
  }): InitializationRun {
    const events = this.listBatchEvents(input.importBatchId, input.userId, input.namespace)
    if (!events.length) throw new Error('Cannot create an initialization run without linked conversation events.')
    const batch = this.db.prepare(`
      SELECT source_agent FROM import_batches WHERE import_batch_id = ? AND user_id = ? AND namespace = ?
    `).get(input.importBatchId, input.userId, input.namespace)
    if (!batch) throw new Error('Initialization batch does not belong to this owner.')
    const now = new Date().toISOString()
    const run: InitializationRun = {
      runId: identifier('init'), importBatchId: input.importBatchId, userId: input.userId, namespace: input.namespace,
      sourceAgent: batch.source_agent as ConversationEvent['sourceAgent'], status: 'queued', eventCount: events.length,
      conversationCount: new Set(events.map((event) => event.conversationId)).size, completedChunks: 0, totalChunks: 0,
      producedCandidates: 0, message: 'Initialization run queued.', modelProvider: input.modelProvider,
      modelBaseUrl: input.modelBaseUrl, modelName: input.modelName, createdAt: now, updatedAt: now,
    }
    this.db.prepare(`
      INSERT INTO initialization_runs
      (run_id, import_batch_id, user_id, namespace, source_agent, status, event_count, conversation_count,
       completed_chunks, total_chunks, produced_candidates, message, error, model_provider, model_base_url,
       model_name, worker_pid, created_at, started_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.runId, run.importBatchId, run.userId, run.namespace, run.sourceAgent, run.status, run.eventCount,
      run.conversationCount, run.completedChunks, run.totalChunks, run.producedCandidates, run.message, null,
      run.modelProvider, run.modelBaseUrl, run.modelName, null, run.createdAt, null, run.updatedAt, null,
    )
    return run
  }

  getInitializationRun(runId: string, userId: string, namespace: string): InitializationRun | null {
    const row = this.db.prepare(`
      SELECT * FROM initialization_runs WHERE run_id = ? AND user_id = ? AND namespace = ?
    `).get(runId, userId, namespace)
    return row ? this.mapInitializationRun(row) : null
  }

  listInitializationRuns(userId: string, namespace: string, limit = 50): InitializationRun[] {
    return this.db.prepare(`
      SELECT * FROM initialization_runs WHERE user_id = ? AND namespace = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(userId, namespace, Math.max(1, Math.min(200, Math.trunc(limit)))).map((row) => this.mapInitializationRun(row))
  }

  updateInitializationRun(
    runId: string,
    userId: string,
    namespace: string,
    patch: Partial<Pick<InitializationRun, 'status' | 'completedChunks' | 'totalChunks' | 'producedCandidates' | 'message' | 'error' | 'workerPid' | 'startedAt' | 'completedAt'>>,
  ): InitializationRun | null {
    const current = this.getInitializationRun(runId, userId, namespace)
    if (!current) return null
    const updated = { ...current, ...patch, updatedAt: new Date().toISOString() }
    this.db.prepare(`
      UPDATE initialization_runs SET status = ?, completed_chunks = ?, total_chunks = ?, produced_candidates = ?,
        message = ?, error = ?, worker_pid = ?, started_at = ?, updated_at = ?, completed_at = ?
      WHERE run_id = ? AND user_id = ? AND namespace = ?
    `).run(
      updated.status, updated.completedChunks, updated.totalChunks, updated.producedCandidates, updated.message,
      updated.error ?? null, updated.workerPid ?? null, updated.startedAt ?? null, updated.updatedAt,
      updated.completedAt ?? null, runId, userId, namespace,
    )
    return updated
  }

  private mapInitializationRun(row: Record<string, unknown>): InitializationRun {
    return {
      runId: String(row.run_id), importBatchId: String(row.import_batch_id), userId: String(row.user_id),
      namespace: String(row.namespace), sourceAgent: row.source_agent as ConversationEvent['sourceAgent'],
      status: row.status as InitializationRun['status'], eventCount: Number(row.event_count),
      conversationCount: Number(row.conversation_count), completedChunks: Number(row.completed_chunks),
      totalChunks: Number(row.total_chunks), producedCandidates: Number(row.produced_candidates),
      message: String(row.message), error: row.error ? String(row.error) : undefined,
      modelProvider: String(row.model_provider), modelBaseUrl: String(row.model_base_url), modelName: String(row.model_name),
      workerPid: row.worker_pid === null || row.worker_pid === undefined ? undefined : Number(row.worker_pid),
      createdAt: String(row.created_at), startedAt: row.started_at ? String(row.started_at) : undefined,
      updatedAt: String(row.updated_at), completedAt: row.completed_at ? String(row.completed_at) : undefined,
    }
  }

  replaceBatchCandidatesWithModelSummaries(
    importBatchId: string,
    userId: string,
    namespace: string,
    inferences: CognitiveInference[],
    append = false,
  ): MemoryCandidate[] {
    const events = this.db.prepare(`
      SELECT conversation_events.event_key, conversation_events.event_id FROM conversation_events
      JOIN import_batch_events USING(event_key)
      WHERE import_batch_events.import_batch_id = ? AND user_id = ? AND namespace = ?
    `).all(importBatchId, userId, namespace)
    const eventIds = new Set(events.map((row) => String(row.event_id)))
    const eventKeyById = new Map(events.map((row) => [String(row.event_id), String(row.event_key)]))
    const updated: MemoryCandidate[] = []
    const now = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!append) this.db.prepare(`
        UPDATE memory_candidates SET status = 'rejected', reason = 'Superseded by a newer model-based cognitive initialization.'
        WHERE source_import_batch_id = ? AND user_id = ? AND namespace = ?
          AND derivation_kind = 'model_summary' AND status = 'pending_review'
      `).run(importBatchId, userId, namespace)
      const insertCandidate = this.db.prepare(`
        INSERT INTO memory_candidates
        (candidate_id, event_key, user_id, namespace, content, created_at, status, reason, derivation_kind,
         evidence_event_ids_json, suggested_draft_json, source_import_batch_id)
        VALUES (?, ?, ?, ?, ?, ?, 'pending_review', ?, 'model_summary', ?, ?, ?)
      `)
      for (let index = 0; index < inferences.length; index += 1) {
        const inference = inferences[index]
        if (append && this.db.prepare(`SELECT 1 FROM memory_candidates WHERE user_id = ? AND namespace = ? AND content = ? AND derivation_kind = 'model_summary'`).get(userId, namespace, inference.content)) continue
        const evidence = [...new Set(inference.evidenceEventIds)].filter((eventId) => eventIds.has(eventId))
        if (!evidence.length) throw new Error('Every cognitive inference must cite at least one event from its import batch.')
        const eventKey = eventKeyById.get(evidence[0])
        if (!eventKey) throw new Error('Cognitive inference evidence is missing from the import batch.')
        const candidateId = identifier('candidate')
        const suggestedDraft: MemoryDraft = {
          type: inference.type, content: inference.content, domain: inference.domain, depth: inference.depth,
          scope: inference.scope, confidence: inference.confidence, isDynamic: inference.isDynamic,
          pendingFollowUp: inference.pendingFollowUp, temporal: inference.temporal,
        }
        insertCandidate.run(candidateId, eventKey, userId, namespace, inference.content, now, inference.reason,
          JSON.stringify(evidence), JSON.stringify(suggestedDraft), importBatchId)
        updated.push({
          candidateId, eventId: evidence[0], userId, namespace, content: inference.content,
          createdAt: now, status: 'pending_review', reason: inference.reason, derivationKind: 'model_summary',
          evidenceEventIds: evidence, suggestedDraft,
        })
      }
      this.db.prepare(`UPDATE import_batches SET status = 'review_ready' WHERE import_batch_id = ?`).run(importBatchId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return updated
  }

  rejectCandidate(candidateId: string, userId: string, namespace: string, reason: string): boolean {
    const result = this.db.prepare(`
      UPDATE memory_candidates SET status = 'rejected', reason = ?
      WHERE candidate_id = ? AND user_id = ? AND namespace = ? AND status = 'pending_review'
    `).run(reason, candidateId, userId, namespace)
    return result.changes === 1
  }

  acceptCandidate(candidateId: string, userId: string, namespace: string, draft: MemoryDraft): MemoryRecord | null {
    const candidate = this.db.prepare(`
      SELECT candidate_id, event_key, user_id, namespace, content, evidence_event_ids_json
      FROM memory_candidates
      WHERE candidate_id = ? AND user_id = ? AND namespace = ? AND status = 'pending_review'
    `).get(candidateId, userId, namespace)
    if (!candidate) return null

    const evidenceIds: string[] = candidate.evidence_event_ids_json
      ? JSON.parse(String(candidate.evidence_event_ids_json))
      : []
    const evidenceRows = (evidenceIds.length
      ? evidenceIds.map((eventId) => this.db.prepare(`SELECT event_key, event_id, occurred_at FROM conversation_events WHERE event_id = ? AND user_id = ? AND namespace = ?`).get(eventId, userId, namespace))
      : [this.db.prepare(`SELECT event_key, event_id, occurred_at FROM conversation_events WHERE event_key = ?`).get(candidate.event_key)])
      .filter((row): row is Record<string, unknown> => row !== undefined)
    const event = evidenceRows[0]
    if (!event) throw new Error('Candidate evidence event is missing.')
    const now = new Date().toISOString()
    const observedAt = evidenceRows.map((row) => String(row.occurred_at)).sort().at(-1) ?? now
    const temporal = draft.temporal ?? {
      kind: draft.type === 'episodic' ? 'event' : draft.isDynamic ? 'state' : 'timeless',
      status: draft.type === 'episodic' ? 'uncertain' : draft.isDynamic ? 'current' : 'current',
      observedAt,
      anchorAt: observedAt,
      precision: 'unknown',
    } as const
    const memory: MemoryRecord = {
      memoryId: identifier('memory'),
      userId,
      namespace,
      type: draft.type,
      content: draft.content,
      domain: { primary: draft.domain?.primary ?? 'uncategorized', secondary: draft.domain?.secondary ?? [] },
      depth: draft.depth ?? 'D1',
      scope: draft.scope ?? [],
      evidenceEventIds: evidenceRows.map((row) => String(row.event_id)),
      temporal,
      confidence: draft.confidence ?? 0.5,
      ruleStatus: draft.type === 'protocol' || draft.type === 'pragmatic' ? 'candidate' : null,
      associations: [],
      isDynamic: draft.isDynamic ?? false,
      pendingFollowUp: draft.pendingFollowUp ?? false,
      version: 1,
      createdAt: now,
      lastVerifiedAt: now,
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`
        INSERT INTO memories
        (memory_id, candidate_id, user_id, namespace, type, content_json, domain_json, depth, scope_json, temporal_json, confidence, rule_status, associations_json, is_dynamic, pending_follow_up, version, predecessor_memory_id, created_at, last_verified_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        memory.memoryId, candidateId, userId, namespace, memory.type, JSON.stringify(memory.content),
        JSON.stringify(memory.domain), memory.depth, JSON.stringify(memory.scope), JSON.stringify(memory.temporal), memory.confidence,
        memory.ruleStatus, JSON.stringify(memory.associations), Number(memory.isDynamic), Number(memory.pendingFollowUp),
        memory.version, memory.predecessorMemoryId ?? null, memory.createdAt, memory.lastVerifiedAt,
      )
      const insertEvidence = this.db.prepare(`INSERT OR IGNORE INTO memory_evidence (memory_id, event_key) VALUES (?, ?)`)
      for (const evidenceRow of evidenceRows) insertEvidence.run(memory.memoryId, evidenceRow.event_key)
      this.db.prepare(`UPDATE memory_candidates SET status = 'accepted' WHERE candidate_id = ?`).run(candidateId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return memory
  }

  listMemories(userId: string, namespace: string): MemoryRecord[] {
    const rows = this.db.prepare(`SELECT * FROM memories WHERE user_id = ? AND namespace = ? ORDER BY created_at DESC`).all(userId, namespace)
    if (!rows.length) return []
    const evidenceRows = this.db.prepare(`
      SELECT memory_evidence.memory_id, conversation_events.event_id
      FROM memory_evidence
      JOIN memories ON memories.memory_id = memory_evidence.memory_id
      JOIN conversation_events USING(event_key)
      WHERE memories.user_id = ? AND memories.namespace = ?
    `).all(userId, namespace)
    const evidenceByMemoryId = new Map<string, string[]>()
    for (const item of evidenceRows) {
      const memoryId = String(item.memory_id)
      const list = evidenceByMemoryId.get(memoryId) ?? []
      list.push(String(item.event_id))
      evidenceByMemoryId.set(memoryId, list)
    }
    return rows.map((row) => ({
      memoryId: String(row.memory_id), userId: String(row.user_id), namespace: String(row.namespace),
      type: row.type as MemoryRecord['type'], content: JSON.parse(String(row.content_json)),
      domain: JSON.parse(String(row.domain_json)), depth: row.depth as MemoryRecord['depth'],
      scope: JSON.parse(String(row.scope_json)), evidenceEventIds: evidenceByMemoryId.get(String(row.memory_id)) ?? [],
      confidence: Number(row.confidence),
      temporal: row.temporal_json ? JSON.parse(String(row.temporal_json)) : undefined,
      ruleStatus: row.rule_status as MemoryRecord['ruleStatus'], associations: JSON.parse(String(row.associations_json)),
      isDynamic: Boolean(row.is_dynamic), pendingFollowUp: Boolean(row.pending_follow_up), version: Number(row.version),
      predecessorMemoryId: row.predecessor_memory_id ? String(row.predecessor_memory_id) : undefined,
      createdAt: String(row.created_at), lastVerifiedAt: String(row.last_verified_at),
    }))
  }

  /** Raw user evidence is used only as a local routing fingerprint and is never returned as context. */
  listMemoryRoutingCues(userId: string, namespace: string): Map<string, string[]> {
    const rows = this.db.prepare(`
      SELECT memory_evidence.memory_id, conversation_events.content
      FROM memory_evidence
      JOIN conversation_events USING(event_key)
      JOIN memories ON memories.memory_id = memory_evidence.memory_id
      WHERE memories.user_id = ? AND memories.namespace = ?
        AND conversation_events.user_id = ? AND conversation_events.namespace = ?
        AND conversation_events.role = 'user'
      ORDER BY conversation_events.occurred_at ASC
    `).all(userId, namespace, userId, namespace)
    const result = new Map<string, string[]>()
    for (const row of rows) {
      const memoryId = String(row.memory_id)
      const values = result.get(memoryId) ?? []
      values.push(String(row.content))
      result.set(memoryId, values)
    }
    return result
  }

  listMemoryEmbeddingChunks(userId: string, namespace: string, modelId: string): Map<string, StoredSemanticEmbedding> {
    const rows = this.db.prepare(`
      SELECT memory_id, chunk_key, model_id, content_hash, vector_json, updated_at
      FROM memory_embedding_chunks WHERE user_id = ? AND namespace = ? AND model_id = ?
    `).all(userId, namespace, modelId)
    return new Map(rows.map(row => {
      const value: StoredSemanticEmbedding = {
        memoryId: String(row.memory_id), chunkKey: String(row.chunk_key), modelId: String(row.model_id), contentHash: String(row.content_hash),
        vector: JSON.parse(String(row.vector_json)), updatedAt: String(row.updated_at),
      }
      return [`${value.memoryId}\0${value.chunkKey}`, value]
    }))
  }

  upsertMemoryEmbeddingChunk(userId: string, namespace: string, embedding: Omit<StoredSemanticEmbedding, 'updatedAt'>): void {
    if (!embedding.vector.length || embedding.vector.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error('语义向量必须是有限数字数组。')
    }
    this.db.prepare(`
      INSERT INTO memory_embedding_chunks
        (user_id, namespace, memory_id, chunk_key, model_id, content_hash, dimensions, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, namespace, memory_id, chunk_key, model_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        dimensions = excluded.dimensions,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(userId, namespace, embedding.memoryId, embedding.chunkKey, embedding.modelId, embedding.contentHash,
      embedding.vector.length, JSON.stringify(embedding.vector), new Date().toISOString())
  }

  updateMemory(memoryId: string, userId: string, namespace: string, patch: MemoryPatch, reason = 'manual update'): MemoryRecord | null {
    const ownerMemories = this.listMemories(userId, namespace)
    const current = ownerMemories.find((memory) => memory.memoryId === memoryId)
    if (!current) return null
    if (patch.confidence !== undefined && (patch.confidence < 0 || patch.confidence > 1)) {
      throw new Error('Memory confidence must be between 0 and 1.')
    }
    if (patch.associations) {
      const ownerIds = new Set(ownerMemories.map((memory) => memory.memoryId))
      const allowedTypes = new Set(['cause', 'evidence', 'related', 'contradicts', 'evolves'])
      for (const association of patch.associations) {
        if (association.targetMemoryId === memoryId) throw new Error('A memory cannot associate with itself.')
        if (!ownerIds.has(association.targetMemoryId)) throw new Error('Association target must belong to the same user and namespace.')
        if (!allowedTypes.has(association.type)) throw new Error(`Unsupported association type: ${association.type}`)
        if (association.strength < 0 || association.strength > 1) throw new Error('Association strength must be between 0 and 1.')
      }
    }
    const now = new Date().toISOString()
    const updated: MemoryRecord = {
      ...current,
      ...patch,
      memoryId: current.memoryId,
      userId: current.userId,
      namespace: current.namespace,
      domain: patch.domain
        ? { primary: patch.domain.primary, secondary: patch.domain.secondary ?? [] }
        : current.domain,
      version: current.version + 1,
      predecessorMemoryId: `${current.memoryId}#v${current.version}`,
      lastVerifiedAt: now,
    }

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`INSERT INTO memory_versions VALUES (?, ?, ?, ?, ?)`).run(
        current.memoryId, current.version, JSON.stringify(current), reason, now,
      )
      this.db.prepare(`
        UPDATE memories SET type = ?, content_json = ?, domain_json = ?, depth = ?, scope_json = ?, temporal_json = ?,
          confidence = ?, rule_status = ?, associations_json = ?, is_dynamic = ?, pending_follow_up = ?,
          version = ?, predecessor_memory_id = ?, last_verified_at = ?
        WHERE memory_id = ? AND user_id = ? AND namespace = ?
      `).run(
        updated.type, JSON.stringify(updated.content), JSON.stringify(updated.domain), updated.depth,
        JSON.stringify(updated.scope), updated.temporal ? JSON.stringify(updated.temporal) : null,
        updated.confidence, updated.ruleStatus, JSON.stringify(updated.associations),
        Number(updated.isDynamic), Number(updated.pendingFollowUp), updated.version, updated.predecessorMemoryId ?? null, updated.lastVerifiedAt,
        memoryId, userId, namespace,
      )
      this.db.exec('COMMIT')
      return updated
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  addAssociation(memoryId: string, userId: string, namespace: string, association: MemoryAssociation): MemoryRecord | null {
    const current = this.listMemories(userId, namespace).find((memory) => memory.memoryId === memoryId)
    if (!current) return null
    const existing = current.associations.find(
      (item) => item.targetMemoryId === association.targetMemoryId && item.type === association.type,
    )
    const associations = existing
      ? current.associations.map((item) => item === existing ? { ...item, strength: Math.max(item.strength, association.strength) } : item)
      : [...current.associations, association]
    return this.updateMemory(memoryId, userId, namespace, { associations }, 'association update')
  }

  proposeAssociationCandidate(input: {
    userId: string
    namespace: string
    sourceMemoryId: string
    targetMemoryId: string
    type: AssociationType
    strength: number
    reason: string
  }): MemoryAssociationCandidate | null {
    const ownerIds = new Set(this.listMemories(input.userId, input.namespace).map(memory => memory.memoryId))
    if (input.sourceMemoryId === input.targetMemoryId) throw new Error('A memory cannot associate with itself.')
    if (!ownerIds.has(input.sourceMemoryId) || !ownerIds.has(input.targetMemoryId)) throw new Error('Association candidate memories must belong to the same owner.')
    if (!['cause', 'evidence', 'related', 'contradicts', 'evolves'].includes(input.type)) throw new Error('Unsupported association type.')
    if (!Number.isFinite(input.strength) || input.strength < 0 || input.strength > 1) throw new Error('Association strength must be between 0 and 1.')
    const isSymmetric = input.type === 'related' || input.type === 'contradicts'
    const sourceMemoryId = isSymmetric && input.sourceMemoryId > input.targetMemoryId ? input.targetMemoryId : input.sourceMemoryId
    const targetMemoryId = isSymmetric && input.sourceMemoryId > input.targetMemoryId ? input.sourceMemoryId : input.targetMemoryId
    const candidate: MemoryAssociationCandidate = {
      candidateId: identifier('association'), userId: input.userId, namespace: input.namespace,
      sourceMemoryId, targetMemoryId, type: input.type, strength: input.strength,
      reason: input.reason, status: 'pending_review', createdAt: new Date().toISOString(),
    }
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO memory_association_candidates
      (candidate_id, user_id, namespace, source_memory_id, target_memory_id, type, strength, reason, status, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(candidate.candidateId, candidate.userId, candidate.namespace, candidate.sourceMemoryId,
      candidate.targetMemoryId, candidate.type, candidate.strength, candidate.reason, candidate.status, candidate.createdAt)
    return result.changes === 1 ? candidate : null
  }

  listAssociationCandidates(userId: string, namespace: string, status: MemoryAssociationCandidate['status'] = 'pending_review'): MemoryAssociationCandidate[] {
    return this.db.prepare(`
      SELECT * FROM memory_association_candidates
      WHERE user_id = ? AND namespace = ? AND status = ? ORDER BY created_at ASC
    `).all(userId, namespace, status).map(row => ({
      candidateId: String(row.candidate_id), userId: String(row.user_id), namespace: String(row.namespace),
      sourceMemoryId: String(row.source_memory_id), targetMemoryId: String(row.target_memory_id),
      type: row.type as AssociationType, strength: Number(row.strength), reason: String(row.reason),
      status: row.status as MemoryAssociationCandidate['status'], createdAt: String(row.created_at),
      decidedAt: row.decided_at ? String(row.decided_at) : undefined,
    }))
  }

  acceptAssociationCandidate(candidateId: string, userId: string, namespace: string): MemoryAssociationCandidate | null {
    const candidate = this.listAssociationCandidates(userId, namespace).find(item => item.candidateId === candidateId)
    if (!candidate) return null
    const now = new Date().toISOString()
    const isSymmetric = candidate.type === 'related' || candidate.type === 'contradicts'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const forward = this.addAssociationWithoutTransaction(candidate.sourceMemoryId, userId, namespace, {
        targetMemoryId: candidate.targetMemoryId,
        type: candidate.type,
        strength: candidate.strength,
        direction: isSymmetric ? 'bidirectional' : 'outgoing',
      })
      const reverse = this.addAssociationWithoutTransaction(candidate.targetMemoryId, userId, namespace, {
        targetMemoryId: candidate.sourceMemoryId,
        type: candidate.type,
        strength: candidate.strength,
        direction: isSymmetric ? 'bidirectional' : 'incoming',
      })
      if (!forward || !reverse) throw new Error('Association candidate memory is missing.')
      this.db.prepare(`UPDATE memory_association_candidates SET status = 'accepted', decided_at = ? WHERE candidate_id = ?`).run(now, candidateId)
      this.db.exec('COMMIT')
      return { ...candidate, status: 'accepted', decidedAt: now }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  rejectAssociationCandidate(candidateId: string, userId: string, namespace: string): boolean {
    const result = this.db.prepare(`
      UPDATE memory_association_candidates SET status = 'rejected', decided_at = ?
      WHERE candidate_id = ? AND user_id = ? AND namespace = ? AND status = 'pending_review'
    `).run(new Date().toISOString(), candidateId, userId, namespace)
    return result.changes === 1
  }

  private addAssociationWithoutTransaction(memoryId: string, userId: string, namespace: string, association: MemoryAssociation): MemoryRecord | null {
    const current = this.listMemories(userId, namespace).find(memory => memory.memoryId === memoryId)
    if (!current) return null
    const existing = current.associations.find(item => item.targetMemoryId === association.targetMemoryId && item.type === association.type)
    const associations = existing
      ? current.associations.map(item => item === existing ? { ...item, strength: Math.max(item.strength, association.strength) } : item)
      : [...current.associations, association]
    const now = new Date().toISOString()
    this.db.prepare(`INSERT INTO memory_versions VALUES (?, ?, ?, ?, ?)`).run(
      current.memoryId, current.version, JSON.stringify(current), 'accepted association candidate', now,
    )
    this.db.prepare(`UPDATE memories SET associations_json = ?, version = version + 1, last_verified_at = ? WHERE memory_id = ? AND user_id = ? AND namespace = ?`)
      .run(JSON.stringify(associations), now, memoryId, userId, namespace)
    return { ...current, associations, version: current.version + 1 }
  }

  degradeMemory(memoryId: string, userId: string, namespace: string, reason: string): MemoryRecord | null {
    const current = this.listMemories(userId, namespace).find((memory) => memory.memoryId === memoryId)
    if (!current) return null
    return this.updateMemory(memoryId, userId, namespace, {
      confidence: current.confidence * 0.5,
      ruleStatus: current.ruleStatus ? 'degraded' : current.ruleStatus,
    }, reason)
  }

  deleteMemory(memoryId: string, userId: string, namespace: string, reason: string): boolean {
    const row = this.db.prepare(`
      SELECT candidate_id FROM memories WHERE memory_id = ? AND user_id = ? AND namespace = ?
    `).get(memoryId, userId, namespace)
    if (!row) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`DELETE FROM memory_association_candidates WHERE source_memory_id = ? OR target_memory_id = ?`).run(memoryId, memoryId)
      this.db.prepare(`DELETE FROM memory_evidence WHERE memory_id = ?`).run(memoryId)
      this.db.prepare(`DELETE FROM memory_versions WHERE memory_id = ?`).run(memoryId)
      this.db.prepare(`DELETE FROM memories WHERE memory_id = ? AND user_id = ? AND namespace = ?`).run(memoryId, userId, namespace)
      this.db.prepare(`UPDATE memory_candidates SET status = 'rejected', reason = ? WHERE candidate_id = ?`).run(reason, row.candidate_id)
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  listMemoryVersions(memoryId: string, userId: string, namespace: string): MemoryVersion[] {
    const ownsMemory = this.db.prepare(`SELECT memory_id FROM memories WHERE memory_id = ? AND user_id = ? AND namespace = ?`)
      .get(memoryId, userId, namespace)
    if (!ownsMemory) return []
    return this.db.prepare(`SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY version DESC`).all(memoryId)
      .map((row) => ({
        memoryId: String(row.memory_id), version: Number(row.version), snapshot: JSON.parse(String(row.snapshot_json)),
        reason: String(row.reason), createdAt: String(row.created_at),
      }))
  }

  revertBatch(importBatchId: string, userId: string, namespace: string): boolean {
    const batch = this.db.prepare(`
      SELECT import_batch_id FROM import_batches
      WHERE import_batch_id = ? AND user_id = ? AND namespace = ? AND status != 'reverted'
    `).get(importBatchId, userId, namespace)
    if (!batch) return false

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`
        DELETE FROM memory_association_candidates WHERE source_memory_id IN (
          SELECT memories.memory_id FROM memories JOIN memory_candidates USING(candidate_id)
          WHERE memory_candidates.source_import_batch_id = ?
        ) OR target_memory_id IN (
          SELECT memories.memory_id FROM memories JOIN memory_candidates USING(candidate_id)
          WHERE memory_candidates.source_import_batch_id = ?
        )
      `).run(importBatchId, importBatchId)
      this.db.prepare(`
        DELETE FROM memory_evidence WHERE memory_id IN (
          SELECT memories.memory_id FROM memories
          JOIN memory_candidates USING(candidate_id)
          WHERE memory_candidates.source_import_batch_id = ?
        )
      `).run(importBatchId)
      this.db.prepare(`
        DELETE FROM memory_versions WHERE memory_id IN (
          SELECT memories.memory_id FROM memories
          JOIN memory_candidates USING(candidate_id)
          WHERE memory_candidates.source_import_batch_id = ?
        )
      `).run(importBatchId)
      this.db.prepare(`
        DELETE FROM memories WHERE candidate_id IN (
          SELECT candidate_id FROM memory_candidates WHERE source_import_batch_id = ?
        )
      `).run(importBatchId)
      this.db.prepare(`DELETE FROM memory_candidates WHERE source_import_batch_id = ?`).run(importBatchId)
      this.db.prepare(`DELETE FROM import_batch_events WHERE import_batch_id = ?`).run(importBatchId)
      this.db.prepare(`
        DELETE FROM conversation_events
        WHERE import_batch_id = ?
          AND NOT EXISTS (SELECT 1 FROM import_batch_events WHERE import_batch_events.event_key = conversation_events.event_key)
          AND NOT EXISTS (SELECT 1 FROM memory_evidence WHERE memory_evidence.event_key = conversation_events.event_key)
      `).run(importBatchId)
      this.db.prepare(`UPDATE import_batches SET status = 'reverted' WHERE import_batch_id = ?`).run(importBatchId)
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}
