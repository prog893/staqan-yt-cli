/**
 * Read-only SQL surface over the per-channel cache.
 *
 * This is the agent-facing consumer for the SQLite cache built in #211. It is
 * deliberately narrow: one channel, one statement, SELECT/WITH only, hard row
 * and result caps. There are two independent layers of protection, because
 * neither alone is enough:
 *
 *  1. Structural validation (tokenize the SQL, reject anything that is not a
 *     single read-only statement). Necessary because bun:sqlite's prepare()
 *     silently ignores everything after the first semicolon, so a prefix or
 *     regex check can be fooled by `SELECT 1; INSERT ...`.
 *  2. A read-only SQLite connection, which makes writes, ATTACH and PRAGMA
 *     assignments fail at the engine level even if validation missed them.
 *
 * No cache is created here. A missing, stale or corrupt cache is reported with
 * the rebuild command rather than silently built by a query.
 */

import type { Database } from 'bun:sqlite';
import { getCacheDbStats, openCacheDbReadOnly } from './cache-db';

export const QUERY_MAX_SQL_CHARS = 8_000;
export const QUERY_MAX_PARAMS = 50;
export const QUERY_MAX_PARAM_STRING_CHARS = 1_000;
export const QUERY_DEFAULT_LIMIT = 100;
export const QUERY_MAX_LIMIT = 1_000;
export const QUERY_MAX_RESULT_BYTES = 1024 * 1024;

/** YouTube channel IDs are exactly UC + 22 URL-safe characters. */
const CHANNEL_ID_RE = /^UC[a-zA-Z0-9_-]{22}$/;

/** Statement-level verbs that can change data, schema or connection state. */
const FORBIDDEN_WORDS = new Set([
  'ATTACH', 'DETACH', 'PRAGMA', 'CREATE', 'INSERT', 'UPDATE', 'DELETE',
  'DROP', 'ALTER', 'REPLACE', 'TRIGGER', 'VACUUM', 'REINDEX', 'ANALYZE',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'GRANT', 'REVOKE',
  'RECURSIVE', 'EXECUTE', 'DECLARE', 'CALL', 'COPY',
]);

/**
 * Functions that read or write host files, load native code, or otherwise
 * escape the cache. A read-only connection does not stop `readfile()` and
 * Bun's `writefile()`, so they must be rejected by name.
 */
const FORBIDDEN_FUNCTIONS = new Set([
  'LOAD_EXTENSION', 'READFILE', 'WRITEFILE', 'EVAL', 'EXEC', 'SYSTEM',
  'SHELL', 'FTS3_TOKENIZER', 'EDIT', 'SLEEP',
]);

/**
 * Read-only scalar/aggregate functions we explicitly allow. Everything else
 * is rejected as unknown: a denylist alone cannot cover extension functions,
 * and a read-only connection does not constrain what a function may do.
 */
const ALLOWED_FUNCTIONS = new Set([
  'ABS', 'COALESCE', 'COUNT', 'DATE', 'DATETIME', 'GROUP_CONCAT', 'HEX',
  'IFNULL', 'JULIANDAY', 'LENGTH', 'LOWER', 'LTRIM', 'MAX', 'MIN', 'NULLIF',
  'ROUND', 'RTRIM', 'SUBSTR', 'SUM', 'TRIM', 'TYPEOF', 'UPPER',
  'JSON_EXTRACT', 'JSON_OBJECT', 'JSON_ARRAY', 'JSON_VALID',
  'JSON_EACH', 'JSON_TREE', 'JSON_TYPE', 'JSON_ARRAY_LENGTH',
  'AVG', 'TOTAL', 'CAST', 'PRINTF', 'REPLACE',
]);

/** DML/DDL clause keywords that must never appear inside a WITH query. */
const MODIFYING_WORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'DROP', 'ALTER',
  'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX',
]);

/**
 * Clause keywords that are legitimately followed by `(` but are not function
 * calls (e.g. `WITH recent AS (SELECT ...)`). Without this, the function check
 * would mistake `AS (` for a call to an unknown function.
 */
const NON_FUNCTION_WORDS = new Set([
  'AS', 'IN', 'EXISTS', 'NOT', 'AND', 'OR', 'FROM', 'WHERE', 'WHEN',
  'THEN', 'ELSE', 'ON', 'BY', 'HAVING', 'SELECT', 'VALUES', 'IS', 'LIKE',
  'GLOB', 'REGEXP', 'MATCH', 'BETWEEN', 'CASE', 'FILTER', 'OVER', 'WITHIN',
]);

type TokenKind = 'word' | 'string' | 'quoted' | 'number' | 'param' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
  upper: string;
}

export class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

/**
 * Tokenize enough SQL to make the safety decisions. Strings, quoted
 * identifiers and comments are consumed as single units so that keywords
 * inside them (e.g. `WHERE note = 'DROP TABLE'`) are not mistaken for verbs.
 * Unterminated literals and comments are errors, not silently ignored tails.
 */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < sql.length) {
    const c = sql[i];

    if (/\s/.test(c)) {
      i++;
      continue;
    }

    if (c === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }

    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new QueryValidationError('Unterminated block comment');
      i = end + 2;
      continue;
    }

    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      const kind: TokenKind = c === "'" ? 'string' : 'quoted';
      let j = i + 1;
      let value = '';
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === close) {
          // Doubled quote is an escaped quote, except inside [brackets].
          if (sql[j + 1] === close && c !== '[') {
            value += close;
            j += 2;
            continue;
          }
          j++;
          closed = true;
          break;
        }
        value += sql[j];
        j++;
      }
      if (!closed) throw new QueryValidationError(`Unterminated ${kind === 'string' ? 'string literal' : 'quoted identifier'}`);
      tokens.push({ kind, text: value, upper: '' });
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      const text = sql.slice(i, j);
      tokens.push({ kind: 'word', text, upper: text.toUpperCase() });
      i = j;
      continue;
    }

    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[0-9.]/.test(sql[j])) j++;
      tokens.push({ kind: 'number', text: sql.slice(i, j), upper: '' });
      i = j;
      continue;
    }

    if (c === '?') {
      // Positional ? only. ?NNN and named params ($x, @x, :x) make binding
      // order ambiguous and are not part of this interface.
      if (sql[i + 1] !== undefined && /[A-Za-z0-9_]/.test(sql[i + 1])) {
        throw new QueryValidationError('Numbered/named parameters are not supported; use plain ? placeholders');
      }
      tokens.push({ kind: 'param', text: '?', upper: '' });
      i++;
      continue;
    }

    if (c === '$' || c === '@' || c === ':') {
      throw new QueryValidationError('Named parameters are not supported; use plain ? placeholders');
    }

    tokens.push({ kind: 'punct', text: c, upper: '' });
    i++;
  }

  return tokens;
}

interface ValidatedQuery {
  body: string;
  params: unknown[];
  limit: number;
}

function validateQuery(input: {
  sql: unknown;
  params?: unknown;
  limit?: unknown;
}): ValidatedQuery {
  if (typeof input.sql !== 'string') {
    throw new QueryValidationError('sql must be a string');
  }
  const sql = input.sql;
  if (sql.trim().length === 0) throw new QueryValidationError('sql must not be empty');
  if (sql.length > QUERY_MAX_SQL_CHARS) {
    throw new QueryValidationError(`sql is too long (max ${QUERY_MAX_SQL_CHARS} characters)`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(sql)) {
    throw new QueryValidationError('sql contains control characters');
  }

  const tokens = tokenize(sql);
  if (tokens.length === 0) throw new QueryValidationError('sql contains no query');

  // Exactly one statement; a trailing semicolon is allowed only at the very
  // end. This is what defeats `SELECT 1; INSERT ...`.
  const semis = tokens
    .map((t, idx) => (t.kind === 'punct' && t.text === ';' ? idx : -1))
    .filter(idx => idx >= 0);
  if (semis.length > 1 || (semis.length === 1 && semis[0] !== tokens.length - 1)) {
    throw new QueryValidationError('Only one statement is allowed; do not chain SQL with semicolons');
  }

  const first = tokens[0];
  if (first.kind !== 'word' || (first.upper !== 'SELECT' && first.upper !== 'WITH')) {
    throw new QueryValidationError('Only SELECT and WITH queries are allowed');
  }

  for (let idx = 0; idx < tokens.length; idx++) {
    const token = tokens[idx];
    if (token.kind === 'word') {
      if (FORBIDDEN_WORDS.has(token.upper)) {
        throw new QueryValidationError(`The keyword ${token.text} is not allowed in a read-only query`);
      }
      // A function is a word followed by an opening parenthesis. Check every
      // call, not just a known denylist: unknown functions are opaque and a
      // read-only connection does not stop ones with file/native side effects.
      const next = tokens[idx + 1];
      if (next && next.kind === 'punct' && next.text === '(') {
        if (FORBIDDEN_FUNCTIONS.has(token.upper)) {
          throw new QueryValidationError(`The function ${token.text}() is not allowed`);
        }
        if (!NON_FUNCTION_WORDS.has(token.upper) && !ALLOWED_FUNCTIONS.has(token.upper)) {
          throw new QueryValidationError(
            `Unknown function ${token.text}() is not allowed in a read-only query`
          );
        }
      }
    }
  }

  // A WITH clause can hold a data-modifying statement (e.g. WITH x AS (...) DELETE
  // FROM t). Every clause keyword in a WITH query must be a read-only one.
  if (first.upper === 'WITH') {
    for (let idx = 0; idx < tokens.length; idx++) {
      const token = tokens[idx];
      if (token.kind === 'word' && MODIFYING_WORDS.has(token.upper)) {
        throw new QueryValidationError(
          `The keyword ${token.text} is not allowed inside a WITH query`
        );
      }
    }
  }

  const params = input.params === undefined ? [] : input.params;
  if (!Array.isArray(params)) throw new QueryValidationError('params must be an array');
  if (params.length > QUERY_MAX_PARAMS) {
    throw new QueryValidationError(`Too many parameters (max ${QUERY_MAX_PARAMS})`);
  }
  for (const value of params) {
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new QueryValidationError('Numeric parameters must be finite');
      continue;
    }
    if (typeof value === 'string') {
      if (value.length > QUERY_MAX_PARAM_STRING_CHARS) {
        throw new QueryValidationError(`String parameters are limited to ${QUERY_MAX_PARAM_STRING_CHARS} characters`);
      }
      continue;
    }
    throw new QueryValidationError('Parameters must be strings, finite numbers, booleans or null');
  }

  const placeholders = tokens.filter(t => t.kind === 'param').length;
  if (placeholders !== params.length) {
    throw new QueryValidationError(
      `Expected ${placeholders} parameter(s) for the ? placeholders, received ${params.length}`
    );
  }

  let limit = QUERY_DEFAULT_LIMIT;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit)) {
      throw new QueryValidationError('limit must be an integer');
    }
    if (input.limit < 1 || input.limit > QUERY_MAX_LIMIT) {
      throw new QueryValidationError(`limit must be between 1 and ${QUERY_MAX_LIMIT}`);
    }
    limit = input.limit;
  }

  // Newlines around the body keep a trailing -- comment from swallowing the
  // closing paren of the wrapper. The outer LIMIT is the hard row cap even if
  // the caller supplied their own LIMIT inside the query.
  let body = sql.trim();
  if (body.endsWith(';')) body = body.slice(0, -1).trimEnd();
  return { body, params, limit };
}

export interface CacheQueryResult {
  channelId: string;
  rowCount: number;
  limit: number;
  rows: Array<Record<string, unknown>>;
}

export interface CacheQueryInput {
  /** A validated channel ID (UC + 22 chars). Resolve handles before calling. */
  channel: string;
  sql: string;
  params?: unknown[];
  limit?: number;
}

/**
 * Run one read-only query against a channel's cache.
 *
 * A missing or stale cache is an error: a query must not silently create or
 * replace a 30 MB file. The caller is told the exact command to run first.
 */
export async function queryCache(input: CacheQueryInput): Promise<CacheQueryResult> {
  const channelId = input.channel;
  if (typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) {
    throw new QueryValidationError('channel must be a YouTube channel ID (UC followed by 22 characters)');
  }

  const { body, params, limit } = validateQuery(input);

  const stats = await getCacheDbStats(channelId);
  if (!stats) {
    throw new Error(`No cache for ${channelId}. Build it first with: staqan-yt config cache status`);
  }
  if (!stats.current) {
    throw new Error(
      `Cache for ${channelId} uses schema ${stats.schemaVersion ?? 'unknown'} and cannot be queried. ` +
      `Rebuild it with: staqan-yt config cache rebuild`
    );
  }

  let db: Database | null = null;
  try {
    db = await openCacheDbReadOnly(stats.path);
    const wrapped = `SELECT * FROM (\n${body}\n) LIMIT ${limit}`;
    const statement = db.prepare(wrapped);
    const rows = statement.all(...(params as never[])) as Array<Record<string, unknown>>;
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    if (bytes > QUERY_MAX_RESULT_BYTES) {
      throw new QueryValidationError(
        `Result is too large (${bytes} bytes, max ${QUERY_MAX_RESULT_BYTES}). Narrow the query or lower the limit.`
      );
    }
    return { channelId, rowCount: rows.length, limit, rows };
  } finally {
    if (db) db.close();
  }
}
