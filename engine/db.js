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

// Wraps a database so every query and transaction runs with a statement time limit, set inside
// the transaction itself (`set local`). Connection-level settings would be simpler, but
// Supabase's connection pooler can refuse them. A single query becomes a short transaction.
export function withStatementTimeout(db, timeout = '15s') {
  if (!/^\d+(ms|s|min)$/.test(timeout)) throw new Error(`Bad statement timeout "${timeout}"`);
  const set = `set local statement_timeout = '${timeout}'`;
  return {
    ...db,
    query: (text, params) => db.transaction(async tx => {
      await tx.query(set);
      return tx.query(text, params);
    }),
    transaction: fn => db.transaction(async tx => {
      await tx.query(set);
      return fn(tx);
    }),
  };
}
