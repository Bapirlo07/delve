// What the GitHub Actions workflows may publish. The repository is public: anyone signed in to
// GitHub can download its artifacts and read its run logs, and GitHub Pages publishes every
// committed file. A readable question-bank backup must have no way out, so:
//
// - only the backup step of backup.yml runs the backup tool, and that workflow can't write to the
//   repository, Pages or releases;
// - the only thing any workflow uploads is that workflow's one encrypted .age file;
// - every action a workflow uses is on a reviewed list, so nothing else can upload, deploy,
//   release or commit without this check being changed on purpose;
// - nothing adds ignored files to git, and backups/ stays ignored;
// - the backup workflow reads its key from a secret (masked in logs), masks every word of it, and
//   never traces its shell.
//
// policyProblems() lists every rule a set of workflows breaks. Each step is read from the parsed
// YAML, however it is written (`- id:`, `- if:`, `- name:` …), and every path of a step is checked.

import { parse } from '@std/yaml';

export const BACKUP_WORKFLOW = 'backup.yml';
export const BACKUP_UPLOAD = 'encrypted-backup/delve-content.json.age';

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
        if (BACKUP_TOOL.test(run) && !(isBackup && step.id === 'backup')) add(at, 'runs the backup tool; only the backup step of backup.yml may');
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
  }

  if (!files.some(f => f.name === BACKUP_WORKFLOW)) problems.push(`${BACKUP_WORKFLOW} is missing`);
  const ignore = gitignore.split('\n').map(l => l.trim());
  if (!ignore.includes('backups/')) problems.push('.gitignore: backups/ must be ignored (hand-made and decrypted backups go there)');
  if (ignore.some(l => /^!\/?backups/.test(l))) problems.push('.gitignore: part of backups/ is un-ignored');
  return problems;
}

// The backup workflow's own shape: a key check first, the backup encrypted and checked outside
// the workspace, and one upload of the encrypted file, only once it exists.
function backupProblems(wf, text, add) {
  const name = BACKUP_WORKFLOW;
  const code = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');

  const on = wf.on ?? wf[true];
  const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on || {});
  for (const t of triggers) {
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
  if (!/\n\s*ok=false\n\s*for k in \$RECIPIENTS; do\n\s*echo "::add-mask::\$k"\n[\s\S]*?\n\s*done\n\s*if \[ "\$ok" != true \]; then\n[^\n]*\n\s*exit 1\n/.test(cr)) {
    add(name, 'the check must mask every word first, and fail unless there is at least one key and every word is a key');
  }
  if (!/"\$k" == AGE-SECRET-KEY-\* \]\]; then\n[^\n]*\n\s*exit 1\n/.test(cr)) add(name, 'the check must refuse a private key');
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
