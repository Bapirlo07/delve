# Setting up the question engine

The game runs without any of this: it falls back to the built-in bank and the daily files. The steps below add the database that the question engine, Raid mode and the admin dashboard use.

## 1. Create a Supabase project

1. Sign up at https://supabase.com (the free plan is enough).
2. Create a new project. Save the database password somewhere safe.
3. In **Project Settings → API**, note the project URL, the `anon` key and the `service_role` key.

Free projects pause after a week without activity. The daily questions Action talks to the database every day once later milestones are in, which keeps it awake.

## 2. Create the tables

With the Supabase CLI (`npx supabase` works without installing it):

```bash
npx supabase login
npx supabase link --project-ref <your-project-ref>
npx supabase db push
```

This applies every file in `supabase/migrations/` in order.

## 3. Load the starting questions

`supabase/seed.sql` contains the 46 starting questions and their 4,000+ answers. Load it with `psql`, using the connection string from **Project Settings → Database**:

```bash
psql "<connection string>" -f supabase/seed.sql
```

Load it into a **new, empty** database, right after step 2. The file keeps the exact ids from when it was built, so it is a starting point, not an update: running it again later skips every row that already exists and adds nothing new. To bring new questions into a live database, use the import tools from Milestone 2 instead.

To rebuild the seed after editing `js/questions.js` or after new daily files arrive:

```bash
deno task seed
```

## 4. Make yourself an admin

Sign in to the game once (or create a user in **Authentication → Users**). Then in the **SQL Editor**:

```sql
update profiles set role = 'admin' where id = '<your user id>';
```

Only admins and editors can manage questions. Players can never change their own role; the database blocks it.

## Environment variables

| Name | Where it lives | Secret? | Used for |
|---|---|---|---|
| `SUPABASE_URL` | Game page, server functions | No | Where the game and functions reach the database |
| `SUPABASE_ANON_KEY` | Game page | No (designed to be public) | Anonymous and signed-in players. Row-level security limits what it can read. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase function secrets, GitHub Actions secrets | **Yes** | Server functions and background jobs. Bypasses row-level security, so it must never reach the browser. |
| `GEMINI_API_KEY` | GitHub Actions secrets, Supabase function secrets | **Yes** | AI question batches |
| `GEMINI_MODEL` | GitHub Actions variables (optional) | No | Pins a Gemini model. Without it, the newest stable Flash model is used. |

Set server secrets with `npx supabase secrets set NAME=value`, or in the dashboard under **Edge Functions → Secrets**. GitHub secrets go in the repository under **Settings → Secrets and variables → Actions**.

## Running the tests

Install Deno (https://deno.com), then:

```bash
deno task test
```

Each test starts a fresh in-memory Postgres (PGlite) and applies the real migrations, so no database server or Docker is needed.
