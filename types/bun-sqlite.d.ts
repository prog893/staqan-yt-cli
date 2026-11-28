/**
 * Minimal ambient declaration for the part of `bun:sqlite` used here.
 *
 * The CLI ships as a `bun build --compile` binary, where `bun:sqlite` is
 * built in. `tsc` only loads `@types/node` (tsconfig `types`), so without
 * this declaration the import fails type-check even though runtime provides
 * it. Keeping the surface small avoids depending on Bun's full type package.
 */
declare module 'bun:sqlite' {
  export interface Statement {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  }
  export class Database {
    constructor(path: string, options?: { create?: boolean; readonly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): Statement;
    transaction<T extends (...args: never[]) => unknown>(fn: T): T;
    close(): void;
  }
}
