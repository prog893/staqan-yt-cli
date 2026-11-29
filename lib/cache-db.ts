/**
 * The cache: a disposable, per-channel SQLite projection of the report archive.
 *
 * The archived reports (CSVs + metadata sidecars) are the source of truth and
 * are never called "cache". This DB is a cache of them: delete it and
 * `rebuildCacheDb()` recreates it offline, with no YouTube API calls. It exists
 * so analytical queries do not have to re-read and re-parse the archive on
 * every invocation.
 *
 * Location: <cache dir>/<channelId>/cache.sqlite. Kept under the cache root,
 * never under the archive directory, so backing up the archive never carries
 * disposable files along. The filename is deliberately generic: analytics is
 * a table prefix, not the file name, so other derived data can join here later.
 *
 * Schema notes:
 *  - Report types have 20 different column layouts. Rather than create a
 *    table per type (which would need a migration whenever YouTube adds a
 *    report), `analytics_rows` keeps the common dimensions as columns and the
 *    full original record as JSON in `fields`. SQLite's json_extract() can
 *    query any metric without a schema change.
 *  - YouTube reissues reports for the same window with corrected figures.
 *    Every report is stored, but `analytics_reports.is_newest` marks the
 *    winner using the same ordering as the CLI's pickNewestPerWindow, and
 *    `analytics_rows_current` exposes only the newest rows so aggregations
 *    do not double-count.
 *  - No schema migrations: a disposable cache is not worth migrating. A
 *    version mismatch is reported as `current: false` and the documented
 *    recovery is a full rebuild, which replaces the DB atomically.
 *
 * Runtime: the CLI ships as a Bun-compiled binary where `bun:sqlite` is built
 * in. The module is imported lazily so loading the entrypoint under Node
 * (dev/tsx or the dist shebang) never tries to resolve `bun:sqlite`.
 */

import { promises as fs, type Stats } from 'fs';
import path from 'path';
import type { Database } from 'bun:sqlite';
import { debug, warning, getCacheDir } from './utils';
import { getDataDir, parseCsvAndExtractRange, compareInstants } from './cache';
import type { CacheIndexEntry, ReportMetadata } from '../types';

export const CACHE_DB_FILENAME = 'cache.sqlite';
export const CACHE_SCHEMA_VERSION = '1';

/** The cache file exists but is not a usable DB; rebuilding is the recovery. */
export class CacheCorruptedError extends Error {
  constructor(filePath: string, detail: string) {
    super(`Cache at ${filePath} is corrupted: ${detail}`);
    this.name = 'CacheCorruptedError';
  }
}

type SqliteModule = typeof import('bun:sqlite');
let sqliteModule: SqliteModule | null = null;

/** Load bun:sqlite on first use, never at entrypoint startup. */
async function getSqlite(): Promise<SqliteModule> {
  if (!sqliteModule) {
    try {
      sqliteModule = await import('bun:sqlite');
    } catch (err) {
      throw new Error(`Cache requires the Bun runtime (bun:sqlite unavailable: ${(err as Error).message})`);
    }
  }
  return sqliteModule;
}

export function getCacheDbPath(channelId: string): string {
  return path.join(getCacheDir(), channelId, CACHE_DB_FILENAME);
}

async function openDb(filePath: string, options?: { readonly?: boolean }): Promise<Database> {
  const { Database: SqliteDatabase } = await getSqlite();
  const db = new SqliteDatabase(filePath, {
    create: !options?.readonly,
    readonly: options?.readonly ?? false,
  });
  if (!options?.readonly) {
    try {
      initSchema(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  return db;
}

function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS analytics_reports (
      report_id       TEXT PRIMARY KEY,
      report_type_id  TEXT NOT NULL,
      channel_id      TEXT NOT NULL,
      start_time      TEXT NOT NULL,
      end_time        TEXT NOT NULL,
      create_time     TEXT,
      downloaded_at   TEXT NOT NULL,
      expires_at      TEXT NOT NULL,
      row_count       INTEGER NOT NULL DEFAULT 0,
      is_newest       INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS analytics_rows (
      row_id          INTEGER PRIMARY KEY,
      report_id       TEXT NOT NULL,
      report_type_id  TEXT NOT NULL,
      date            TEXT NOT NULL,
      video_id        TEXT,
      channel_id      TEXT,
      playlist_id     TEXT,
      fields          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_analytics_rows_type_date ON analytics_rows(report_type_id, date);
    CREATE INDEX IF NOT EXISTS idx_analytics_rows_video_date ON analytics_rows(video_id, date);
    CREATE INDEX IF NOT EXISTS idx_analytics_rows_report ON analytics_rows(report_id);
    CREATE INDEX IF NOT EXISTS idx_analytics_reports_window ON analytics_reports(report_type_id, start_time, end_time);
    CREATE VIEW IF NOT EXISTS analytics_rows_current AS
      SELECT r.* FROM analytics_rows r
      JOIN analytics_reports p ON p.report_id = r.report_id
      WHERE p.is_newest = 1;
  `);
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)')
    .run('schema_version', CACHE_SCHEMA_VERSION);
}

export interface CacheDbStats {
  channelId: string;
  path: string;
  reports: number;
  rows: number;
  bytes: number;
  builtAt: string | null;
  schemaVersion: string | null;
  /** False means the cache was built with an older schema; rebuild it. */
  current: boolean;
}

/**
 * Read-only stats for an existing cache. Returns null only when absent.
 * Anything else (permissions, corruption) raises: a broken cache must be
 * reported, never mistaken for a missing one and never silently replaced.
 */
export async function getCacheDbStats(channelId: string): Promise<CacheDbStats | null> {
  const filePath = getCacheDbPath(channelId);
  let st: Stats;
  try {
    st = await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cache at ${filePath} cannot be inspected: ${(err as Error).message}`);
  }

  let db: Database | null = null;
  try {
    db = await openDb(filePath, { readonly: true });
    try {
      const schemaVersion = (
        db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined
      )?.value ?? null;
      // Never run table queries against an unfamiliar schema — no migrations
      // for a disposable cache; the caller reports and rebuilds instead.
      if (schemaVersion !== CACHE_SCHEMA_VERSION) {
        return {
          channelId, path: filePath, reports: 0, rows: 0, bytes: st.size,
          builtAt: null, schemaVersion, current: false,
        };
      }
      const reports = Number((db.prepare('SELECT COUNT(*) AS n FROM analytics_reports').get() as { n: number }).n);
      const rows = Number((db.prepare('SELECT COUNT(*) AS n FROM analytics_rows').get() as { n: number }).n);
      const builtAt = (db.prepare("SELECT value FROM meta WHERE key = 'built_at'").get() as { value?: string } | undefined)?.value ?? null;
      return { channelId, path: filePath, reports, rows, bytes: st.size, builtAt, schemaVersion, current: true };
    } catch (err) {
      // Only query failures mean the file is unusable. openDb's own failures
      // (e.g. an unavailable Bun runtime) must keep their own category.
      throw new CacheCorruptedError(filePath, (err as Error).message);
    }
  } finally {
    if (db) db.close();
  }
}

/** A report as the cache index sees it; fileSize is intentionally absent. */
export interface CacheDbIndexEntry {
  reportId: string;
  reportTypeId: string;
  channelId: string;
  startTime: string;
  endTime: string;
  createTime?: string;
  downloadedAt: string;
  expiresAt: string;
  row_count: number;
}

/** Cheap classification used by the index loader; no row counts. */
export type CacheDbIndexRead =
  | { state: 'absent' }
  | { state: 'stale'; schemaVersion: string | null }
  | { state: 'current'; entries: CacheDbIndexEntry[]; builtAt: string | null };

/**
 * Read the report list from the cache, classifying absence and staleness.
 *
 * `analytics_reports` has no file_size column, so callers take fileSize from
 * the JSON downgrade mirror (or leave it absent, never guessed). Unlike
 * getCacheDbStats() this never counts analytics_rows: loadCacheIndex() runs
 * on every query, and a COUNT(*) over millions of rows there would be a
 * needless regression. A schema mismatch is reported as stale, never read.
 */
export async function readCacheDbIndex(channelId: string): Promise<CacheDbIndexRead> {
  const filePath = getCacheDbPath(channelId);
  try {
    await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    throw new Error(`Cache at ${filePath} cannot be inspected: ${(err as Error).message}`);
  }

  let db: Database | null = null;
  try {
    db = await openDb(filePath, { readonly: true });
    const version = (
      db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined
    )?.value ?? null;
    if (version !== CACHE_SCHEMA_VERSION) {
      return { state: 'stale', schemaVersion: version };
    }
    const rows = db.prepare(`
      SELECT report_id, report_type_id, channel_id, start_time, end_time,
             create_time, downloaded_at, expires_at, row_count
      FROM analytics_reports ORDER BY report_id
    `).all() as {
      report_id: string; report_type_id: string; channel_id: string;
      start_time: string; end_time: string; create_time: string | null;
      downloaded_at: string; expires_at: string; row_count: number;
    }[];
    const builtAt = (
      db.prepare("SELECT value FROM meta WHERE key = 'built_at'").get() as { value?: string } | undefined
    )?.value ?? null;
    return {
      state: 'current',
      builtAt,
      entries: rows.map(r => ({
        reportId: r.report_id,
        reportTypeId: r.report_type_id,
        channelId: r.channel_id,
        startTime: r.start_time,
        endTime: r.end_time,
        createTime: r.create_time ?? undefined,
        downloadedAt: r.downloaded_at,
        expiresAt: r.expires_at,
        row_count: r.row_count,
      })),
    };
  } catch (err) {
    if (err instanceof CacheCorruptedError) throw err;
    throw new CacheCorruptedError(filePath, (err as Error).message);
  } finally {
    if (db) db.close();
  }
}

/** Recompute is_newest after a report is added or removed from a window. */
function refreshNewestForWindow(
  db: Database,
  reportTypeId: string,
  startTime: string,
  endTime: string
): void {
  const rows = db.prepare(`
    SELECT report_id AS id, create_time AS createTime,
           expires_at AS expiresAt, downloaded_at AS downloadedAt
    FROM analytics_reports
    WHERE report_type_id = ? AND start_time = ? AND end_time = ?
  `).all(reportTypeId, startTime, endTime) as {
    id: string; createTime: string | null; expiresAt: string; downloadedAt: string;
  }[];
  if (rows.length === 0) return;

  let winner = rows[0];
  for (const row of rows.slice(1)) {
    if (isNewer(row, winner)) winner = row;
  }
  db.prepare(`
    UPDATE analytics_reports
    SET is_newest = CASE WHEN report_id = ? THEN 1 ELSE 0 END
    WHERE report_type_id = ? AND start_time = ? AND end_time = ?
  `).run(winner.id, reportTypeId, startTime, endTime);
}

/**
 * Add freshly downloaded reports to an existing current cache.
 *
 * The SQLite index is primary, so a run that wrote only the JSON mirror would
 * hide its own downloads from the next run. A cache that is absent, stale or
 * corrupt is left alone (and never created from a partial entry set): in that
 * case the JSON mirror stays the working index, as it did before SQLite
 * existed. CSV rows are indexed from the archive too, so the DB remains a
 * complete projection rather than a list of report ids.
 *
 * Returns true when the cache was updated.
 */
/**
 * Path components derived from API responses or sidecars must never be able
 * to escape the archive root. Both report IDs and report type IDs observed on
 * the live archive are alphanumeric/underscore/hyphen only; everything else
 * (separators, `..`, absolute paths, control characters) is rejected.
 */
const SAFE_PATH_COMPONENT_RE = /^[A-Za-z0-9_-]+$/;

function isSafePathComponent(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    SAFE_PATH_COMPONENT_RE.test(value);
}

export async function syncCacheDbIndexEntries(
  channelId: string,
  entries: CacheIndexEntry[]
): Promise<boolean> {
  if (entries.length === 0) return false;
  const stats = await getCacheDbStats(channelId);
  if (!stats || !stats.current) return false;

  // Filter before any filesystem or SQL use. An unsafe component is a damaged
  // or hostile sidecar, not a report we should index or even name in the DB.
  const safeEntries = entries.filter((entry) => {
    const ok = isSafePathComponent(entry.reportTypeId) && isSafePathComponent(entry.reportId);
    if (!ok) {
      warning(`Cache index skipped an entry with an unsafe path component; rebuild with: staqan-yt config cache rebuild`);
    }
    return ok;
  });
  if (safeEntries.length === 0) return false;

  const csvRows = new Map<string, { fields: Record<string, string>[]; date: string }>();
  for (const entry of safeEntries) {
    const csvPath = path.join(getDataDir(), channelId, 'reports', entry.reportTypeId, `${entry.reportId}.csv`);
    try {
      const parsed = parseCsvAndExtractRange(await fs.readFile(csvPath, 'utf-8'));
      csvRows.set(entry.reportId, { fields: parsed.data, date: parsed.minDate });
    } catch (err) {
      debug(`cache: cannot index rows for ${entry.reportId}: ${(err as Error).message}`);
    }
  }

  const db = await openDb(getCacheDbPath(channelId));
  try {
    const insertReport = db.prepare(`
      INSERT INTO analytics_reports(
        report_id, report_type_id, channel_id, start_time, end_time,
        create_time, downloaded_at, expires_at, row_count, is_newest
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(report_id) DO UPDATE SET
        report_type_id = excluded.report_type_id,
        channel_id = excluded.channel_id,
        start_time = excluded.start_time,
        end_time = excluded.end_time,
        create_time = excluded.create_time,
        downloaded_at = excluded.downloaded_at,
        expires_at = excluded.expires_at,
        row_count = excluded.row_count
    `);
    const insertRow = db.prepare(`
      INSERT INTO analytics_rows(report_id, report_type_id, date, video_id, channel_id, playlist_id, fields)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const windows = new Set<string>();

    db.transaction(() => {
      for (const entry of entries) {
        insertReport.run(
          entry.reportId, entry.reportTypeId, entry.channelId,
          entry.startTime, entry.endTime, entry.createTime ?? null,
          entry.downloadedAt, entry.expiresAt, entry.row_count ?? 0
        );
        const parsed = csvRows.get(entry.reportId);
        const alreadyIndexed = db.prepare('SELECT 1 FROM analytics_rows WHERE report_id = ? LIMIT 1')
          .get(entry.reportId);
        if (parsed && !alreadyIndexed) {
          for (const row of parsed.fields) {
            insertRow.run(
              entry.reportId, entry.reportTypeId, row.date ?? parsed.date,
              row.video_id ?? null, row.channel_id ?? entry.channelId,
              row.playlist_id ?? null, JSON.stringify(row)
            );
          }
        }
        windows.add(`${entry.reportTypeId}\u0000${entry.startTime}\u0000${entry.endTime}`);
      }
      for (const key of windows) {
        const [reportTypeId, startTime, endTime] = key.split('\u0000');
        refreshNewestForWindow(db, reportTypeId, startTime, endTime);
      }
    })();
    return true;
  } finally {
    db.close();
  }
}

/** Remove a report from an existing current cache. Returns true when done. */
export async function deleteCacheDbReport(channelId: string, reportId: string): Promise<boolean> {
  const stats = await getCacheDbStats(channelId);
  if (!stats || !stats.current) return false;

  const db = await openDb(getCacheDbPath(channelId));
  try {
    const windows = db.prepare(`
      SELECT report_type_id, start_time, end_time FROM analytics_reports WHERE report_id = ?
    `).all(reportId) as { report_type_id: string; start_time: string; end_time: string }[];
    db.transaction(() => {
      db.prepare('DELETE FROM analytics_rows WHERE report_id = ?').run(reportId);
      db.prepare('DELETE FROM analytics_reports WHERE report_id = ?').run(reportId);
      for (const w of windows) {
        refreshNewestForWindow(db, w.report_type_id, w.start_time, w.end_time);
      }
    })();
    return true;
  } finally {
    db.close();
  }
}

/** The ordering fields shared by sidecars, DB rows and index entries. */
interface RankInfo {
  createTime?: string | null;
  expiresAt: string;
  downloadedAt: string;
}

/** Newest-wins ordering, mirroring cache.ts pickNewestPerWindow/isNewerReport. */
function isNewer(a: RankInfo, b: RankInfo): boolean {
  if (a.createTime && b.createTime) {
    const byCreate = compareInstants(a.createTime, b.createTime);
    if (byCreate !== 0) return byCreate > 0;
  }
  if (Boolean(a.createTime) !== Boolean(b.createTime)) return Boolean(a.createTime);
  if (a.expiresAt && b.expiresAt) {
    const byExpiry = compareInstants(a.expiresAt, b.expiresAt);
    if (byExpiry !== 0) return byExpiry > 0;
  }
  return compareInstants(a.downloadedAt || '', b.downloadedAt || '') > 0;
}

interface BuiltReport {
  metadata: ReportMetadata;
  fields: Record<string, string>[];
  date: string;
}

/**
 * Only sidecars with every NOT NULL column present are eligible. A damaged
 * sidecar with (say) channelId: null would otherwise abort the whole rebuild
 * at insert time and roll back every valid report in the same transaction.
 * Optional fields that are bound or used for ordering are checked too: a
 * createTime object binds as NULL and would silently mis-rank reissues.
 */
function isUsableMetadata(m: ReportMetadata, reportId: string): boolean {
  const required = ['reportTypeId', 'channelId', 'startTime', 'endTime', 'downloadedAt', 'expiresAt'];
  if (m.reportId !== reportId) return false;
  if (!required.every((key) => {
    const value = (m as unknown as Record<string, unknown>)[key];
    return typeof value === 'string' && value.length > 0;
  })) return false;
  const raw = m as unknown as Record<string, unknown>;
  const createTime = raw.createTime;
  if (!(createTime === undefined || createTime === null ||
    (typeof createTime === 'string' && createTime.length > 0))) return false;
  // isComplete must be a real boolean or absent. A string "false" would
  // bypass the `=== false` rejection below and let an incomplete reissue
  // become the newest row. Absent stays valid for reconstructed sidecars.
  const isComplete = raw.isComplete;
  return isComplete === undefined || isComplete === null || typeof isComplete === 'boolean';
}

/**
 * Rebuild the cache from the report archive. Writes to a temp file in the
 * same directory and renames on success, so a failed build never leaves a
 * partial cache behind. Returns build statistics.
 */
export async function rebuildCacheDb(channelId: string): Promise<CacheDbStats> {
  const reportsDir = path.join(getDataDir(), channelId, 'reports');
  const finalPath = getCacheDbPath(channelId);
  const cacheDir = path.dirname(finalPath);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  const started = Date.now();

  await fs.mkdir(cacheDir, { recursive: true });
  await fs.rm(tmpPath, { force: true });

  const built: BuiltReport[] = [];
  let db: Database | null = null;
  let published = false;
  try {
    // A channel with no archived reports has no reports directory yet; that
    // is a normal first-run state, not a failed rebuild. Other errors (e.g.
    // EACCES) must still surface rather than publish an empty cache.
    let typeDirs: string[] = [];
    try {
      typeDirs = (await fs.readdir(reportsDir, { withFileTypes: true }))
        .filter(d => d.isDirectory())
        .map(d => d.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`Cache rebuild cannot read ${reportsDir}: ${(err as Error).message}`);
      }
    }

    for (const typeDir of typeDirs) {
      const dirPath = path.join(reportsDir, typeDir);
      let files: string[];
      try {
        files = await fs.readdir(dirPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error(`Cache rebuild cannot read ${dirPath}: ${(err as Error).message}`);
      }
      for (const file of files) {
        if (!file.endsWith('.metadata.json')) continue;
        const reportId = file.slice(0, -'.metadata.json'.length);
        let rawMeta: string;
        let csvData: string;
        try {
          [rawMeta, csvData] = await Promise.all([
            fs.readFile(path.join(dirPath, file), 'utf-8'),
            fs.readFile(path.join(dirPath, `${reportId}.csv`), 'utf-8'),
          ]);
        } catch (err) {
          // A missing file is a damaged pair to skip; an access or I/O
          // failure must surface rather than publish a partial cache.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            debug(`cache: skipping ${reportId}: missing file`);
            continue;
          }
          throw new Error(`Cache rebuild cannot read ${reportId} in ${dirPath}: ${(err as Error).message}`);
        }
        try {
          const meta = JSON.parse(rawMeta) as ReportMetadata;
          if (!isUsableMetadata(meta, reportId)) {
            debug(`cache: unusable sidecar for ${reportId}, skipped`);
            continue;
          }
          if (meta.isComplete === false) continue;

          const parsed = parseCsvAndExtractRange(csvData);
          if (parsed.headers.join(',') !== (meta.columns ?? []).join(',')) {
            debug(`cache: header mismatch for ${reportId}, skipped`);
            continue;
          }
          built.push({ metadata: meta, fields: parsed.data, date: parsed.minDate });
        } catch (err) {
          // A damaged pair is skipped; the archive remains the source of
          // truth and the existing sidecar-rebuild path can recover it.
          debug(`cache: skipping ${reportId}: ${(err as Error).message}`);
        }
      }
    }

    db = await openDb(tmpPath);
    const insertReport = db.prepare(`
      INSERT OR REPLACE INTO analytics_reports(
        report_id, report_type_id, channel_id, start_time, end_time,
        create_time, downloaded_at, expires_at, row_count, is_newest
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRow = db.prepare(`
      INSERT INTO analytics_rows(report_id, report_type_id, date, video_id, channel_id, playlist_id, fields)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    // Newest reissue per (type, window) wins, same key as pickNewestPerWindow.
    const winners = new Map<string, ReportMetadata>();
    for (const r of built) {
      const key = `${r.metadata.reportTypeId}|${r.metadata.startTime}|${r.metadata.endTime}`;
      const prev = winners.get(key);
      if (!prev || isNewer(r.metadata, prev)) winners.set(key, r.metadata);
    }

    db.transaction(() => {
      for (const r of built) {
        const m = r.metadata;
        const isNewest = winners.get(`${m.reportTypeId}|${m.startTime}|${m.endTime}`)?.reportId === m.reportId ? 1 : 0;
        insertReport.run(
          m.reportId, m.reportTypeId, m.channelId, m.startTime, m.endTime,
          m.createTime ?? null, m.downloadedAt, m.expiresAt, r.fields.length, isNewest
        );
        for (const row of r.fields) {
          insertRow.run(
            m.reportId, m.reportTypeId, row.date ?? r.date,
            row.video_id ?? null, row.channel_id ?? m.channelId,
            row.playlist_id ?? null, JSON.stringify(row)
          );
        }
      }
      db!.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
        .run('built_at', new Date().toISOString());
    })();

    // Close before rename (SQLite keeps file handles), then publish atomically.
    db.close();
    db = null;
    await fs.rename(tmpPath, finalPath);
    published = true;
  } finally {
    if (db) db.close();
    // Only a failed build leaves temp output behind; a retry from another
    // process has a different PID and would never clean this one up.
    if (!published) await fs.rm(tmpPath, { force: true });
  }

  const stats = await getCacheDbStats(channelId);
  if (!stats) throw new Error(`Cache build produced no readable DB at ${finalPath}`);
  debug(`cache: built ${stats.reports} reports / ${stats.rows} rows in ${Date.now() - started} ms`);
  return stats;
}

/** Delete the cache. The report archive is untouched. */
export async function deleteCacheDb(channelId: string): Promise<boolean> {
  const filePath = getCacheDbPath(channelId);
  try {
    await fs.rm(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}
