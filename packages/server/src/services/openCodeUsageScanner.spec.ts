import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bus } from './bus.ts';
import { fixtureDb } from './fixtures.ts';
import { OpenCodeUsageScanner } from './openCodeUsageScanner.ts';
import { reefCollection } from './reefCollection.ts';
import { reefSessions, reefSummary } from './reefStats.ts';
import { setReefEpoch } from './reefState.ts';
import { setSetting } from './settings.ts';

const NOW = Math.floor(Date.now() / 1000);
const tempDirs: string[] = [];

function createSourceDb(): { path: string; source: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), 'gtr-opencode-'));
  tempDirs.push(dir);
  const path = join(dir, 'opencode.db');
  const source = new DatabaseSync(path);
  source.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return { path, source };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OpenCodeUsageScanner', () => {
  it('scans incrementally, picks up completed messages later, refreshes titles, and respects the reward epoch', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { path, source } = createSourceDb();
    const db = fixtureDb();
    const bus = new Bus();
    const emitted: string[] = [];
    bus.subscribe((msg) => emitted.push(msg.type));

    setReefEpoch(db, NOW - 1000);
    setSetting(db, 'opencodeRewardEpoch', String(NOW - 100));

    const earlyMs = (NOW - 500) * 1000;
    const lateMs = (NOW - 10) * 1000;
    source.prepare('INSERT INTO session_v2 VALUES (?, NULL, ?, NULL, ?, ?)').run('ses_1', '/src/app', earlyMs, earlyMs);
    source.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)').run('ses_child', 'ses_1', '/src/app', 'Subagent audit', lateMs, lateMs);

    // Pre-epoch message: shows in stats, does NOT earn a fish.
    source.prepare('INSERT INTO session_message VALUES (?, ?, ?, 1, ?, ?, ?)').run(
      'msg_early', 'ses_1', 'assistant', earlyMs, earlyMs,
      JSON.stringify({
        time: { created: earlyMs, completed: earlyMs },
        model: { id: 'google/models/gemini-4-neon', providerID: 'apfm-gateway' },
        cost: 0,
        tokens: { input: 2_500_000, output: 100, reasoning: 200, cache: { read: 0, write: 0 } },
      }),
    );
    // Still-streaming message without tokens: ignored on first scan.
    source.prepare('INSERT INTO session_message VALUES (?, ?, ?, 2, ?, ?, ?)').run(
      'msg_stream', 'ses_1', 'assistant', lateMs - 5000, lateMs - 5000,
      JSON.stringify({ time: { created: lateMs - 5000 }, content: [] }),
    );
    // Child session completed message after reward epoch: earns 1 fish at 2M tokens.
    source.prepare('INSERT INTO session_message VALUES (?, ?, ?, 1, ?, ?, ?)').run(
      'msg_child', 'ses_child', 'assistant', lateMs - 1000, lateMs,
      JSON.stringify({
        time: { created: lateMs - 1000, completed: lateMs },
        model: { id: 'anthropic/claude-opus-5-5', providerID: 'anthropic' },
        cost: 1.5,
        tokens: { input: 100_000, output: 100_000, reasoning: 50_000, cache: { read: 1_800_000, write: 0 } },
      }),
    );

    const scanner = new OpenCodeUsageScanner({ db, bus, dbPath: path });
    const first = scanner.scan();
    expect(first).toEqual({ files: 1, messages: 2, catches: 1 });
    expect(scanner.status().files).toBe(1);
    expect(emitted).toHaveLength(1);

    const col = reefCollection(db);
    expect(col.recent).toHaveLength(1);
    expect(col.recent[0]!.agent).toBe('opencode');

    // Second scan with no changes is a no-op.
    expect(scanner.scan()).toEqual({ files: 0, messages: 0, catches: 0 });
    expect(emitted).toHaveLength(1);

    // Streaming message finishes and session title is generated asynchronously.
    const doneMs = (NOW - 2) * 1000;
    source.prepare('UPDATE session_v2 SET title = ?, time_updated = ? WHERE id = ?')
      .run('Refactor auth middleware', doneMs, 'ses_1');
    source.prepare('UPDATE session_message SET time_updated = ?, data = ? WHERE id = ?').run(
      doneMs,
      JSON.stringify({
        time: { created: lateMs - 5000, completed: doneMs },
        model: { id: 'google/models/gemini-4-neon', providerID: 'apfm-gateway' },
        cost: 0,
        tokens: { input: 2_100_000, output: 500, reasoning: 500, cache: { read: 0, write: 0 } },
      }),
      'msg_stream',
    );

    const second = scanner.scan();
    expect(second).toEqual({ files: 1, messages: 1, catches: 1 });
    expect(emitted).toHaveLength(2);

    const sessions = reefSessions(db, 7, 20, 'opencode');
    const parent = sessions.find((s) => s.native_id === 'ses_1')!;
    const child = sessions.find((s) => s.native_id === 'ses_child')!;
    expect(parent.label).toBe('Refactor auth middleware');
    expect(parent.tokens).toBe(2_500_300 + 2_101_000);
    expect(parent.rewardTokens).toBe(2_101_000);
    expect(child.parent_session_id).toBe('opencode:ses_1');
    expect(child.cost).toBe(1.5);

    const summary = reefSummary(db, 'opencode');
    expect(summary.lifetime.unpricedEvents).toBe(0);
    expect(summary.lifetime.tokens).toBe(2_500_300 + 2_101_000 + 2_050_000);

    // Repricing preserves reported_cost rows while recalculating table-priced rows.
    db.prepare(`UPDATE cc_usage SET cost = 999 WHERE agent = 'opencode'`).run();
    setSetting(db, 'opencodePricingFingerprint', 'stale-fingerprint');
    scanner.scan();
    const costs = db.prepare(`SELECT request_id, cost, reported_cost FROM cc_usage WHERE agent = 'opencode' ORDER BY request_id`)
      .all() as { request_id: string; cost: number; reported_cost: number | null }[];
    const reportedRow = costs.find((r) => r.request_id === 'opencode:msg_child')!;
    const tableRow = costs.find((r) => r.request_id === 'opencode:msg_early')!;
    expect(reportedRow.cost).toBe(999);
    expect(reportedRow.reported_cost).toBe(1.5);
    expect(tableRow.cost).toBeLessThan(10);

    source.close();
  });

  it('handles missing databases quietly and surfaces schema errors or symlinks', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'gtr-opencode-err-'));
    tempDirs.push(dir);

    const db = fixtureDb();
    const missing = new OpenCodeUsageScanner({ db, dbPath: join(dir, 'nope.db') });
    expect(missing.scan()).toEqual({ files: 0, messages: 0, catches: 0 });
    expect(missing.status().files).toBe(0);
    expect(missing.status().rootErrors).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);

    // Empty SQLite database without OpenCode V2 tables surfaces an actionable error.
    const badPath = join(dir, 'empty.db');
    const badDb = new DatabaseSync(badPath);
    badDb.exec('CREATE TABLE other (id TEXT)');
    badDb.close();
    const bad = new OpenCodeUsageScanner({ db: fixtureDb(), dbPath: badPath });
    expect(bad.scan()).toEqual({ files: 0, messages: 0, catches: 0 });
    expect(bad.status().errors[0]?.error).toMatch(/unsupported OpenCode database schema/);
    expect(err).toHaveBeenCalled();

    // Symlinked DB path is refused cleanly.
    const linkPath = join(dir, 'link.db');
    symlinkSync(badPath, linkPath);
    const linked = new OpenCodeUsageScanner({ db: fixtureDb(), dbPath: linkPath });
    expect(linked.scan()).toEqual({ files: 0, messages: 0, catches: 0 });
    expect(linked.status().rootErrors[0]).toMatch(/symlink ignored/);
  });
});
