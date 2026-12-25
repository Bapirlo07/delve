// Times what idle_in_transaction_session_timeout sees: a proxy between the driver and PostgreSQL,
// on a thread of its own, that notes for every wait inside a transaction how long it was from the
// server's "ready, in a transaction" to the client's next message. That is everything the client
// does in between: reading the reply, the engine's work on it, garbage collection, waiting for a
// processor. (Over a network the server also waits for the reply to arrive and the next message to
// come back; here that is next to nothing.)
//
//   const wire = await wireGaps(port);          connect to 127.0.0.1:wire.port instead
//   await wire.read()                           what it saw since last asked:
//     { gaps: [{ ms, next }], transactions }    next: the statement the wait ended with
//       transactions: [{ trips, statements }]   trips: times the client sent something and had to
//                                               wait for the server, from begin to commit
//   wire.close()

/* global self */
const inWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;

export async function wireGaps(port) {
  const worker = new Worker(import.meta.url, { type: 'module' });
  const reply = () => new Promise((ok, fail) => {
    worker.onmessage = e => ok(e.data);
    worker.onerror = e => { e.preventDefault(); fail(new Error(e.message)); };
  });
  let next = reply();
  worker.postMessage({ port });
  const at = await next;
  return {
    port: at.port,
    read() {
      next = reply();
      worker.postMessage('read');
      return next;
    },
    close: () => worker.terminate(),
  };
}

// The statement a client's message starts with: Q is a simple query, P a parse (its name first).
function statement(bytes) {
  if (bytes[0] !== 0x51 && bytes[0] !== 0x50) return null;
  const parts = new TextDecoder().decode(bytes.subarray(5)).split('\0');
  return (bytes[0] === 0x51 ? parts[0] : parts[1]).trim().replace(/\s+/g, ' ').slice(0, 60);
}

if (inWorker) {
  let gaps = [];
  let transactions = [];

  const serve = async (client, port) => {
    const server = await Deno.connect({ hostname: '127.0.0.1', port });
    client.setNoDelay(true);
    server.setNoDelay(true);
    let readyAt = 0; // when the server last said it was ready inside a transaction
    let replied = true; // the server has answered since the client last sent something
    let current = null; // the transaction under way
    const up = async () => {
      const buffer = new Uint8Array(65536);
      for (let n; (n = await client.read(buffer)) !== null;) {
        const now = performance.now();
        const bytes = buffer.subarray(0, n);
        const next = statement(bytes);
        if (/^begin/i.test(next ?? '')) current = { trips: 0, statements: [] };
        if (current && next) current.statements.push(next);
        if (current && replied) current.trips++;
        replied = false;
        if (readyAt) gaps.push({ ms: now - readyAt, next });
        readyAt = 0;
        for (let sent = 0; sent < n;) sent += await server.write(bytes.subarray(sent));
      }
    };
    const down = async () => {
      const buffer = new Uint8Array(65536);
      let tail = new Uint8Array(0);
      for (let n; (n = await server.read(buffer)) !== null;) {
        const bytes = buffer.subarray(0, n);
        for (let sent = 0; sent < n;) sent += await client.write(bytes.subarray(sent));
        replied = true;
        // ReadyForQuery is the last thing the server sends before it waits: Z, a length of 5, and
        // I (idle), T (in a transaction) or E (in a failed one).
        const end = new Uint8Array([...tail, ...bytes.subarray(-6)]).slice(-6);
        tail = end;
        if (end.length === 6 && end[0] === 0x5a && end[4] === 5) {
          if (end[5] === 0x49) {
            if (current) transactions.push(current);
            current = null;
          } else readyAt = performance.now();
        }
      }
    };
    await Promise.race([up().catch(() => {}), down().catch(() => {})]);
    for (const c of [client, server]) try { c.close(); } catch { /* already closed */ }
  };

  self.onmessage = e => {
    if (e.data === 'read') {
      self.postMessage({ gaps, transactions });
      gaps = [];
      transactions = [];
      return;
    }
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    self.postMessage({ port: listener.addr.port });
    (async () => { for await (const c of listener) serve(c, e.data.port).catch(() => {}); })();
  };
}
