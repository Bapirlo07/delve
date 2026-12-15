// What the GitHub Actions workflows may publish. The repository is public: anyone signed in to
// GitHub can download its artifacts and read its run logs, and GitHub Pages publishes every
// committed file. A readable question-bank backup must have no way out, so:
//
// - only the backup step of backup.yml runs the backup tool, and that workflow can't write to the
//   repository, Pages or releases;
// - the only thing any workflow uploads is that workflow's one encrypted .age file;
// - every action a workflow uses is on a reviewed list, so nothing else can upload, deploy,
//   release or commit without this check being changed on purpose, and the backup workflow and
//   the safety checks pin each of theirs to a commit, with its version beside it;
// - nothing adds ignored files to git, and backups/ stays ignored;
// - the backup workflow reads its key from a secret (masked in logs), masks every word of it that
//   could be part of a key, refuses a private key anywhere in it, and never traces its shell;
// - no workflow restores a backup, or runs pull requests' code with `pull_request_target`;
// - the safety checks run on every pull request (they are required before merging into main),
//   read-only and without secrets, and nothing in them can be skipped or have its failure ignored.
//
// policyProblems() lists every rule a set of workflows breaks. Each step is read from the parsed
// YAML, however it is written (`- id:`, `- if:`, `- name:` …), and every path of a step is checked.

import { parse } from '@std/yaml';

export const BACKUP_WORKFLOW = 'backup.yml';
export const BACKUP_UPLOAD = 'encrypted-backup/delve-content.json.age';
export const CHECKS_WORKFLOW = 'backup-checks.yml';
// The name main's ruleset requires to pass: renaming the job would leave it waiting for ever.
export const CHECK_NAME = 'Backup safety checks';
// What the checks must run, each in full.
const CHECK_TESTS = ['tests/workflows.test.js', 'tests/restore-target.test.js', 'tests/backup.test.js'];
const DRILL = 'deno task backup-drill';

// Actions that publish nothing: they fetch the code or install tools.
const SAFE_ACTIONS = new Set(['actions/checkout', 'denoland/setup-deno', 'actions/setup-node']);
// Keeps files for later runs of this repository: allowed, but never in the backup workflow.
const CACHE = /^actions\/cache(?:\/(?:save|restore))?$/;
const UPLOAD = 'actions/upload-artifact';

// Anything that makes or opens a backup of the question bank.
const BACKUP_TOOL = /\bdeno\s+task\s+backup\b|tools\/backup\.mjs|engine\/backup\.js|\bcreateBackup\b|\bbackup-decrypt\b/;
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
    const isChecks = name === CHECKS_WORKFLOW;
    const on = wf.on ?? wf[true];
    if (triggersOf(on).includes('pull_request_target')) {
      add(name, 'runs on pull_request_target, which gives pull requests\' code the secrets and write access');
    }
    if (/\bRESTORE_DB_URL\b/.test(text)) add(name, 'restores a backup (RESTORE_DB_URL); restores are only done by hand, into a scratch project');
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      const where = `${name} › ${jobId}`;
      if (job?.uses) add(where, `calls another workflow (${job.uses}), which these checks can't see into`);
      for (const [i, step] of (job?.steps || []).entries()) {
        const at = `${where} › ${label(step, i)}`;
        if (step.uses) {
          const action = String(step.uses).split('@')[0];
          if (SAFE_ACTIONS.has(action)) {
            // publishes nothing
          } else if (CACHE.test(action)) {
            if (isBackup) add(at, `keeps files between runs (${action}); the backup workflow must keep nothing`);
          } else if (action === UPLOAD) {
            if (!isBackup) add(at, `uploads an artifact; only ${BACKUP_WORKFLOW} may upload, and only its encrypted backup`);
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
        if (WIDE_GIT_ADD.test(run)) add(at, 'adds files to git by force, all at once, or from backups/');
        if (isBackup) {
          if (SENDS.test(run)) add(at, 'sends something off the runner; the backup workflow may only upload its encrypted file');
          if (TRACING.test(run) || (step.shell && TRACING.test(String(step.shell)))) add(at, 'traces or dumps the shell, which could print a key');
          if (step.shell) add(at, 'sets its own shell; the backup workflow uses the default (bash -e, no tracing)');
          if (step.env && step.id !== 'check' && JSON.stringify(step.env).includes('BACKUP_AGE_RECIPIENT')) add(at, 'reads the key outside the check');
        }
      }
    }
    if (isBackup) backupProblems(wf, text, add);
    if (isChecks) checksProblems(wf, text, add);
  }

  if (!files.some(f => f.name === BACKUP_WORKFLOW)) problems.push(`${BACKUP_WORKFLOW} is missing`);
  if (!files.some(f => f.name === CHECKS_WORKFLOW)) problems.push(`${CHECKS_WORKFLOW} is missing; main requires its check before merging`);
  const ignore = gitignore.split('\n').map(l => l.trim());
  if (!ignore.includes('backups/')) problems.push('.gitignore: backups/ must be ignored (hand-made and decrypted backups go there)');
  if (ignore.some(l => /^!\/?backups/.test(l))) problems.push('.gitignore: part of backups/ is un-ignored');
  return problems;
}

const triggersOf = on => typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on || {});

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
}

// The backup workflow's own shape: a key check first, the backup encrypted and checked outside
// the workspace, and one upload of the encrypted file, only once it exists.
function backupProblems(wf, text, add) {
  const name = BACKUP_WORKFLOW;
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
