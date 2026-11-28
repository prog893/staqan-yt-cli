import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Database } from 'bun:sqlite';
import {
  rebuildAnalyticsDb,
  getAnalyticsDbStats,
  deleteAnalyticsDb,
  getAnalyticsDbPath,
} from '../lib/analytics-db';
import type { ReportMetadata } from '../types';

const CHANNEL = 'UCanalyticstest00000000';
const TYPE = 'channel_reach_basic_a1';

let tmpRoot: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
  previousDataDir = process.env.STAQAN_YT_DATA_DIR;
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-analytics-db-test-'));
  process.env.STAQAN_YT_DATA_DIR = tmpRoot;
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.STAQAN_YT_DATA_DIR;
  else process.env.STAQAN_YT_DATA_DIR = previousDataDir;
  await fs.rm(tmpRoot, { recursive: true, force: true });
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
  const dir = path.join(tmpRoot, CHANNEL, 'reports', m.reportTypeId);
  await fs.mkdir(dir, { recursive: true });
  const csv = ['date,channel_id,video_id,views', ...rows].join('\n');
  if (!opts?.skipCsv) await fs.writeFile(path.join(dir, `${m.reportId}.csv`), csv, 'utf-8');
  const body = opts?.damagedMeta ? 'not json{' : JSON.stringify(m);
  await fs.writeFile(path.join(dir, `${m.reportId}.metadata.json`), body, 'utf-8');
}

function openStatsDb(): Database {
  return new Database(getAnalyticsDbPath(CHANNEL), { readonly: true });
}

describe('derived analytics database', () => {
  it('reports no DB before a build', async () => {
    expect(await getAnalyticsDbStats(CHANNEL)).toBeNull();
  });

  it('builds a DB from CSVs with full fields and stats', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [
      `20260301,${CHANNEL},vid1,10`,
      `20260302,${CHANNEL},vid2,20`,
    ]);

    const stats = await rebuildAnalyticsDb(CHANNEL);
    expect(stats.reports).toBe(1);
    expect(stats.rows).toBe(2);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.builtAt).toBeTruthy();

    const db = openStatsDb();
    try {
      const fields = db.prepare('SELECT fields FROM rows ORDER BY date').all() as { fields: string }[];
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

    await rebuildAnalyticsDb(CHANNEL);
    const db = openStatsDb();
    try {
      expect((db.prepare('SELECT COUNT(*) n FROM reports').get() as { n: number }).n).toBe(2);
      const current = db.prepare('SELECT report_id FROM rows_current').all() as { report_id: string }[];
      expect(current.map(r => r.report_id)).toEqual(['new']);
      const views = (db.prepare("SELECT json_extract(fields, '$.views') v FROM rows_current").get() as { v: string }).v;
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

    const stats = await rebuildAnalyticsDb(CHANNEL);
    expect(stats.reports).toBe(1);
    expect(stats.rows).toBe(1);
  });

  it('rebuild is idempotent and replaces prior contents', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildAnalyticsDb(CHANNEL);

    await writeReport(metaFor({ reportId: 'r2' }), [`20260302,${CHANNEL},vid2,2`]);
    const stats = await rebuildAnalyticsDb(CHANNEL);

    expect(stats.reports).toBe(2);
    const db = openStatsDb();
    try {
      expect((db.prepare('SELECT COUNT(*) n FROM rows').get() as { n: number }).n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('delete removes the DB but leaves the CSV archive intact', async () => {
    await writeReport(metaFor({ reportId: 'r1' }), [`20260301,${CHANNEL},vid1,1`]);
    await rebuildAnalyticsDb(CHANNEL);

    expect(await deleteAnalyticsDb(CHANNEL)).toBe(true);
    expect(await getAnalyticsDbStats(CHANNEL)).toBeNull();
    const csvPath = path.join(tmpRoot, CHANNEL, 'reports', TYPE, 'r1.csv');
    expect(await fs.stat(csvPath)).toBeTruthy();
  });
});
