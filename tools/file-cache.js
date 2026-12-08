// A small JSON file cache for background jobs (Deno). Keys become file names.
export function fileCache(dir) {
  const base = new URL(dir.endsWith('/') ? dir : dir + '/', `file://${Deno.cwd()}/`);
  const file = key => new URL(`${key.replace(/[^a-z0-9-]/gi, '_')}.json`, base);
  return {
    async get(key) {
      try { return JSON.parse(await Deno.readTextFile(file(key))); } catch { return null; }
    },
    async set(key, value) {
      await Deno.mkdir(base, { recursive: true });
      await Deno.writeTextFile(file(key), JSON.stringify(value));
    },
    // Deletes entries written more than maxAgeMs ago, and files that can't be read. Nothing
    // reads them again, and the folder is saved and restored whole between runs. Returns how
    // many went.
    async prune(maxAgeMs) {
      let gone = 0;
      let names = [];
      try { for await (const e of Deno.readDir(base)) if (e.isFile && e.name.endsWith('.json')) names.push(e.name); } catch { return 0; }
      for (const name of names) {
        const path = new URL(name, base);
        let at = 0;
        try { at = Number(JSON.parse(await Deno.readTextFile(path)).at) || 0; } catch { /* unreadable: goes */ }
        if (Date.now() - at > maxAgeMs) { await Deno.remove(path).catch(() => {}); gone++; }
      }
      return gone;
    },
  };
}
