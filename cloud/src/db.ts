export type Arg = string | number | null
export type Query = [string, ...Arg[]]
export interface Db {
  rows<T>(sql: string, ...args: Arg[]): Promise<T[]>
  run(sql: string, ...args: Arg[]): Promise<number>
  batch(queries: Query[]): Promise<number[]>
}
export function d1Db(db: D1Database): Db {
  const prepare = ([sql, ...args]: Query) => db.prepare(sql).bind(...args)
  return {
    async rows<T>(sql: string, ...args: Arg[]) {
      return (await prepare([sql, ...args]).all<T>()).results
    },
    async run(sql, ...args) {
      return (await prepare([sql, ...args]).run()).meta.changes
    },
    async batch(queries) {
      return (await db.batch(queries.map(prepare))).map((r) => r.meta.changes)
    },
  }
}
// Accept a node:sqlite DatabaseSync so the Worker bundle has no Node imports.
export function sqliteDb(
  db: {
    exec(sql: string): void
    prepare(sql: string): {
      all(...args: Arg[]): unknown[]
      run(...args: Arg[]): { changes: number | bigint }
    }
  },
  migration: string,
): Db {
  db.exec(migration)
  const execute = ([sql, ...args]: Query) => Number(db.prepare(sql).run(...args).changes)
  return {
    async rows<T>(sql: string, ...args: Arg[]) {
      return db.prepare(sql).all(...args) as T[]
    },
    async run(sql, ...args) {
      return execute([sql, ...args])
    },
    async batch(queries) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const counts = queries.map(execute)
        db.exec('COMMIT')
        return counts
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}
