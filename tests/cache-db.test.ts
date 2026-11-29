import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Database } from 'bun:sqlite';
import {
  rebuildCacheDb,
  getCacheDbStats,
  deleteCacheDb,
  getCacheDbPath,
  CACHE_SCHEMA_VERSION,
} from '../lib/cache-db';
import type { ReportMetadata } from '../types';

const CHANNEL = 'UCanalyticstest00000000';
const TYPE = 'channel_reach_basic_a1';

let tmpArchive: string;
let tmpCache: string;
let previousDataDir: string | undefined;
let previousCacheDir: string | undefined;

beforeEach(async () => {
  previousDataDir = process.env.STAQAN_YT_DATA_DIR;
  previousCacheDir = process.env.STAQAN_YT_CACHE_DIR;
  tmpArchive = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-archive-test-'));
  tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-cache-test-'));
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

function metaFor(over: Partial<ReportMetadata> & { reportId: string }): ReportMetadata {
  return {
    reportTypeId: TYPE,
    channelId: CHANNEL,
    jobId: 'job-1',
    startTime: '2026-03-01T08:00:00Z',
    endTime: '2026-03-02T08:00:00Z',
    startTimeActual: '20260301',
    endTimeActual: '20260301',
    downloadedAt: '2026-03-03T00:00:00Z',
    expiresAt: '2026-05-01T00:00:00Z',
    downloadUrl: 'https://example.invalid/report',
    columns: ['date', 'channel_id', 'video_id', 'views'],
    isComplete: true,
    fileSize: 100,
    row_count: 2,
    ...over,
  } as ReportMetadata;
}

async function writeReport(
  m: ReportMetadata,
  rows: string[],
  opts?: { skipCsv?: boolean; damagedMeta?: boolean }
): Promise<void> {
  const dir = path.join(tmpArchive, CHANNEL, 'reports', m.reportTypeId);
  await fs.mkdir(dir, { recursive: true });
  const csv = ['date,channel_id,video_id,views', ...rows].join('\n');
  if (!opts?.skipCsv) await fs.writeFile(path.join(dir, `${m.reportId}.csv`), csv, 'utf-8');
  const body = opts?.damagedMeta ? 'not json{' : JSON.stringify(m);
  await fs.writeFile(path.join(dir, `${m.reportId}.metadata.json`), body, 'utf-8');
}

function openStatsDb(): Database {
  return new Database(getCacheDbPath(CHANNEL), { readonly: true });
}

describe('per-channel SQLite cache', () => {
  it('lives under the cache root, never inside the report archive', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    const stats = await rebuildCacheDb(CHANNEL);
    const inCacheRoot = path.join(tmpCache, CHANNEL, 'cache.sqlite');
    expect(stats.path).toBe(inCacheRoot);
    expect(await fs.stat(inCacheRoot)).toBeTruthy();
  });

  it('reports no cache before a build', async () => {
    expect(await getCacheDbStats(CHANNEL)).toBeNull();
  });

  it('builds an empty cache when the channel has no reports directory yet', async () => {
    // First-run state: no archive directory exists. Rebuild must treat ENOENT
    // as an empty archive, not fail with a raw filesystem error.
    await expect(fs.stat(path.join(tmpArchive, CHANNEL, 'reports'))).rejects.toThrow();

    const stats = await rebuildCacheDb(CHANNEL);
    expect(stats.reports).toBe(0);
    expect(stats.rows).toBe(0);
    expect(stats.current).toBe(true);
  });

  it('builds a cache from archived reports with full fields and stats', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [
      `20260301,${CHANNEL},vid1,10`,
      `20260302,${CHANNEL},vid2,20`,
    ]);

    const stats = await rebuildCacheDb(CHANNEL);
    expect(stats.reports).toBe(1);
    expect(stats.rows).toBe(2);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.builtAt).toBeTruthy();
    expect(stats.current).toBe(true);

    const db = openStatsDb();
    try {
      const fields = db.prepare('SELECT fields FROM analytics_rows ORDER BY date').all() as { fields: string }[];
      expect(fields.map(f => JSON.parse(f.fields).views)).toEqual(['10', '20']);
      expect(JSON.parse(fields[0].fields).video_id).toBe('vid1');
    } finally {
      db.close();
    }
  });

  it('marks only the newest reissue current, so aggregations do not double-count', async () => {
    const window = { startTime: '2026-03-01T08:00:00Z', endTime: '2026-03-02T08:00:00Z' };
    await writeReport(metaFor({ reportId: 'old', ...window, createTime: '2026-03-03T00:00:00Z' }), [
      `20260301,${CHANNEL},vid1,5`,
    ]);
    await writeReport(metaFor({ reportId: 'new', ...window, createTime: '2026-03-05T00:00:00Z' }), [
      `20260301,${CHANNEL},vid1,9`,
    ]);

    await rebuildCacheDb(CHANNEL);
    const db = openStatsDb();
    try {
      expect((db.prepare('SELECT COUNT(*) n FROM analytics_reports').get() as { n: number }).n).toBe(2);
      const current = db.prepare('SELECT report_id FROM analytics_rows_current').all() as { report_id: string }[];
      expect(current.map(r => r.report_id)).toEqual(['new']);
      const views = (db.prepare("SELECT json_extract(fields, '$.views') v FROM analytics_rows_current").get() as { v: string }).v;
      expect(views).toBe('9');
    } finally {
      db.close();
    }
  });

  it('skips incomplete and damaged reports but keeps valid ones', async () => {
    await writeReport(metaFor({ reportId: 'good' }), [`20260301,${CHANNEL},vid1,1`]);
    await writeReport(metaFor({ reportId: 'incomplete', isComplete: false }), [`20260301,${CHANNEL},vid2,2`]);
    await writeReport(metaFor({ reportId: 'damaged' }), [`20260301,${CHANNEL},vid3,3`], { damagedMeta: true });
    await writeReport(metaFor({ reportId: 'orphan' }), [], { skipCsv: true });

    const stats = await rebuildCacheDb(CHANNEL);
    expect(stats.reports).toBe(1);
    expect(stats.rows).toBe(1);
  });

  it('rebuild is idempotent and replaces prior contents', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildCacheDb(CHANNEL);

    await writeReport(metaFor({ reportId: 'r2' }), [`20260302,${CHANNEL},vid2,2`]);
    const stats = await rebuildCacheDb(CHANNEL);

    expect(stats.reports).toBe(2);
    const db = openStatsDb();
    try {
      expect((db.prepare('SELECT COUNT(*) n FROM analytics_rows').get() as { n: number }).n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('clear removes the cache but leaves the report archive intact', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildCacheDb(CHANNEL);

    expect(await deleteCacheDb(CHANNEL)).toBe(true);
    expect(await getCacheDbStats(CHANNEL)).toBeNull();
    const csvPath = path.join(tmpArchive, CHANNEL, 'reports', TYPE, 'r1.csv');
    expect(await fs.stat(csvPath)).toBeTruthy();
  });

  it('reports an old schema as not current; rebuild upgrades without migration', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildCacheDb(CHANNEL);

    const db = new Database(getCacheDbPath(CHANNEL));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run('0');
    db.close();

    const stats = await getCacheDbStats(CHANNEL);
    expect(stats).not.toBeNull();
    expect(stats!.current).toBe(false);
    expect(stats!.schemaVersion).toBe('0');

    const rebuilt = await rebuildCacheDb(CHANNEL);
    expect(rebuilt.current).toBe(true);
    expect(rebuilt.schemaVersion).toBe(CACHE_SCHEMA_VERSION);
  });

  it('skips a sidecar with a malformed createTime while keeping valid reports', async () => {
    await writeReport(metaFor({ reportId: 'good' }), [`20260301,${CHANNEL},vid1,1`]);
    await writeReport(
      metaFor({ reportId: 'bad-create-time', createTime: {} as unknown as string }),
      [`20260301,${CHANNEL},vid2,2`]
    );

    const stats = await rebuildCacheDb(CHANNEL);
    expect(stats.reports).toBe(1);
    expect(stats.rows).toBe(1);
    const db = openStatsDb();
    try {
      expect((db.prepare('SELECT report_id FROM analytics_reports').all() as { report_id: string }[]))
        .toEqual([{ report_id: 'good' }]);
    } finally {
      db.close();
    }
  });

  it('skips a reissue with a string isComplete so it cannot become the newest row', async () => {
    // CodeRabbit finding: isComplete: "false" bypasses the `=== false`
    // rejection. A malformed newer reissue must not displace a valid older
    // report in analytics_rows_current.
    const window = { startTime: '2026-03-01T08:00:00Z', endTime: '2026-03-02T08:00:00Z' };
    await writeReport(metaFor({ reportId: 'older', ...window, createTime: '2026-03-03T00:00:00Z' }), [
      `20260301,${CHANNEL},vid1,5`,
    ]);
    await writeReport(metaFor({
      reportId: 'malformed-newer', ...window,
      createTime: '2026-03-05T00:00:00Z', isComplete: 'false' as unknown as boolean,
    }), [`20260301,${CHANNEL},vid1,9`]);

    const stats = await rebuildCacheDb(CHANNEL);
    expect(stats.reports).toBe(1);
    const db = openStatsDb();
    try {
      const current = db.prepare('SELECT report_id FROM analytics_rows_current').all() as { report_id: string }[];
      expect(current.map(r => r.report_id)).toEqual(['older']);
    } finally {
      db.close();
    }
  });

  it('propagates archive read errors instead of publishing a partial cache', async () => {
    await writeReport(metaFor({ reportId: 'good' }), [`20260301,${CHANNEL},vid1,1`]);
    const dir = path.join(tmpArchive, CHANNEL, 'reports', TYPE);
    await fs.writeFile(
      path.join(dir, 'blocked.metadata.json'),
      JSON.stringify(metaFor({ reportId: 'blocked' })),
      'utf-8'
    );
    // A directory where the CSV should be makes readFile fail with EISDIR.
    await fs.mkdir(path.join(dir, 'blocked.csv'));

    await expect(rebuildCacheDb(CHANNEL)).rejects.toThrow(/cannot read/);
    await expect(fs.stat(getCacheDbPath(CHANNEL))).rejects.toThrow();
  });

  it('raises on a corrupted cache instead of silently rebuilding or falling back', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildCacheDb(CHANNEL);

    await fs.writeFile(getCacheDbPath(CHANNEL), 'not a sqlite database', 'utf-8');

    await expect(getCacheDbStats(CHANNEL)).rejects.toThrow(/corrupted/);
    // The broken file must still be there — no move, no overwrite without permission.
    expect(await fs.stat(getCacheDbPath(CHANNEL))).toBeTruthy();
  });
});
