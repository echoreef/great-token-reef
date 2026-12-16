import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { ScannerStatus } from '@gtr/shared';
import type { Db } from '../store/db.ts';
import type { Bus } from './bus.ts';
import {
  OPENCODE_PARSER_VERSION,
  parseOpenCodeMessage,
  type RawOpenCodeMessage,
  type RawOpenCodeSession,
} from './openCodeUsage.ts';
import { getOpenCodeRewardEpoch } from './reefState.ts';
import type { OpenCodeSessionRow, OpenCodeUsageRow } from './reefTypes.ts';
import { repriceOpenCodeUsage, storeOpenCodeBatch } from './usageStore.ts';

const BATCH_LIMIT = 500;

interface DbCheckpoint {
  last_time_updated: number;
  last_message_id: string;
  parser_version: number;
  sessions_count: number;
  last_error: string | null;
}

/** Bounded incremental scanner over OpenCode V2's local SQLite database. */
export class OpenCodeUsageScanner {
  private scanning = false;
  private backfilling = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private rootErrors: string[] = [];
  private diagnosticCount = 0;
  private lastScanAt: number | null = null;
  private enabled = false;
  private warnedMissing = false;

  constructor(private readonly deps: { db: Db; bus?: Bus; dbPath: string }) {}

  start(intervalMs: number): void {
    if (this.enabled) return;
    this.enabled = true;
    getOpenCodeRewardEpoch(this.deps.db);
    this.schedule(3000);
    this.interval = setInterval(() => this.schedule(), intervalMs);
    this.interval.unref();
  }

  stop(): void {
    this.enabled = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = null;
    this.interval = null;
  }

  schedule(delayMs = 100): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        const r = this.scan();
        if (r.messages > 0 || r.catches > 0) {
          console.log(`[opencode] scan: ${r.messages} messages, ${r.catches} catches`);
        }
      } catch (error) {
        this.rootErrors = [`scan failed: ${(error as Error).message}`];
        console.error('[opencode] scan failed:', (error as Error).message);
      }
    }, delayMs);
    this.timer.unref();
  }

  status(): ScannerStatus {
    const rows = this.deps.db.prepare(
      'SELECT path, sessions_count, last_error FROM opencode_dbs',
    ).all() as { path: string; sessions_count: number; last_error: string | null }[];
    const errors = rows
      .filter((r) => r.last_error)
      .map((r) => ({ path: r.path, error: r.last_error!, diagnostic: false }));
    return {
      enabled: this.enabled,
      lastScanAt: this.lastScanAt,
      backfilling: this.backfilling,
      files: rows.filter((r) => r.sessions_count > 0).length,
      diagnosticCount: this.diagnosticCount,
      errors: errors.slice(0, 20),
      rootErrors: this.rootErrors,
    };
  }

  scan(): { files: number; messages: number; catches: number } {
    const empty = { files: 0, messages: 0, catches: 0 };
    if (this.scanning) return empty;
    this.scanning = true;
    try {
      getOpenCodeRewardEpoch(this.deps.db);
      repriceOpenCodeUsage(this.deps.db);
      this.rootErrors = [];
      const canonical = this.resolveDbPath();
      if (!canonical) {
        this.backfilling = false;
        this.lastScanAt = Math.floor(Date.now() / 1000);
        return empty;
      }

      const result = this.scanDb(canonical);
      this.backfilling = result.more;
      this.lastScanAt = Math.floor(Date.now() / 1000);
      if (this.backfilling && this.enabled) this.schedule(10);
      if (result.messages || result.catches || result.titlesUpdated) this.deps.bus?.emit('reef');
      return { files: result.touched ? 1 : 0, messages: result.messages, catches: result.catches };
    } finally {
      this.scanning = false;
    }
  }

  private resolveDbPath(): string | null {
    const candidate = this.deps.dbPath.trim();
    if (!candidate) return null;
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        this.rootErrors.push(`${candidate}: symlink ignored`);
        return null;
      }
      if (!stat.isFile()) {
        this.rootErrors.push(`${candidate}: not a regular file`);
        return null;
      }
      return realpathSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.rootErrors.push(`${candidate}: ${code ?? 'unreadable'}`);
      } else if (!this.warnedMissing) {
        console.warn(`[opencode] database not found: ${candidate} (set GTR_OPENCODE_DB)`);
        this.warnedMissing = true;
      }
      return null;
    }
  }

  private scanDb(path: string): {
    touched: boolean;
    messages: number;
    catches: number;
    titlesUpdated: boolean;
    more: boolean;
  } {
    const db = this.deps.db;
    let sourceDb: DatabaseSync | null = null;
    try {
      sourceDb = new DatabaseSync(path, { readOnly: true });
      sourceDb.exec('PRAGMA busy_timeout = 2000');

      const tables = new Set(
        (sourceDb.prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_message', 'session_v2')`,
        ).all() as { name: string }[]).map((r) => r.name),
      );
      if (!tables.has('session_message') || !tables.has('session_v2')) {
        const msg = 'unsupported OpenCode database schema (missing session_v2 or session_message)';
        this.recordError(path, msg);
        return { touched: false, messages: 0, catches: 0, titlesUpdated: false, more: false };
      }

      const prev = db.prepare(
        'SELECT last_time_updated, last_message_id, parser_version, sessions_count, last_error FROM opencode_dbs WHERE path = ?',
      ).get(path) as DbCheckpoint | undefined;
      const sameVersion = prev && prev.parser_version === OPENCODE_PARSER_VERSION;
      let cursorTime = sameVersion ? prev.last_time_updated : 0;
      let cursorId = sameVersion ? prev.last_message_id : '';

      const rawRows = sourceDb.prepare(
        `SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data,
                s.directory, s.title, s.parent_id, s.time_created AS session_created
         FROM session_message m
         LEFT JOIN session_v2 s ON s.id = m.session_id
         WHERE m.type = 'assistant'
           AND json_extract(m.data, '$.tokens') IS NOT NULL
           AND (m.time_updated > ? OR (m.time_updated = ? AND m.id > ?))
         ORDER BY m.time_updated ASC, m.id ASC
         LIMIT ?`,
      ).all(cursorTime, cursorTime, cursorId, BATCH_LIMIT) as unknown as RawOpenCodeMessage[];

      const more = rawRows.length === BATCH_LIMIT;
      const usage: OpenCodeUsageRow[] = [];
      const sessions = new Map<string, OpenCodeSessionRow>();
      for (const row of rawRows) {
        cursorTime = row.time_updated;
        cursorId = row.id;
        const parsed = parseOpenCodeMessage(row);
        if (parsed.error) {
          this.diagnosticCount++;
          continue;
        }
        if (parsed.usage) usage.push(parsed.usage);
        if (parsed.session) sessions.set(parsed.session.sessionId, parsed.session);
      }

      // Refresh titles that OpenCode generated after a session's first assistant message.
      const titleCandidates = sourceDb.prepare(
        `SELECT id, directory, title, parent_id, time_created
         FROM session_v2
         WHERE title IS NOT NULL AND title != ''`,
      ).all() as unknown as RawOpenCodeSession[];

      let titlesUpdated = false;
      const stored = storeOpenCodeBatch(db, usage, [...sessions.values()], () => {
        const updateTitle = db.prepare(
          `UPDATE cc_sessions
           SET label = ?, ai_title = ?
           WHERE session_id = ? AND agent = 'opencode' AND COALESCE(ai_title, '') != ?`,
        );
        for (const s of titleCandidates) {
          const title = s.title?.trim().slice(0, 160) ?? '';
          if (!title) continue;
          const res = updateTitle.run(title, title, `opencode:${s.id}`, title);
          if (res.changes > 0) titlesUpdated = true;
        }
        const sessionsCount = (db.prepare(
          `SELECT COUNT(DISTINCT session_id) AS n FROM cc_usage WHERE agent = 'opencode'`,
        ).get() as { n: number }).n;
        if (rawRows.length > 0 || prev || sessionsCount > 0) {
          db.prepare(
            `INSERT INTO opencode_dbs
             (path, last_time_updated, last_message_id, parser_version, sessions_count, updated_at, last_error)
             VALUES (?, ?, ?, ?, ?, unixepoch(), NULL)
             ON CONFLICT(path) DO UPDATE SET
               last_time_updated = excluded.last_time_updated,
               last_message_id = excluded.last_message_id,
               parser_version = excluded.parser_version,
               sessions_count = excluded.sessions_count,
               updated_at = excluded.updated_at,
               last_error = NULL`,
          ).run(path, cursorTime, cursorId, OPENCODE_PARSER_VERSION, sessionsCount);
        }
      });

      return { touched: rawRows.length > 0, ...stored, titlesUpdated, more };
    } catch (error) {
      this.recordError(path, (error as Error).message);
      return { touched: false, messages: 0, catches: 0, titlesUpdated: false, more: false };
    } finally {
      sourceDb?.close();
    }
  }

  private recordError(path: string, message: string): void {
    console.error(`[opencode] db ${path} failed: ${message}`);
    this.deps.db.prepare(
      `INSERT INTO opencode_dbs (path, parser_version, updated_at, last_error)
       VALUES (?, ?, unixepoch(), ?)
       ON CONFLICT(path) DO UPDATE SET last_error = excluded.last_error, updated_at = excluded.updated_at`,
    ).run(path, OPENCODE_PARSER_VERSION, message);
  }
}
