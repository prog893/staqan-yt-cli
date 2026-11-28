/**
 * Derived analytical database for the local report archive.
 *
 * The CSV files are the source of truth. This DB is a disposable projection
 * built from them: delete it and `rebuildAnalyticsDb()` recreates it offline,
 * with no YouTube API calls. It exists so analytical queries do not have to
 * re-read and re-parse thousands of CSV files on every invocation.
 *
 * Schema notes:
 *  - Report types have 20 different column layouts. Rather than create a
 *    table per type (which would need a migration whenever YouTube adds a
 *    report), `rows` keeps the common dimensions as columns and the full
 *    original record as JSON in `fields`. SQLite's json_extract() can query
 *    any metric without a schema change.
 *  - YouTube reissues reports for the same window with corrected figures.
 *    Every report is stored, but `reports.is_newest` marks the winner using
 *    the same ordering as the CLI's pickNewestPerWindow, and `rows_current`
 *    exposes only the newest rows. Aggregations should use that view to avoid
 *    double-counting.
 *
 * Runtime: Bun (`bun build --compile` ships the CLI); `bun:sqlite` is built
 * in. The import is ambient-declared in types/bun-sqlite.d.ts.
 */

import { promises as fs, type Stats } from 'fs';
import path from 'path';
import { Database } from 'bun:sqlite';
import { debug, warning } from './utils';
import { getDataDir, parseCsvAndExtractRange, compareInstants } from './cache';
import type { ReportMetadata } from '../types';

export const ANALYTICS_DB_FILENAME = 'analytics.sqlite';
const SCHEMA_VERSION = '1';

export function getAnalyticsDbPath(channelId: string): string {
  return path.join(getDataDir(), channelId, 'reports', ANALYTICS_DB_FILENAME);
}

function openDb(filePath: string, options?: { readonly?: boolean }): Database {
  const db = new Database(filePath, {
    create: !options?.readonly,
    readonly: options?.readonly ?? false,
  });
  if (!options?.readonly) initSchema(db);
  return db;
}

function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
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
    CREATE TABLE IF NOT EXISTS rows (
      row_id          INTEGER PRIMARY KEY,
      report_id       TEXT NOT NULL,
      report_type_id  TEXT NOT NULL,
      date            TEXT NOT NULL,
      video_id        TEXT,
      channel_id      TEXT,
      playlist_id     TEXT,
      fields          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rows_type_date ON rows(report_type_id, date);
    CREATE INDEX IF NOT EXISTS idx_rows_video_date ON rows(video_id, date);
    CREATE INDEX IF NOT EXISTS idx_rows_report ON rows(report_id);
    CREATE INDEX IF NOT EXISTS idx_reports_window ON reports(report_type_id, start_time, end_time);
    CREATE VIEW IF NOT EXISTS rows_current AS
      SELECT r.* FROM rows r
      JOIN reports p ON p.report_id = r.report_id
      WHERE p.is_newest = 1;
  `);
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)')
    .run('schema_version', SCHEMA_VERSION);
}

export interface AnalyticsDbStats {
  channelId: string;
  path: string;
  reports: number;
  rows: number;
  bytes: number;
  builtAt: string | null;
}

/** Read-only stats for an existing DB, or null when it has not been built. */
export async function getAnalyticsDbStats(channelId: string): Promise<AnalyticsDbStats | null> {
  const filePath = getAnalyticsDbPath(channelId);
  let st: Stats;
  try {
    st = await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') debug(`analytics-db: stat failed: ${(err as Error).message}`);
    return null;
  }
  let db: Database;
  try {
    db = openDb(filePath, { readonly: true });
  } catch (err) {
    debug(`analytics-db: cannot open for stats: ${(err as Error).message}`);
    return null;
  }
  try {
    const reports = Number((db.prepare('SELECT COUNT(*) AS n FROM reports').get() as { n: number }).n);
    const rows = Number((db.prepare('SELECT COUNT(*) AS n FROM rows').get() as { n: number }).n);
    const builtAt = (db.prepare("SELECT value FROM meta WHERE key = 'built_at'").get() as { value?: string } | undefined)?.value ?? null;
    return { channelId, path: filePath, reports, rows, bytes: st.size, builtAt };
  } finally {
    db.close();
  }
}

/** Newest-wins ordering, mirroring cache.ts pickNewestPerWindow/isNewerReport. */
function isNewer(a: ReportMetadata, b: ReportMetadata): boolean {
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
 * Rebuild the derived DB from the local archive. Writes to a temp file in the
 * same directory and renames on success, so a failed build never leaves a
 * half-written DB behind. Returns build statistics.
 */
export async function rebuildAnalyticsDb(channelId: string): Promise<AnalyticsDbStats> {
  const reportsDir = path.join(getDataDir(), channelId, 'reports');
  const finalPath = getAnalyticsDbPath(channelId);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  const started = Date.now();

  await fs.mkdir(reportsDir, { recursive: true });
  await fs.rm(tmpPath, { force: true });

  const built: BuiltReport[] = [];
  const typeDirs = (await fs.readdir(reportsDir, { withFileTypes: true }))
    .filter(d => d.isDirectory())
    .map(d => d.name);

  for (const typeDir of typeDirs) {
    let files: string[] = [];
    try {
      files = await fs.readdir(path.join(reportsDir, typeDir));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.metadata.json')) continue;
      const reportId = file.slice(0, -'.metadata.json'.length);
      try {
        const [rawMeta, csvData] = await Promise.all([
          fs.readFile(path.join(reportsDir, typeDir, file), 'utf-8'),
          fs.readFile(path.join(reportsDir, typeDir, `${reportId}.csv`), 'utf-8'),
        ]);
        const meta = JSON.parse(rawMeta) as ReportMetadata;
        if (!meta.reportId || meta.reportId !== reportId) continue;
        if (meta.isComplete === false) continue;

        const parsed = parseCsvAndExtractRange(csvData);
        if (parsed.headers.join(',') !== (meta.columns ?? []).join(',')) {
          debug(`analytics-db: header mismatch for ${reportId}, skipped`);
          continue;
        }
        built.push({ metadata: meta, fields: parsed.data, date: parsed.minDate });
      } catch (err) {
        // A damaged pair is skipped; the CSVs remain the source of truth and
        // the report can be recovered by the existing sidecar-rebuild path.
        debug(`analytics-db: skipping ${reportId}: ${(err as Error).message}`);
      }
    }
  }

  const db = openDb(tmpPath);
  try {
    const insertReport = db.prepare(`
      INSERT OR REPLACE INTO reports(
        report_id, report_type_id, channel_id, start_time, end_time,
        create_time, downloaded_at, expires_at, row_count, is_newest
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRow = db.prepare(`
      INSERT INTO rows(report_id, report_type_id, date, video_id, channel_id, playlist_id, fields)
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
      db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
        .run('built_at', new Date().toISOString());
    })();
  } finally {
    db.close();
  }

  await fs.rename(tmpPath, finalPath);
  const stats = await getAnalyticsDbStats(channelId);
  if (!stats) throw new Error(`analytics DB build produced no readable DB at ${finalPath}`);
  warning(`analytics-db: built ${stats.reports} reports / ${stats.rows} rows in ${Date.now() - started} ms`);
  return stats;
}

/** Delete the derived DB. The CSV archive is untouched. */
export async function deleteAnalyticsDb(channelId: string): Promise<boolean> {
  const filePath = getAnalyticsDbPath(channelId);
  try {
    await fs.rm(filePath);
    return true;
  } catch {
    return false;
  }
}
