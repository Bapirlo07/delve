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
  };
}
