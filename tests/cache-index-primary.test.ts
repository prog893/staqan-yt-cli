/**
 * SQLite-primary cache index, with cache-index.json retained as the
 * downgrade mirror. Both roots are redirected at call time so nothing here
 * reaches the real archive or cache directory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Database } from 'bun:sqlite';
import {
  addCacheEntry,
  loadCacheIndex,
  removeCacheEntry,
  saveReportToCache,
} from '../lib/cache';
import { getCacheDbPath, rebuildCacheDb, syncCacheDbIndexEntries } from '../lib/cache-db';
import type { CacheIndex, CacheIndexEntry, ReportMetadata } from '../types';

const CHANNEL = 'UCprimaryindex000000000';
const TYPE = 'channel_basic_a3';

let tmpArchive: string;
let tmpCache: string;
let previousDataDir: string | undefined;
let previousCacheDir: string | undefined;

beforeEach(async () => {
  previousDataDir = process.env.STAQAN_YT_DATA_DIR;
  previousCacheDir = process.env.STAQAN_YT_CACHE_DIR;
  tmpArchive = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-primary-archive-'));
  tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-primary-cache-'));
  process.env.STAQAN_YT_DATA_DIR = tmpArchive;
  process.env.STAQAN_YT_CACHE_DIR = tmpCache;
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.STAQAN_YT_DATA_DIR;
  else process.env.STAQAN_YT_DATA_DIR = previousDataDir;
  if (previousCacheDir === undefined) delete process.env.STAQAN_YT_CACHE_DIR;
  else process.env.STAQAN_YT_CACHE_DIR = previousCacheDir;
  await fs.rm(tmpArchive, { recursive: true, force: true });
  await fs.rm(tmpCache, { recursive: true, force: true });
});

const indexPath = () => path.join(tmpArchive, CHANNEL, 'reports', 'cache-index.json');

function metaFor(over: Partial<ReportMetadata> & { reportId: string }): ReportMetadata {
  return {
    reportTypeId: TYPE,
    channelId: CHANNEL,
    jobId: 'job-1',
    startTime: '2026-03-01T08:00:00Z',
    endTime: '2026-03-02T08:00:00Z',
    createTime: '2026-03-03T00:00:00Z',
    startTimeActual: '20260301',
    endTimeActual: '20260301',
    downloadedAt: '2026-03-03T01:00:00Z',
    expiresAt: '2026-05-01T00:00:00Z',
    downloadUrl: 'https://example.invalid/report',
    columns: ['date', 'channel_id', 'video_id', 'views'],
    isComplete: true,
    fileSize: 100,
    row_count: 1,
    ...over,
  } as ReportMetadata;
}

function csvFor(value: string): string {
  return ['date,channel_id,video_id,views', `20260301,${CHANNEL},vid1,${value}`].join('\n');
}

async function captureWarnings(fn: () => Promise<unknown>): Promise<string> {
  const written: string[] = [];
  const orig = console.warn;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  console.warn = (...args: any[]) => { written.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.warn = orig;
  }
  return written.join('\n');
}

async function writeMirror(entries: CacheIndexEntry[]): Promise<void> {
  await fs.mkdir(path.dirname(indexPath()), { recursive: true });
  const index: CacheIndex = {
    version: '2.0',
    lastUpdated: '2026-03-03T00:00:00Z',
    entries,
  };
  await fs.writeFile(indexPath(), JSON.stringify(index, null, 2), 'utf-8');
}

async function readMirror(): Promise<CacheIndex> {
  return JSON.parse(await fs.readFile(indexPath(), 'utf-8')) as CacheIndex;
}

function dbRows(sql: string, params: unknown[] = []): Record<string, unknown>[] {
  const db = new Database(getCacheDbPath(CHANNEL), { readonly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

async function seedBuiltCache(): Promise<CacheIndexEntry> {
  const meta = metaFor({ reportId: 'db-report' });
  await saveReportToCache(CHANNEL, meta.reportId, TYPE, csvFor('10'), meta);
  await rebuildCacheDb(CHANNEL);
  return (await readMirror()).entries[0];
}

describe('SQLite-primary cache index', () => {
  it('converts analytics_reports rows into entries instead of trusting the mirror', async () => {
    const original = await seedBuiltCache();
    const mirrorOnly: CacheIndexEntry = { ...original, reportId: 'mirror-only', fileSize: 999 };
    await writeMirror([original, mirrorOnly]);

    let index: CacheIndex | null = null;
    const warnings = await captureWarnings(async () => {
      index = await loadCacheIndex(CHANNEL);
    });

    expect(warnings).toBe('');
    expect(index!.entries.map((e) => e.reportId)).toEqual(['db-report']);
    // Every SQLite-backed field survives, including fileSize from the mirror.
    expect(index!.entries[0]).toEqual(original);
  });

  it('falls back to the JSON index, silently, when no SQLite cache exists', async () => {
    const entry: CacheIndexEntry = {
      reportId: 'json-report', reportTypeId: TYPE, channelId: CHANNEL,
      startTime: '2026-03-01', endTime: '2026-03-02',
      downloadedAt: '2026-03-03T00:00:00Z', expiresAt: '2026-05-01T00:00:00Z',
      fileSize: 42,
    };
    await writeMirror([entry]);

    const warnings = await captureWarnings(() => loadCacheIndex(CHANNEL));
    expect(warnings).toBe('');
    expect((await loadCacheIndex(CHANNEL)).entries).toEqual([entry]);
  });

  it('warns and uses the JSON index when the SQLite schema is stale', async () => {
    await seedBuiltCache();
    const mirrorEntry: CacheIndexEntry = {
      reportId: 'mirror-report', reportTypeId: TYPE, channelId: CHANNEL,
      startTime: '2026-03-01', endTime: '2026-03-02',
      downloadedAt: '2026-03-03T00:00:00Z', expiresAt: '2026-05-01T00:00:00Z',
      fileSize: 7,
    };
    await writeMirror([mirrorEntry]);

    const db = new Database(getCacheDbPath(CHANNEL));
    db.prepare("UPDATE meta SET value = '0' WHERE key = 'schema_version'").run();
    db.close();

    let index: CacheIndex | null = null;
    const warnings = await captureWarnings(async () => {
      index = await loadCacheIndex(CHANNEL);
    });
    expect(warnings).toContain('stale');
    expect(warnings).toContain('To rebuild');
    expect(index!.entries).toEqual([mirrorEntry]);
  });

  it('warns and uses the JSON index when the SQLite cache is corrupt', async () => {
    await seedBuiltCache();
    const mirrorEntry: CacheIndexEntry = {
      reportId: 'mirror-report', reportTypeId: TYPE, channelId: CHANNEL,
      startTime: '2026-03-01', endTime: '2026-03-02',
      downloadedAt: '2026-03-03T00:00:00Z', expiresAt: '2026-05-01T00:00:00Z',
      fileSize: 7,
    };
    await writeMirror([mirrorEntry]);
    await fs.writeFile(getCacheDbPath(CHANNEL), 'not a sqlite database', 'utf-8');

    let index: CacheIndex | null = null;
    const warnings = await captureWarnings(async () => {
      index = await loadCacheIndex(CHANNEL);
    });
    expect(warnings).toContain('unreadable');
    expect(warnings).toContain('To rebuild');
    expect(index!.entries).toEqual([mirrorEntry]);
  });

  it('writes the downgrade mirror and updates SQLite when a report is saved', async () => {
    await seedBuiltCache();
    await fs.rm(indexPath());

    const added: CacheIndexEntry = {
      reportId: 'new-report', reportTypeId: TYPE, channelId: CHANNEL,
      startTime: '2026-03-02T08:00:00Z', endTime: '2026-03-03T08:00:00Z',
      createTime: '2026-03-04T00:00:00Z',
      downloadedAt: '2026-03-04T01:00:00Z', expiresAt: '2026-05-02T00:00:00Z',
      fileSize: 55, row_count: 1,
    };
    const dir = path.join(tmpArchive, CHANNEL, 'reports', TYPE);
    await fs.writeFile(path.join(dir, 'new-report.csv'), csvFor('11'), 'utf-8');
    await fs.writeFile(
      path.join(dir, 'new-report.metadata.json'),
      JSON.stringify(metaFor({
        reportId: 'new-report',
        startTime: added.startTime,
        endTime: added.endTime,
        createTime: added.createTime,
        downloadedAt: added.downloadedAt,
        expiresAt: added.expiresAt,
        fileSize: added.fileSize,
        row_count: added.row_count,
      })),
      'utf-8'
    );

    await addCacheEntry(CHANNEL, added);

    const mirror = await readMirror();
    expect(mirror.entries.map((e) => e.reportId).sort()).toEqual(['db-report', 'new-report']);
    expect((await loadCacheIndex(CHANNEL)).entries.map((e) => e.reportId).sort())
      .toEqual(['db-report', 'new-report']);
    expect(dbRows('SELECT report_id FROM analytics_reports ORDER BY report_id').map(r => r.report_id))
      .toEqual(['db-report', 'new-report']);
    expect(dbRows('SELECT report_id FROM analytics_rows WHERE report_id = ?', ['new-report'])).toHaveLength(1);
  });

  it('removes an entry from both the mirror and the SQLite index', async () => {
    await seedBuiltCache();
    await removeCacheEntry(CHANNEL, 'db-report');

    expect((await readMirror()).entries).toEqual([]);
    expect((await loadCacheIndex(CHANNEL)).entries).toEqual([]);
    expect(dbRows('SELECT report_id FROM analytics_reports')).toEqual([]);
  });

  it('refuses path-traversal components when syncing the SQLite index', async () => {
    await seedBuiltCache();
    const base = (await readMirror()).entries[0];

    const warnings = await captureWarnings(async () => {
      await syncCacheDbIndexEntries(CHANNEL, [
        { ...base, reportId: '../evil' },
        { ...base, reportId: 'evil', reportTypeId: '../../etc' },
        { ...base, reportId: 'abs', reportTypeId: '/tmp' },
      ]);
    });

    expect(warnings).toContain('unsafe path component');
    expect(dbRows('SELECT report_id FROM analytics_reports ORDER BY report_id').map(r => r.report_id))
      .toEqual(['db-report']);
    expect(dbRows('SELECT report_id FROM analytics_rows ORDER BY report_id').map(r => r.report_id))
      .toEqual(['db-report']);
  });
});
