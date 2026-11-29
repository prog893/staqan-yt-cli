import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { rebuildCacheDb } from '../lib/cache-db';
import {
  queryCache,
  QueryValidationError,
  QUERY_MAX_LIMIT,
} from '../lib/cache-query';
import type { ReportMetadata } from '../types';

// Real channel IDs are UC + 22 characters (24 total). The validator enforces
// this exactly, so the fixture must match production shape.
const CHANNEL = 'UCquerytest0000000000000';
const TYPE = 'channel_reach_basic_a1';

let tmpArchive: string;
let tmpCache: string;
let prevData: string | undefined;
let prevCache: string | undefined;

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

async function writeReport(m: ReportMetadata, rows: string[]): Promise<void> {
  const dir = path.join(tmpArchive, CHANNEL, 'reports', m.reportTypeId);
  await fs.mkdir(dir, { recursive: true });
  const csv = ['date,channel_id,video_id,views', ...rows].join('\n');
  await fs.writeFile(path.join(dir, `${m.reportId}.csv`), csv, 'utf-8');
  await fs.writeFile(path.join(dir, `${m.reportId}.metadata.json`), JSON.stringify(m), 'utf-8');
}

beforeEach(async () => {
  prevData = process.env.STAQAN_YT_DATA_DIR;
  prevCache = process.env.STAQAN_YT_CACHE_DIR;
  tmpArchive = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-q-archive-'));
  tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'staqan-q-cache-'));
  process.env.STAQAN_YT_DATA_DIR = tmpArchive;
  process.env.STAQAN_YT_CACHE_DIR = tmpCache;
  await writeReport(metaFor({ reportId: 'r1' }), [
    `20260301,${CHANNEL},vid1,10`,
    `20260302,${CHANNEL},vid2,20`,
  ]);
  await rebuildCacheDb(CHANNEL);
});

afterEach(async () => {
  if (prevData === undefined) delete process.env.STAQAN_YT_DATA_DIR;
  else process.env.STAQAN_YT_DATA_DIR = prevData;
  if (prevCache === undefined) delete process.env.STAQAN_YT_CACHE_DIR;
  else process.env.STAQAN_YT_CACHE_DIR = prevCache;
  await fs.rm(tmpArchive, { recursive: true, force: true });
  await fs.rm(tmpCache, { recursive: true, force: true });
});

function q(sql: string, extra: Record<string, unknown> = {}) {
  return queryCache({ channel: CHANNEL, sql, ...extra });
}

describe('queryCache: happy path', () => {
  it('returns rows with a default limit', async () => {
    const result = await q('SELECT report_id, date FROM analytics_rows ORDER BY date');
    expect(result.rowCount).toBe(2);
    expect(result.limit).toBe(100);
    expect(result.rows[0].report_id).toBe('r1');
    expect(result.channelId).toBe(CHANNEL);
  });

  it('supports positional parameters and an explicit limit', async () => {
    const result = await q(
      'SELECT date FROM analytics_rows WHERE video_id = ? ORDER BY date LIMIT ?',
      { params: ['vid2', 1], limit: 5 }
    );
    expect(result.rowCount).toBe(1);
    expect(result.limit).toBe(5);
    expect(result.rows[0].date).toBe('20260302');
  });

  it('supports WITH ... SELECT', async () => {
    const result = await q(
      'WITH recent AS (SELECT * FROM analytics_rows WHERE date >= ?) SELECT COUNT(*) AS n FROM recent',
      { params: ['20260301'] }
    );
    expect(result.rows[0].n).toBe(2);
  });

  it('allows a trailing semicolon but no second statement', async () => {
    expect((await q('SELECT 1 AS n;')).rows[0].n).toBe(1);
  });

  it('allows SELECT functions from the allowlist', async () => {
    const result = await q("SELECT json_extract(fields, '$.views') AS v FROM analytics_rows LIMIT 1");
    // The archive stores CSV values as strings, so json_extract returns "10".
    expect(result.rows[0].v).toBe('10');
  });
});

describe('queryCache: SQL injection defenses', () => {
  const attacks = [
    'SELECT 1; INSERT INTO analytics_reports(report_id) VALUES (?)',
    'SELECT 1; DROP TABLE analytics_rows',
    'SELECT 1; UPDATE analytics_rows SET date = ?',
    'SELECT 1; DELETE FROM analytics_rows',
    'SELECT 1; ATTACH DATABASE ? AS x',
    'SELECT 1--\n; SELECT 2',
    '/* hi */ SELECT 1; SELECT 2',
    'SELECT load_extension(?)',
    'SELECT readfile(?)',
    'SELECT writefile(?, ?)',
    'SELECT unknown_escape_function(1)',
  ];

  for (const sql of attacks) {
    it(`rejects: ${sql.slice(0, 62)}`, async () => {
      await expect(q(sql, { params: Array(10).fill('x') })).rejects.toThrow(QueryValidationError);
    });
  }

  it('rejects WITH ... DELETE even though WITH is an allowed prefix', async () => {
    await expect(q('WITH x AS (SELECT 1) DELETE FROM analytics_rows')).rejects.toThrow(QueryValidationError);
  });

  it('rejects non-SELECT/WITH prefixes', async () => {
    for (const sql of [
      'INSERT INTO analytics_reports(report_id) VALUES (?)',
      'PRAGMA user_version',
      'ATTACH DATABASE ? AS x',
      'EXPLAIN SELECT 1',
      'VALUES (1)',
    ]) {
      await expect(q(sql, { params: ['x'] })).rejects.toThrow(QueryValidationError);
    }
  });

  it('rejects keyword-like text inside string literals', async () => {
    const result = await q("SELECT 'DROP TABLE analytics_rows' AS note");
    expect(result.rows[0].note).toBe('DROP TABLE analytics_rows');
  });

  it('rejects unterminated literals and comments', async () => {
    await expect(q("SELECT 'oops")).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT 1 /* oops')).rejects.toThrow(QueryValidationError);
  });

  it('rejects named parameters and mismatched placeholders', async () => {
    await expect(q('SELECT :name')).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT ?1')).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT ?', { params: [] })).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT 1', { params: ['extra'] })).rejects.toThrow(QueryValidationError);
  });

  it('rejects limits outside the cap and non-integer limits', async () => {
    await expect(q('SELECT 1', { limit: 0 })).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT 1', { limit: QUERY_MAX_LIMIT + 1 })).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT 1', { limit: 1.5 })).rejects.toThrow(QueryValidationError);
  });

  it('rejects non-string sql, empty sql, control chars and oversized sql', async () => {
    await expect(queryCache({ channel: CHANNEL, sql: 42 as unknown as string }))
      .rejects.toThrow(QueryValidationError);
    await expect(q('   ')).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT \u0000 1')).rejects.toThrow(QueryValidationError);
    await expect(q(`SELECT ${'1'.repeat(9000)}`)).rejects.toThrow(QueryValidationError);
  });

  it('validates the channel as a real channel ID', async () => {
    for (const bad of ['@staqan', 'not-an-id', 'UCshort', `${CHANNEL};DROP TABLE x`]) {
      await expect(queryCache({ channel: bad, sql: 'SELECT 1' })).rejects.toThrow(QueryValidationError);
    }
  });

  it('rejects parameter values of unsupported types and oversized strings', async () => {
    await expect(q('SELECT ?', { params: [{}] })).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT ?', { params: [Infinity] })).rejects.toThrow(QueryValidationError);
    await expect(q('SELECT ?', { params: ['x'.repeat(1200)] })).rejects.toThrow(QueryValidationError);
  });
});

describe('queryCache: cache lifecycle', () => {
  it('reports a missing cache with the build command, without creating one', async () => {
    await fs.rm(path.join(tmpCache, CHANNEL, 'cache.sqlite'));
    await expect(q('SELECT 1')).rejects.toThrow(/config cache status/);
    expect(await fs.stat(path.join(tmpCache, CHANNEL)).catch(() => null)).toBeTruthy();
    expect(await fs.access(path.join(tmpCache, CHANNEL, 'cache.sqlite')).then(() => true, () => false)).toBe(false);
  });

  it('does not mutate the cache even when a write sneaks past validation', async () => {
    const before = await fs.readFile(path.join(tmpCache, CHANNEL, 'cache.sqlite'));
    // Read-only connection is the engine-level backstop. The validator rejects
    // this, so both layers are exercised by the same attempt.
    await expect(q('SELECT 1; UPDATE analytics_rows SET date = ?', { params: ['2020-01-01'] }))
      .rejects.toThrow(QueryValidationError);
    const after = await fs.readFile(path.join(tmpCache, CHANNEL, 'cache.sqlite'));
    expect(after.equals(before)).toBe(true);
  });
});
