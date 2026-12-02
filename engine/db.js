// Adapts the postgres.js driver (https://github.com/porsager/postgres) to the small interface
// the engine uses: query(sql, params) -> { rows } and transaction(fn).
// PGlite (used in tests and local tools) already has this interface.

export function fromPostgresJs(sql) {
  const wrap = s => ({
    async query(text, params = []) {
      const result = await s.unsafe(text, params);
      return { rows: [...result], affectedRows: result.count };
    },
  });
  return {
    ...wrap(sql),
    transaction: fn => sql.begin(tx => fn(wrap(tx))),
    close: () => sql.end({ timeout: 5 }),
  };
}
