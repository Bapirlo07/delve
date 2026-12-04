// The example dataset (examples/approved-questions.json) imports cleanly through the admin
// dataset import, so it doubles as a template for new datasets.
import { assertEquals } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { handleAdmin } from '../engine/admin-api.js';

Deno.test('the example dataset imports with every question and answer', async () => {
  const data = JSON.parse(await Deno.readTextFile(new URL('../examples/approved-questions.json', import.meta.url)));
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const r = await handleAdmin(db, admin, { action: 'importDataset', questions: data, reference: 'examples/approved-questions.json' });
  assertEquals(r.status, 200);
  assertEquals(r.body.result.failed, []);
  assertEquals(r.body.result.created.length, data.length);
  const { rows: [n] } = await db.query('select count(*)::int as n from accepted_answers');
  assertEquals(n.n, data.reduce((a, q) => a + q.answers.length, 0));
});
