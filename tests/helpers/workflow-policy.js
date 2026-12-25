// What the GitHub Actions workflows may publish. The repository is public: anyone signed in to
// GitHub can download its artifacts and read its run logs, and GitHub Pages publishes every
// committed file. A readable question-bank backup must have no way out, so:
//
// - only the backup step of backup.yml runs the backup tool, and that workflow can't write to the
//   repository, Pages or releases;
// - the same holds for the full database backup (full-database-backup.yml): only its backup step
//   runs the full backup tool, with the database secret given to that step alone, the readable
//   archive kept in a private temporary folder removed whatever happens, and only its one
//   encrypted file uploaded;
// - the only things any workflow uploads are those two workflows' encrypted .age files;
// - every action a workflow uses is on a reviewed list, so nothing else can upload, deploy,
//   release or commit without this check being changed on purpose, and is pinned to a full commit,
//   with its version beside it;
// - nothing adds ignored files to git, and backups/ stays ignored;
// - the backup workflows read their key from a secret (masked in logs), mask every word of it that
//   could be part of a key, refuse a private key anywhere in it, and never trace their shell;
// - no workflow restores a backup, or runs pull requests' code with `pull_request_target`;
// - the safety checks run on every pull request (they are required before merging into main),
//   read-only and without secrets, and nothing in them can be skipped or have its failure ignored;
// - nothing pushes to the repository: every workflow sets its own permissions and none may write,
//   and the only credential that can write, the daily app's token, is made only in the publish and
//   merge steps of daily-questions.yml, which open and merge one pull request of day files;
// - the app's key is a secret of the daily-publish environment (which only main may use), and only
//   those two jobs name that environment, each checking first that it is still limited to main;
// - daily-questions.yml keeps the database and Gemini secrets in the step that builds the files
//   (and the database's in the read-only check of the day boundary after it), hands on only checked
//   day files, and merges only after its own check and the safety checks.
//
// policyProblems() lists every rule a set of workflows breaks. Each step is read from the parsed
// YAML, however it is written (`- id:`, `- if:`, `- name:` …), and every path of a step is checked.

import { parse } from '@std/yaml';

export const BACKUP_WORKFLOW = 'backup.yml';
export const BACKUP_UPLOAD = 'encrypted-backup/delve-content.json.age';
export const FULL_WORKFLOW = 'full-database-backup.yml';
export const FULL_UPLOAD = 'encrypted-full-backup/delve-full-database.tar.gz.age';
const FULL_SCHEDULE = [{ cron: '7 7 * * *' }];
export const CHECKS_WORKFLOW = 'backup-checks.yml';
// The name main's ruleset requires to pass: renaming the job would leave it waiting for ever.
export const CHECK_NAME = 'Backup safety checks';
// What the checks must run, each in full.
const CHECK_TESTS = ['tests/workflows.test.js', 'tests/restore-target.test.js', 'tests/backup.test.js', 'tests/daily-files.test.js', 'tests/daily-pr.test.js',
  'tests/full-database-backup.test.js'];
const DRILL = 'deno task backup-drill';
const FULL_DRILL = 'deno task full-backup-drill';
export const DAILY_WORKFLOW = 'daily-questions.yml';
const DAILY_JOBS = ['generate', 'publish', 'verify', 'merge', 'pages'];
// Makes the daily app's token: only in these jobs of the daily workflow, asking for exactly this.
const APP_TOKEN = 'actions/create-github-app-token';
const APP_TOKEN_JOBS = ['publish', 'merge'];
const APP_TOKEN_WITH = {
  'client-id': '${{ vars.DAILY_APP_CLIENT_ID }}',
  'private-key': '${{ secrets.DAILY_APP_PRIVATE_KEY }}',
  'permission-contents': 'write',
  'permission-pull-requests': 'write',
};
// The environment that holds the app's key; GitHub lets only main's runs use it.
const APP_ENVIRONMENT = 'daily-publish';
// What the token jobs' own workflow token may do: read, and read the environment's rules.
const APP_JOB_PERMISSIONS = { contents: 'read', actions: 'read' };
const DOWNLOAD = 'actions/download-artifact';
const DAILY_UPLOAD = { name: 'daily-files', path: '${{ runner.temp }}/daily-files/', 'retention-days': 1, 'if-no-files-found': 'error', overwrite: true };
// The generation step, exactly as it was before publishing went through pull requests.
const BUILD_RUN = [
  'if [ -n "$SUPABASE_DB_URL" ]; then',
  '  deno task schedule-daily $REBUILD',
  'else',
  '  node tools/generate-daily.mjs --days 2 $REBUILD',
  'fi',
].join('\n');
const BUILD_ENV = {
  SUPABASE_DB_URL: '${{ secrets.SUPABASE_DB_URL }}',
  GEMINI_API_KEY: '${{ secrets.GEMINI_API_KEY }}',
  GEMINI_MODEL: '${{ vars.GEMINI_MODEL }}',
  REBUILD: "${{ inputs.rebuild && '--force' || '' }}",
};
// The read-only check, after the build, that the live database's day starts at 00:00 UTC.
const BOUNDARY_RUN = 'deno run --allow-net --allow-read --allow-env tools/check-day-boundary.mjs';
const BOUNDARY_ENV = { SUPABASE_DB_URL: '${{ secrets.SUPABASE_DB_URL }}' };
const PUSH = /\bgit\b[^\n;&|]*\s(?:push|commit)\b/;

// Actions that publish nothing: they fetch the code or install tools.
const SAFE_ACTIONS = new Set(['actions/checkout', 'denoland/setup-deno', 'actions/setup-node']);
// Keeps files for later runs of this repository: allowed, but never in the backup workflow.
const CACHE = /^actions\/cache(?:\/(?:save|restore))?$/;
const UPLOAD = 'actions/upload-artifact';

// Anything that makes or opens a backup of the question bank.
const BACKUP_TOOL = /\bdeno\s+task\s+backup\b|tools\/backup\.mjs|engine\/backup\.js|\bcreateBackup\b|\bbackup-decrypt\b/;
// Anything that makes or opens a full database backup.
const FULL_TOOL = /\bdeno\s+task\s+full-(?:backup|restore)\b|tools\/full-database(?:-backup|-restore)?\.m?js|engine\/full-backup\.js|\b(?:makeFullBackup|restoreFullBackup)\b/;
// Ways a script could send a file off the runner.
const SENDS =
  /\bgit\s+(?:push|commit|add)\b|\bgh\s|\bcurl\b|\bwget\b|\bscp\b|\brsync\b|\bsftp\b|\bnc\s|\baws\s|\bgsutil\b|\brclone\b|GITHUB_STEP_SUMMARY|actions\/upload/;
// Shell output that could show a key.
const TRACING =
  /\bset\s+-[a-zA-Z]*x|\bbash\s+-[a-zA-Z]*x|\bxtrace\b|\bprintenv\b|\bdeclare\s+-p\b|\bexport\s+-p\b|^\s*env\s*$|\b(?:cat|head|tail|less|more|xxd|od)\b[^\n]*backup-recipients/m;
// `git add` that could pick up ignored, unexpected or backup files.
const WIDE_GIT_ADD = /\bgit\s+add\b[^\n;&|]*?(?:\s-[a-zA-Z]*[fA]\b|\s--force\b|\s--all\b|\s\.(?=\s|$)|\s\*|backups|\.age\b|delve-content)/m;

// An action pinned to a full commit, and how a pinned one names its release beside it.
const PINNED = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
function versionComments(name, text, add) {
  for (const line of text.split('\n')) {
    const m = /^\s*(?:-\s+)?uses:\s*([\w.\/-]+)@([0-9a-f]{40})(.*)$/.exec(line);
    if (m && !/^\s+#\s+v\d+\.\d+\.\d+\s*$/.test(m[3])) add(name, `pins ${m[1]} without its version beside it (# vX.Y.Z)`);
  }
}

const label = (step, i) => `step ${i + 1}${step.id ? ` (${step.id})` : step.name ? ` (${step.name})` : ''}`;
const pathsOf = step => String(step.with?.path ?? '').split('\n').map(p => p.trim()).filter(Boolean);

// files: [{ name, text }] for every workflow; gitignore: the text of .gitignore.
export function policyProblems(files, gitignore) {
  const problems = [];
  const add = (where, message) => problems.push(`${where}: ${message}`);

  for (const { name, text } of files) {
    let wf;
    try {
      wf = parse(text);
    } catch (e) {
      add(name, `isn't valid YAML (${String(e.message).split('\n')[0]})`);
      continue;
    }
    if (!wf || typeof wf !== 'object' || typeof wf.jobs !== 'object' || !wf.jobs) {
      add(name, 'has no jobs to check');
      continue;
    }
    const isBackup = name === BACKUP_WORKFLOW;
    const isFull = name === FULL_WORKFLOW;
    // The two workflows that make backups, and so hold a readable one for a while.
    const isEncrypted = isBackup || isFull;
    const isChecks = name === CHECKS_WORKFLOW;
    const isDaily = name === DAILY_WORKFLOW;
    const on = wf.on ?? wf[true];
    if (triggersOf(on).includes('pull_request_target')) {
      add(name, 'runs on pull_request_target, which gives pull requests\' code the secrets and write access');
    }
    if (/\bRESTORE_DB_URL\b/.test(text)) add(name, 'restores a backup (RESTORE_DB_URL); restores are only done by hand, into a scratch project');
    // Nothing pushes: the token GitHub gives a workflow can't write, and only the daily app's can.
    if (wf.permissions === undefined) add(name, 'must set its own `permissions` (read-only), not take the repository default');
    for (const scope of writesOf(wf.permissions)) add(name, `may write ${scope}; no workflow writes to the repository (the daily files go through the daily app's pull request)`);
    if (!isDaily && /\b(?:DAILY_APP_PRIVATE_KEY|DAILY_APP_CLIENT_ID)\b/.test(text)) add(name, 'uses the daily app; only daily-questions.yml may');
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      const where = `${name} › ${jobId}`;
      if (job?.uses) add(where, `calls another workflow (${job.uses}), which these checks can't see into`);
      if (job?.environment !== undefined && !(isDaily && APP_TOKEN_JOBS.includes(jobId))) {
        add(where, `uses an environment; only the publish and merge jobs of ${DAILY_WORKFLOW} may (${APP_ENVIRONMENT} holds the daily app's key)`);
      }
      for (const scope of writesOf(job?.permissions)) add(where, `may write ${scope}; no workflow writes to the repository (the daily files go through the daily app's pull request)`);
      for (const [i, step] of (job?.steps || []).entries()) {
        const at = `${where} › ${label(step, i)}`;
        if (step.uses) {
          const action = String(step.uses).split('@')[0];
          // A tag can be moved to other code, and most of these run beside the database address.
          if (!PINNED.test(String(step.uses))) add(at, `uses ${step.uses}; every action is pinned to a full commit`);
          if (action === 'actions/checkout' && step.with && ('token' in step.with || 'ssh-key' in step.with)) {
            add(at, 'checks out with its own credentials, which could push');
          }
          if (SAFE_ACTIONS.has(action)) {
            // publishes nothing
          } else if (CACHE.test(action)) {
            if (isEncrypted) add(at, `keeps files between runs (${action}); the backup workflows must keep nothing`);
          } else if (action === APP_TOKEN) {
            if (!isDaily || !APP_TOKEN_JOBS.includes(jobId)) add(at, `makes a token that can write (${action}); only the publish and merge jobs of ${DAILY_WORKFLOW} may`);
          } else if (action === DOWNLOAD) {
            if (!isDaily || jobId !== 'publish') add(at, `downloads an artifact; only the publish job of ${DAILY_WORKFLOW} may, for the day files`);
          } else if (action === UPLOAD && isDaily && jobId === 'generate') {
            // only the day files, checked in dailyProblems()
          } else if (action === UPLOAD) {
            if (!isEncrypted) add(at, `uploads an artifact; only ${BACKUP_WORKFLOW} and ${FULL_WORKFLOW} may upload, and only their encrypted backups`);
            const paths = pathsOf(step);
            if (!paths.length) add(at, 'uploads without a path');
            for (const p of paths) {
              if (!/^[\w./-]+\.age$/.test(p) || p.includes('..')) add(at, `uploads ${p}, which isn't a single encrypted (.age) file`);
            }
          } else {
            add(at, `uses ${step.uses}, which isn't on the reviewed list (anything that uploads, deploys, releases or commits needs review)`);
          }
        }
        const run = typeof step.run === 'string' ? step.run : '';
        if (BACKUP_TOOL.test(run) && !(isBackup && step.id === 'backup') && !(isChecks && run.trim() === DRILL)) {
          add(at, 'runs the backup tool; only the backup step of backup.yml may (and the checks, the drill)');
        }
        if (FULL_TOOL.test(run) && !(isFull && step.id === 'backup') && !(isChecks && run.trim() === FULL_DRILL)) {
          add(at, `runs the full database backup tool; only the backup step of ${FULL_WORKFLOW} may (and the checks, its drill)`);
        }
        if (WIDE_GIT_ADD.test(run)) add(at, 'adds files to git by force, all at once, or from backups/');
        if (PUSH.test(run)) add(at, 'commits or pushes with git; nothing may push (the daily files go through a pull request)');
        if (isEncrypted) {
          if (SENDS.test(run)) add(at, 'sends something off the runner; the backup workflow may only upload its encrypted file');
          if (TRACING.test(run) || (step.shell && TRACING.test(String(step.shell)))) add(at, 'traces or dumps the shell, which could print a key');
          if (step.shell) add(at, 'sets its own shell; the backup workflow uses the default (bash -e, no tracing)');
          if (step.env && step.id !== 'check' && JSON.stringify(step.env).includes('BACKUP_AGE_RECIPIENT')) add(at, 'reads the key outside the check');
        }
      }
    }
    if (!isBackup && !isChecks && !isDaily) versionComments(name, text, add);
    if (isBackup) backupProblems(wf, text, add);
    if (isFull) fullProblems(wf, text, add);
    if (isChecks) checksProblems(wf, text, add);
    if (isDaily) dailyProblems(wf, text, add);
  }

  if (!files.some(f => f.name === BACKUP_WORKFLOW)) problems.push(`${BACKUP_WORKFLOW} is missing`);
  if (!files.some(f => f.name === FULL_WORKFLOW)) problems.push(`${FULL_WORKFLOW} is missing; it makes the full database backup`);
  if (!files.some(f => f.name === DAILY_WORKFLOW)) problems.push(`${DAILY_WORKFLOW} is missing; it publishes the game's daily files`);
  if (!files.some(f => f.name === CHECKS_WORKFLOW)) problems.push(`${CHECKS_WORKFLOW} is missing; main requires its check before merging`);
  const ignore = gitignore.split('\n').map(l => l.trim());
  if (!ignore.includes('backups/')) problems.push('.gitignore: backups/ must be ignored (hand-made and decrypted backups go there)');
  if (ignore.some(l => /^!\/?backups/.test(l))) problems.push('.gitignore: part of backups/ is un-ignored');
  return problems;
}

const triggersOf = on => typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on || {});
// What a `permissions` value lets the workflow's token write.
const writesOf = p => typeof p === 'string' ? (/write/.test(p) ? [p] : []) : Object.entries(p || {}).filter(([, v]) => v !== 'read' && v !== 'none').map(([k]) => k);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const asList = v => Array.isArray(v) ? v : v === undefined ? [] : [v];

// The daily workflow's own shape. Generation keeps its secrets and can't write; only checked day
// files reach the publish job, which has no database or Gemini secrets; the app's token exists only
// for the steps that open and merge the pull request; and nothing merges until the commit has been
// checked independently and the safety checks have passed on it.
function dailyProblems(wf, text, add) {
  const name = DAILY_WORKFLOW;
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  for (const t of triggersOf(wf.on ?? wf[true])) {
    if (!['schedule', 'workflow_dispatch'].includes(t)) add(name, `runs on ${t}; it runs on its schedule or by hand only`);
  }
  if (!same(wf.permissions, { contents: 'read' })) add(name, 'needs exactly `permissions: contents: read`; the daily app makes the only changes');
  if (wf.env || wf.defaults) add(name, 'sets workflow-wide env or defaults');
  if (!same(Object.keys(wf.jobs), DAILY_JOBS)) add(name, `must have exactly the jobs ${DAILY_JOBS.join(', ')}`);
  for (const m of code.matchAll(/\bsecrets\b(?:\.([A-Za-z_]\w*))?/g)) {
    if (!['SUPABASE_DB_URL', 'GEMINI_API_KEY', 'DAILY_APP_PRIVATE_KEY'].includes(m[1])) add(name, `reads ${m[0]}; it needs only the database and Gemini secrets and the daily app's key`);
  }
  const count = re => (code.match(re) || []).length;
  if (count(/\bsecrets\.SUPABASE_DB_URL\b/g) !== 2 || count(/\bsecrets\.GEMINI_API_KEY\b/g) !== 1) {
    add(name, 'reads the database or Gemini secret other than in Build question files (and the database\'s in Check the day boundary)');
  }
  if (count(/\bsecrets\.DAILY_APP_PRIVATE_KEY\b/g) !== APP_TOKEN_JOBS.length) add(name, 'reads the daily app\'s key other than in the publish and merge jobs\' token steps');
  if (count(/\bsteps\.app\.outputs\.token\b/g) !== 2) add(name, 'hands the daily app\'s token to steps other than the one that publishes and the one that merges');

  const job = id => (wf.jobs[id] && typeof wf.jobs[id] === 'object' ? wf.jobs[id] : {});
  const steps = id => job(id).steps || [];
  const find = (id, test) => steps(id).findIndex(test);
  const runs = (s, tool) => typeof s.run === 'string' && s.run.includes(`tools/daily-pr.mjs ${tool}`);
  const isAction = (s, action) => String(s.uses || '').split('@')[0] === action;

  for (const [id, j] of Object.entries(wf.jobs)) {
    const where = `${name} › ${id}`;
    if (j?.['continue-on-error'] !== undefined) add(where, 'has continue-on-error, so a failure would let the run go on');
    if (j?.env || j?.defaults || j?.container || j?.services || j?.strategy) add(where, 'sets job env, defaults, a container, services or a matrix');
    for (const [i, s] of (j?.steps || []).entries()) {
      const at = `${where} › ${label(s, i)}`;
      const run = typeof s.run === 'string' ? s.run : '';
      const stepText = JSON.stringify(s);
      if (s.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(String(s.uses))) add(at, `uses ${s.uses}; actions here are pinned to a full commit`);
      if (s['continue-on-error'] !== undefined) add(at, 'has continue-on-error, so a failure would pass');
      if (s.shell) add(at, 'sets its own shell; the default stops at the first failure');
      if (isAction(s, 'actions/checkout') && !same(s.with, { 'persist-credentials': false })) {
        add(at, 'must check out only this commit with `persist-credentials: false`, leaving no token on the runner');
      }
      if (SENDS.test(run)) add(at, 'sends something off the runner or calls GitHub itself; only tools/daily-pr.mjs talks to GitHub');
      if (/\bdeno\s+run\b[^\n]*(?:\s-A\b|--allow-all\b)/.test(run)) add(at, 'runs with every permission; each step names what it may read, write and reach');
      const isBoundary = id === 'generate' && s.name === 'Check the day boundary' && String(s.run || '').trim() === BOUNDARY_RUN && same(s.env, BOUNDARY_ENV);
      if (/\bsecrets\.GEMINI_API_KEY\b/.test(stepText) && !(id === 'generate' && s.name === 'Build question files')) {
        add(at, 'reads the Gemini secret outside Build question files');
      }
      if (/\bsecrets\.SUPABASE_DB_URL\b/.test(stepText) && !(id === 'generate' && s.name === 'Build question files') && !isBoundary) {
        add(at, 'reads the database secret outside Build question files and the read-only Check the day boundary');
      }
      if (/\bsecrets\.DAILY_APP_PRIVATE_KEY\b/.test(stepText) && !(isAction(s, APP_TOKEN) && APP_TOKEN_JOBS.includes(id))) {
        add(at, 'reads the daily app\'s key outside the token steps');
      }
      if (isAction(s, APP_TOKEN) && !same(s.with, APP_TOKEN_WITH)) {
        add(at, 'must ask the daily app for exactly contents and pull requests, for this repository only, revoked when the job ends');
      }
      if (/\bsteps\.app\.outputs\.token\b/.test(stepText)) {
        const allowed = (id === 'publish' && runs(s, 'publish')) || (id === 'merge' && runs(s, 'merge'));
        if (!allowed || s.env?.GH_TOKEN !== '${{ steps.app.outputs.token }}') add(at, 'gets the daily app\'s token; only the publish and merge steps may');
      }
    }
  }

  // generate: the files exactly as before, then checked, then handed on (and nothing else).
  const build = find('generate', s => s.name === 'Build question files');
  const collect = find('generate', s => s.id === 'collect' && runs(s, 'collect'));
  const uploads = steps('generate').flatMap((s, i) => isAction(s, UPLOAD) ? [i] : []);
  const b = steps('generate')[build] || {};
  if (build < 0 || String(b.run || '').trim() !== BUILD_RUN || !same(b.env, BUILD_ENV)) add(name, 'Build question files must stay exactly as it was (same secrets, same generators)');
  if (job('generate').permissions !== undefined || job('generate').needs !== undefined) add(name, 'generate must keep the workflow\'s read-only permissions and come first');
  const boundary = find('generate', s => s.name === 'Check the day boundary');
  const bs = steps('generate')[boundary] || {};
  if (!(boundary > build) || String(bs.run || '').trim() !== BOUNDARY_RUN || !same(bs.env, BOUNDARY_ENV) || bs.if !== undefined) {
    add(name, 'the live day boundary must be checked (tools/check-day-boundary.mjs), every run, after the files are built');
  }
  if (!(collect > boundary)) add(name, 'the new files must be checked (tools/daily-pr.mjs collect, id: collect) after they are built and the day boundary is checked');
  if (uploads.length !== 1 || !(uploads[0] > collect)) add(name, 'generate must hand on the files once, after checking them');
  const u = steps('generate')[uploads[0]] || {};
  if (u.if !== "steps.collect.outputs.changed == 'true'" || !same(u.with, DAILY_UPLOAD)) {
    add(name, `the hand-over must be only the checked day files (${DAILY_UPLOAD.path}), kept for one day, and only when some changed`);
  }

  // publish and merge: the only jobs in the key's environment, with the read-only workflow token
  // (and Actions read, for the environment's rules), each checking that environment before the
  // token is made.
  const isEnvironmentCheck = s => runs(s, 'environment') && s.env?.GH_TOKEN === '${{ github.token }}' && Object.keys(s.env).length === 1;
  for (const id of APP_TOKEN_JOBS) {
    if (job(id).environment !== APP_ENVIRONMENT) add(name, `${id} must run in the ${APP_ENVIRONMENT} environment, which holds the daily app's key and lets only main use it`);
    if (!same(job(id).permissions, APP_JOB_PERMISSIONS)) add(name, `${id} keeps a read-only workflow token (contents and actions read); it writes only with the daily app's`);
  }
  for (const id of DAILY_JOBS) {
    if (!APP_TOKEN_JOBS.includes(id) && job(id).environment !== undefined) add(name, `${id} must not use an environment; only publish and merge get the daily app's key`);
  }

  // publish: only from main's own workflow; checks before the token exists, then publishes.
  const p = job('publish');
  if (!same(asList(p.needs), ['generate'])) add(name, 'publish must need generate');
  if (p.if !== "github.ref == 'refs/heads/main'") add(name, 'publish must run only from main (`if: github.ref == \'refs/heads/main\'`)');
  const check = find('publish', s => runs(s, 'check'));
  const token = find('publish', s => isAction(s, APP_TOKEN));
  const pub = find('publish', s => s.id === 'publish' && runs(s, 'publish'));
  const download = find('publish', s => isAction(s, DOWNLOAD));
  const envCheck = find('publish', isEnvironmentCheck);
  if (!(download >= 0 && check > download && envCheck > check && token > envCheck && pub > token)) {
    add(name, 'publish must fetch the files, check them again, check the key\'s environment, then get the token, then publish');
  }

  // verify: read-only; the exact commit publish made.
  const v = job('verify');
  if (!same(asList(v.needs), ['publish']) || v.if !== "needs.publish.outputs.pr != ''") add(name, 'verify must need publish and run whenever there is a pull request');
  if (!same(v.permissions, { contents: 'read', 'pull-requests': 'read', checks: 'read', actions: 'read' })) add(name, 'verify reads only (contents, pull requests, checks, actions)');
  const vs = steps('verify')[find('verify', s => runs(s, 'verify'))];
  if (!vs || !vs.run.includes('verify --pr "$PR" --sha "$SHA"') || vs.env?.SHA !== '${{ needs.publish.outputs.sha }}' || vs.env?.GH_TOKEN !== '${{ github.token }}') {
    add(name, 'verify must check the commit publish made, with the read-only token');
  }

  // merge: only after verify, only that commit.
  const m = job('merge');
  if (!asList(m.needs).includes('verify') || !asList(m.needs).includes('publish') || m.if !== undefined) add(name, 'merge must need verify (and publish), with no condition that could run it otherwise');
  const mergeAt = find('merge', s => s.id === 'merge' && runs(s, 'merge'));
  const mergeEnv = find('merge', isEnvironmentCheck);
  const mergeToken = find('merge', s => isAction(s, APP_TOKEN));
  if (!(mergeEnv >= 0 && mergeToken > mergeEnv && mergeAt > mergeToken)) add(name, 'merge must check the key\'s environment, then get the token, then merge');
  const ms = steps('merge')[mergeAt];
  if (!ms || !ms.run.includes('merge --pr "$PR" --sha "$SHA"') || ms.env?.SHA !== '${{ needs.publish.outputs.sha }}') add(name, 'merge must merge only the commit verify checked');

  // pages: read-only, after the merge.
  const g = job('pages');
  if (!asList(g.needs).includes('merge') || g.if !== undefined) add(name, 'pages must need merge');
  if (!same(g.permissions, { contents: 'read', 'pull-requests': 'read', pages: 'read' })) add(name, 'pages reads only (contents, pull requests, pages)');
  if (find('pages', s => runs(s, 'confirm')) < 0) add(name, 'pages must check GitHub Pages published the merge (tools/daily-pr.mjs confirm)');
}

// The safety checks' own shape: on every pull request, read-only, no secrets, every test run in
// full, and no way for a failure to pass. Main's ruleset requires the job by its name.
function checksProblems(wf, text, add) {
  const name = CHECKS_WORKFLOW;
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  const on = wf.on ?? wf[true];
  const triggers = triggersOf(on);
  if (!triggers.includes('pull_request')) add(name, 'must run on every pull request');
  for (const t of triggers) {
    if (!['pull_request', 'workflow_dispatch'].includes(t)) add(name, `runs on ${t}; it runs on pull requests (and by hand) only`);
  }
  if (on && typeof on === 'object' && !Array.isArray(on) && on.pull_request) {
    add(name, 'filters which pull requests it runs on; it must run on every pull request, or the required check waits for ever');
  }
  if (JSON.stringify(wf.permissions) !== JSON.stringify({ contents: 'read' })) add(name, 'needs exactly `permissions: contents: read`');
  if (/\bsecrets\b/.test(code)) add(name, 'reads secrets; the checks need none, and a pull request\'s code runs here');
  if (wf.env || wf.defaults) add(name, 'sets workflow-wide env or defaults');

  const jobs = Object.values(wf.jobs);
  if (jobs.length !== 1) add(name, 'should have exactly one job');
  const job = jobs[0] || {};
  if (job.name !== CHECK_NAME) add(name, `the job must be named "${CHECK_NAME}", the check main requires`);
  if (job.permissions !== undefined) add(name, 'sets job permissions; only `contents: read` at the top is allowed');
  if (job.if !== undefined || job.strategy || job.env || job.defaults || job.container || job.services) {
    add(name, 'sets a job condition, matrix, env, defaults, container or services');
  }
  if (job['continue-on-error'] !== undefined) add(name, 'the job has continue-on-error, so a failure would pass');

  const steps = job.steps || [];
  const runs = steps.map(s => String(s.run || '').trim());
  for (const [i, s] of steps.entries()) {
    const at = label(s, i);
    if (s.uses && !PINNED.test(String(s.uses))) add(name, `${at} uses ${s.uses}; actions here are pinned to a full commit`);
    if (s.if !== undefined) add(name, `${at} has a condition, so it could be skipped`);
    if (s['continue-on-error'] !== undefined) add(name, `${at} has continue-on-error, so a failure would pass`);
    if (s.shell) add(name, `${at} sets its own shell; the default stops at the first failure`);
    if (s.env) add(name, `${at} sets env; the checks need none`);
    if (/\|\||\bset\s+\+e\b|\bexit\s+0\b|\btrue\s*$/m.test(runs[i])) add(name, `${at} could hide a failure: ${runs[i]}`);
    if (/--(?:filter|ignore|no-run|permit-no-files)\b/.test(runs[i])) add(name, `${at} filters or skips tests`);
    if (SENDS.test(runs[i])) add(name, `${at} sends something off the runner`);
  }
  versionComments(name, text, add);
  const checkout = steps.find(s => String(s.uses || '').split('@')[0] === 'actions/checkout');
  if (checkout?.with?.['persist-credentials'] !== false) add(name, 'checkout must set `persist-credentials: false`, leaving no token on the runner');
  for (const file of CHECK_TESTS) {
    if (!runs.some(r => /^deno test\b/.test(r) && r.split(/\s+/).includes(file))) add(name, `doesn't run ${file}`);
  }
  if (!runs.includes(DRILL)) add(name, `doesn't run the encrypted backup drill (${DRILL})`);
  if (!runs.includes(FULL_DRILL)) add(name, `doesn't run the full database backup drill (${FULL_DRILL})`);
}

// What both backup workflows share: run on a schedule or by hand, read-only, one job, pinned
// actions, the key check first (the same lines in both), and one upload, after the backup. Returns
// the steps and where the check, backup and upload are, for each workflow's own rules.
function encryptedBackupShape(name, wf, text, add) {
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');

  for (const t of triggersOf(wf.on ?? wf[true])) {
    if (!['schedule', 'workflow_dispatch'].includes(t)) add(name, `runs on ${t}; it may only run on its schedule or by hand`);
  }
  if (JSON.stringify(wf.permissions) !== JSON.stringify({ contents: 'read' })) {
    add(name, 'needs exactly `permissions: contents: read`, so it can\'t write to the repository, Pages or releases');
  }
  if (wf.env || wf.defaults) add(name, 'sets workflow-wide env or defaults; keys and shells are set per step');
  if (/\bvars\./.test(code)) add(name, 'reads a repository variable; GitHub prints those in the log, so the key comes from a secret');
  if ((code.match(/secrets\.BACKUP_AGE_RECIPIENT\b/g) || []).length !== 1) add(name, 'reads the BACKUP_AGE_RECIPIENT secret other than once, in the check');

  const jobs = Object.values(wf.jobs);
  if (jobs.length !== 1) add(name, 'should have exactly one job');
  const job = jobs[0] || {};
  if (job.permissions !== undefined) add(name, 'sets job permissions; only `contents: read` at the top is allowed');
  if (job.env || job.defaults || job.container || job.services) add(name, 'sets job-wide env, defaults, a container or services');

  const steps = job.steps || [];
  // Its actions run beside the database address and the readable backup, so each is pinned to a
  // commit: a tag or a branch (setup-deno's v2 is one) can be moved to other code.
  for (const [i, s] of steps.entries()) {
    if (s.uses && !PINNED.test(String(s.uses))) add(name, `${label(s, i)} uses ${s.uses}; actions here are pinned to a full commit`);
  }
  versionComments(name, text, add);
  const check = steps.findIndex(s => s.id === 'check');
  const backup = steps.findIndex(s => s.id === 'backup');
  const uploads = steps.flatMap((s, i) => String(s.uses || '').split('@')[0] === UPLOAD ? [i] : []);
  if (check !== 0) add(name, 'the key check must be the first step');
  if (!(backup > check)) add(name, 'the backup must come after the key check');
  if (uploads.length !== 1) add(name, `uploads ${uploads.length} things; it may upload only the encrypted backup`);
  const upload = uploads.length ? uploads[uploads.length - 1] : -1;
  if (!(upload > backup)) add(name, 'the upload must come after the backup is encrypted');

  const c = steps[check] || {};
  const cr = String(c.run || '');
  if (c.env?.RECIPIENTS !== '${{ secrets.BACKUP_AGE_RECIPIENT }}') add(name, 'the check must read the key from the BACKUP_AGE_RECIPIENT secret');
  if (!cr.includes('^age1[02-9ac-hj-np-z]{58}$')) add(name, 'the check must accept only age public keys');
  // The check's own lines, in this order (null: a message line). Windows line endings become
  // spaces; every word that could be part of a key is masked; a private key anywhere in the secret
  // refuses it; every word must be a public key; only then are the keys written down.
  const lines = cr.split('\n').map(l => l.trim());
  const find = (seq, from = 0) => {
    for (let i = from; i + seq.length <= lines.length; i++) if (seq.every((l, j) => l === null || lines[i + j] === l)) return i;
    return -1;
  };
  const SPACED = `words="\${RECIPIENTS//$'\\r'/ }"`;
  const MASK = ['for k in $words; do', 'if [ "${#k}" -ge 8 ]; then echo "::add-mask::$k"; fi', 'done'];
  const REFUSE = ['case "${words^^}" in', '*AGE-SECRET-KEY-*|*"PRIVATE KEY"*)', null, 'exit 1', ';;', 'esac'];
  const EVERY = ['ok=false', 'for k in $words; do', 'if [[ "$k" =~ ^age1[02-9ac-hj-np-z]{58}$ ]]; then ok=true; else ok=false; break; fi',
    'done', 'if [ "$ok" != true ]; then', null, 'exit 1', 'fi'];
  const WRITE = `printf '%s\\n' $words > "$RUNNER_TEMP/backup-recipients.txt"`;
  const spaced = find([SPACED]);
  const masked = find(MASK, spaced + 1);
  const refused = find(REFUSE, masked + 1);
  const every = find(EVERY, refused + 1);
  const written = find([WRITE], every + 1);
  // A message that shows nothing of the secret: fixed text, no variables.
  const fixedMessage = i => /^echo "::error::[^$`\\]*"$/.test(lines[i] ?? '');
  if (spaced < 0) add(name, 'the check must treat Windows line endings (\\r) in the secret as spaces');
  if (spaced < 0 || masked < 0) add(name, 'the check must mask every word that could be part of a key, before looking at any');
  if (masked < 0 || refused < 0 || !fixedMessage(refused + 2) || !lines[refused + 2].includes('must never be stored in GitHub')) {
    add(name, 'the check must refuse a private key anywhere in the secret, in any letters, once every word is masked, saying it must never be stored in GitHub');
  }
  if (refused < 0 || every < 0 || !fixedMessage(every + 5)) add(name, 'the check must fail unless there is at least one key and every word is a key');
  if (every < 0 || written < 0) add(name, 'the check must write the keys down only once every word is checked');
  // Only those lines touch the secret, and no message shows any of it.
  const KEY_LINES = new Set([SPACED, MASK[0], MASK[1], REFUSE[0], EVERY[2], WRITE]);
  for (const l of lines) {
    if (/\$\{?(?:RECIPIENTS|words|k)\b|\$\{#k\}/.test(l) && !KEY_LINES.has(l)) add(name, `the check uses the key outside the lines that may: ${l}`);
  }
  if (!cr.includes('echo "ready=true" >> "$GITHUB_OUTPUT"')) add(name, 'the check must say when the job may go on');
  for (const [i, s] of steps.entries()) {
    if (i > check && i < upload && s.if !== "steps.check.outputs.ready == 'true'") add(name, `${label(s, i)} runs without a key to encrypt to`);
  }

  return { steps, check, backup, upload, code };
}

// The backup workflow's own shape: a key check first, the backup encrypted and checked outside
// the workspace, and one upload of the encrypted file, only once it exists.
function backupProblems(wf, text, add) {
  const name = BACKUP_WORKFLOW;
  const { steps, backup, upload } = encryptedBackupShape(name, wf, text, add);
  const b = String(steps[backup]?.run || '');
  if (!b.includes('plain="$RUNNER_TEMP/delve-content.json"')) add(name, 'the readable backup must be written outside the workspace');
  if (!b.includes(`trap 'rm -f "$plain"' EXIT`)) add(name, 'the readable backup must always be removed');
  if (!b.includes('deno task backup --out "$plain"')) add(name, 'the backup must be written to the readable file outside the workspace');
  const enc = b.indexOf('age --encrypt --recipients-file "$RUNNER_TEMP/backup-recipients.txt" --output "$out" "$plain"');
  const header = b.indexOf('"age-encryption.org/v1"');
  const made = b.indexOf('echo "made=true" >> "$GITHUB_OUTPUT"');
  if (!(enc >= 0 && header > enc && made > header)) add(name, 'the backup must be encrypted, then checked, before it counts as made');
  if (!b.includes(`out=${BACKUP_UPLOAD}`)) add(name, `the encrypted backup must be written to ${BACKUP_UPLOAD}`);

  // Only these lines may touch the readable backup: anything else could print it into the public
  // log or the run summary, or copy it somewhere it would be kept.
  const PLAIN_LINES = new Set([
    'plain="$RUNNER_TEMP/delve-content.json"',
    `trap 'rm -f "$plain"' EXIT`,
    'deno task backup --out "$plain"',
    'age --encrypt --recipients-file "$RUNNER_TEMP/backup-recipients.txt" --output "$out" "$plain"',
  ]);
  for (const [i, s] of steps.entries()) {
    for (const line of String(s.run || '').split('\n').map(l => l.trim())) {
      if (/\$\{?plain\b|delve-content\.json(?!\.age)/.test(line) && !line.startsWith('#') && !PLAIN_LINES.has(line)) {
        add(name, `${label(s, i)} touches the readable backup: ${line}`);
      }
    }
  }

  const u = steps[upload] || {};
  if (u.if !== "steps.backup.outputs.made == 'true'") add(name, 'the upload must run only once the encrypted backup is made');
  if (pathsOf(u).join('\n') !== BACKUP_UPLOAD) add(name, `the upload must be exactly ${BACKUP_UPLOAD}`);
}

// The full database backup's own shape, beyond what it shares with backup.yml: daily, never
// cancelled, the database secret given to the backup step alone, the readable archive made in a
// private temporary folder (umask 077, mktemp) that is removed whatever happens, checked, then
// encrypted and checked again before it counts as made, and one upload of the encrypted file,
// kept 30 days.
function fullProblems(wf, text, add) {
  const name = FULL_WORKFLOW;
  const { steps, check, backup, upload, code } = encryptedBackupShape(name, wf, text, add);
  const on = wf.on ?? wf[true];
  if (!same(on?.schedule, FULL_SCHEDULE)) add(name, `must run daily at 07:07 UTC (cron '7 7 * * *')`);
  if (!same(wf.concurrency, { group: 'full-database-backup', 'cancel-in-progress': false })) {
    add(name, 'needs its own concurrency group, full-database-backup, and must never cancel a backup in progress');
  }
  const job = Object.values(wf.jobs)[0] || {};
  if (job['runs-on'] !== 'ubuntu-latest' || job['timeout-minutes'] !== 45) add(name, 'runs on ubuntu-latest with a 45-minute timeout');
  for (const m of code.matchAll(/\bsecrets\b(?:\.([A-Za-z_]\w*))?/g)) {
    if (!['SUPABASE_DB_URL', 'BACKUP_AGE_RECIPIENT'].includes(m[1])) add(name, `reads ${m[0]}; it needs only the database secret and the public keys`);
  }
  if (/\bgithub\.token\b|\bGITHUB_TOKEN\b/.test(code)) add(name, 'uses the workflow\'s token; it needs none');
  const db = steps.filter(s => JSON.stringify(s).includes('SUPABASE_DB_URL') && /\$\{\{\s*secrets\./.test(JSON.stringify(s.env ?? {})));
  if ((code.match(/\bsecrets\.SUPABASE_DB_URL\b/g) || []).length !== 1 || steps[backup]?.env?.SUPABASE_DB_URL !== '${{ secrets.SUPABASE_DB_URL }}' ||
    db.length !== 1) {
    add(name, 'must give the database secret (SUPABASE_DB_URL) to the backup step alone');
  }
  const checkout = steps.find(s => String(s.uses || '').split('@')[0] === 'actions/checkout');
  if (checkout?.with?.['persist-credentials'] !== false) add(name, 'checkout must set `persist-credentials: false`, leaving no token on the runner');
  if (check < 0) return;

  const lines = String(steps[backup]?.run || '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const at = l => lines.indexOf(l);
  const UMASK = 'umask 077';
  const WORK = 'work="$(mktemp -d "$RUNNER_TEMP/full-backup.XXXXXX")"';
  const TRAP = `trap 'rm -rf "$work"' EXIT`;
  const MAKE = 'deno task full-backup --out "$work/delve-full-database.tar.gz"';
  const LIST = `if [ "$(tar -tzf "$work/delve-full-database.tar.gz" | sort | tr '\\n' ' ')" != "database.pgdump manifest.json " ]; then`;
  const ENCRYPT = 'age --encrypt --recipients-file "$RUNNER_TEMP/backup-recipients.txt" --output "$out" "$work/delve-full-database.tar.gz"';
  const HEADER = 'if [ "$(head -c 21 "$out")" != "age-encryption.org/v1" ]; then';
  const MADE = 'echo "made=true" >> "$GITHUB_OUTPUT"';
  if (at(UMASK) !== 0) add(name, 'the backup step must start with `umask 077`, so every file it makes is private');
  if (!(at(WORK) > at(UMASK) && at(TRAP) === at(WORK) + 1)) add(name, 'the readable archive must be made in a private temporary folder outside the workspace, removed when the step ends');
  if (!(at(MAKE) > at(TRAP))) add(name, 'the backup must be written into that private folder, after it is set to be removed');
  if (!(at(LIST) > at(MAKE))) add(name, 'the archive must be checked to hold exactly its manifest and dump before it is encrypted');
  if (!(at(ENCRYPT) > at(LIST) && at(HEADER) > at(ENCRYPT) && at(MADE) > at(HEADER))) add(name, 'the backup must be encrypted, then checked, before it counts as made');
  if (!lines.includes(`out=${FULL_UPLOAD}`)) add(name, `the encrypted backup must be written to ${FULL_UPLOAD}`);
  // Only these lines may touch the readable archive or its folder.
  const PLAIN_LINES = new Set([WORK, TRAP, MAKE, LIST, ENCRYPT]);
  for (const [i, s] of steps.entries()) {
    for (const line of String(s.run || '').split('\n').map(l => l.trim())) {
      if (/\$\{?work\b|delve-full-database\.tar\.gz(?!\.age)|full-backup\.X/.test(line) && !line.startsWith('#') && !PLAIN_LINES.has(line)) {
        add(name, `${label(s, i)} touches the readable backup: ${line}`);
      }
    }
  }

  const u = steps[upload] || {};
  if (u.if !== "steps.backup.outputs.made == 'true'") add(name, 'the upload must run only once the encrypted backup is made');
  if (pathsOf(u).join('\n') !== FULL_UPLOAD) add(name, `the upload must be exactly ${FULL_UPLOAD}`);
  if (!same(u.with, { name: 'delve-full-database-${{ github.run_id }}', path: FULL_UPLOAD, 'retention-days': 30, 'if-no-files-found': 'error' })) {
    add(name, 'the upload must be named delve-full-database-<run id>, kept 30 days, and fail if the file is missing');
  }
}
