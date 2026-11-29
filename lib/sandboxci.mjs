// A repository's GitHub Actions workflow as a fast check, run by the Sandbox
// CLI on the server Miu runs on (`sb ci run --local`). Miu's account has no
// Docker access, so it sends the commit to bin/miu-sandbox-ci, which runs as the
// account that owns Sandbox.
//
// The caller gets one of two answers. { status, out } means the workflow ran:
// status 0 passed, 1 failed. { notRun } means the server could not run it, and
// says why, so that a broken server is never reported as a broken pull request.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CI_REPO, deployKeyRepos, withMirrors } from './ci-mirrors.mjs';
import { mintCiToken, revokeCiToken } from './ghapp.mjs';

// This release's own copy of the worker, when bin/miu-release installed one
// (<lib>/versions/<commit>/sandbox-ci beside <lib>/sandbox-ci): a run keeps
// the worker of the release it started from, as it keeps its code. The sudo
// rule names both paths (install.sh).
const REVISION = (() => { try { return fs.readFileSync(new URL('../REVISION', import.meta.url), 'utf8').trim(); } catch { return ''; } })();
export function ownWorker(worker, revision = REVISION) {
  if (!worker || !/^[0-9a-f]{40}$/.test(revision)) return worker;
  const versions = path.join(path.dirname(worker), 'versions');
  const own = path.join(versions, revision, path.basename(worker));
  // .per-release: the sudo rule allows these copies (bin/miu-release worker).
  return fs.existsSync(path.join(versions, '.per-release')) && fs.existsSync(own) ? own : worker;
}

const WORKFLOW = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const JOB = /^\w[\w-]*$/;
const MATRIX_KEY = /^\w[\w-]*$/;
const MATRIX_VALUE = /^[\w.-]+$/;
const EVENT = /^[a-z_]{1,64}$/;
const DEFAULT_MINUTES = 30;
const MAX_MINUTES = 240;
// bin/miu-sandbox-ci stops Sandbox a minute after the limit; this is for when it cannot.
const GRACE_MS = 2 * 60 * 1000;
// A worker in another account may not stop when asked. Miu moves on regardless.
const STOP_WAIT_MS = 30 * 1000;

// What is wrong with a fast check's sandbox_ci block; null when nothing is.
export function sandboxCiProblem(check) {
  if (check.sandbox_ci === undefined) return null;
  const ci = check.sandbox_ci;
  const name = check.label ?? 'a fast check';
  if (!ci || typeof ci !== 'object' || Array.isArray(ci)) return `The "sandbox_ci" of ${name} must be an object.`;
  if (check.cmd !== undefined) return `${name} has both "cmd" and "sandbox_ci". Keep one.`;
  if (typeof ci.workflow !== 'string' || !WORKFLOW.test(ci.workflow)) return `The "sandbox_ci.workflow" of ${name} must be a file directly in .github/workflows, like .github/workflows/test.yml.`;
  if (typeof ci.job !== 'string' || !JOB.test(ci.job)) return `The "sandbox_ci.job" of ${name} must be one job id. Add one fast check per job.`;
  if (ci.matrix !== undefined && (!ci.matrix || typeof ci.matrix !== 'object' || Array.isArray(ci.matrix) || !Object.entries(ci.matrix).every(([k, v]) => MATRIX_KEY.test(k) && ['string', 'number'].includes(typeof v) && MATRIX_VALUE.test(String(v))))) return `The "sandbox_ci.matrix" of ${name} must map matrix names to plain values.`;
  if (ci.event !== undefined && (typeof ci.event !== 'string' || !EVENT.test(ci.event))) return `The "sandbox_ci.event" of ${name} must be a GitHub event name.`;
  if (ci.repos !== undefined && !validCiRepos(ci.repos)) return `The "sandbox_ci.repos" of ${name} must contain up to four owner/name repositories.`;
  if (ci.timeout_minutes !== undefined && !(Number.isInteger(ci.timeout_minutes) && ci.timeout_minutes >= 1 && ci.timeout_minutes <= MAX_MINUTES)) return `The "sandbox_ci.timeout_minutes" of ${name} must be a whole number from 1 to ${MAX_MINUTES}.`;
  return null;
}

// A pull request must not choose what runs on the server, or which of the
// server's CI secrets a workflow reads. act takes options from .actrc.
// What decides what act runs: the workflows, act's options, and the values act
// reads from the folder (.env, .vars, .input, .secrets). A pull request that
// changes any of them is not run. PR CI also takes .gitattributes from the
// base branch (git archive follows it), but a pull request may change it: on
// its own tree it can only drop or re-encode files, which fails closed.
export const CI_DEFINITION = ['.github', '.actrc', '.env', '.vars', '.input', '.secrets', '.gitattributes'];
export const changesCiDefinition = (files) => files.some((f) => f.startsWith('.github/') || (f !== '.gitattributes' && CI_DEFINITION.includes(f)));

export const validCiRepos = (repos) => Array.isArray(repos) && repos.length <= 4
  && repos.every((r) => typeof r === 'string' && r.length <= 100 && CI_REPO.test(r));

const secondsOf = (ci) => (ci.timeout_minutes ?? DEFAULT_MINUTES) * 60;
const workerArgs = (ci) => [ci.workflow, ci.event ?? 'pull_request', String(secondsOf(ci)), ci.job, ...Object.entries(ci.matrix ?? {}).map(([k, v]) => `${k}=${v}`)];
// $2 is the commit to send: HEAD of a checkout, or a sha in a bare clone.
const SEND_COMMIT = 'set -o pipefail; git -C "$1" archive --format=tar "$2" | sudo -n -H -u "$3" "$4" "${@:5}"';
const SEND_WITH_ACCESS = 'set -o pipefail; { cat; git -C "$1" archive --format=tar "$2"; } | sudo -n -H -u "$3" "$4" "${@:5}" --miu-access';
const REF = /^(HEAD|[0-9a-f]{40})$/;

const lastLine = (text) => text.trim().split('\n').pop()?.trim().slice(0, 300) ?? '';

function reportIn(stdout) {
  for (const line of stdout.trim().split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* an unrelated line */ }
  }
  return null;
}

// act's own closing line for a job. A step's output and a workflow's labels
// appear in the log too, so it has to be the whole line, in act's form.
const closedWith = (cell, result) => new RegExp(`^\\[[^\\n]*\\]\\s+🏁\\s+Job ${result}\\s*$`, 'm').test(cell.output ?? '');
// act exits non-zero for a job that failed and also when Docker, the runner
// image or an action was not there. Only the first ends with that line.
const ranAndFailed = (cell) => cell.status === 'failed' && Number.isInteger(cell.exit_code) && cell.exit_code !== 0 && closedWith(cell, 'failed');
// act exits 0 when a matrix value selects nothing, so a pass needs a job that ran.
const passed = (cell) => cell.status === 'passed' && closedWith(cell, 'succeeded');

// Every job's own output, for the CI tab's log (the result keeps only failures).
const logOf = (cells) => cells.map((c) => [`## ${c.label}${c.matrix ? ` ${JSON.stringify(c.matrix)}` : ''} (${c.status}${Number.isInteger(c.exit_code) ? `, exit ${c.exit_code}` : ''})`, c.output ?? ''].join('\n')).join('\n\n');

function resultOf(io) {
  const r = outcomeOf(io);
  const cells = reportIn(io.stdout)?.cells;
  return Array.isArray(cells) && cells.length ? { ...r, log: logOf(cells) } : r;
}

function outcomeOf({ stdout, stderr }) {
  const report = reportIn(stdout);
  if (!report) return { notRun: lastLine(stderr) || 'the Sandbox CLI gave no result' };
  if (report.code === 'ci_preflight_blocked') {
    const ids = (report.preflight?.blocking ?? []).map((b) => b.id).join(', ');
    return { notRun: `Sandbox refused this workflow${ids ? `: ${ids}` : ''}` };
  }
  const cells = report.cells ?? [];
  if (!cells.length) return { notRun: 'the workflow has no jobs to run' };
  const failed = cells.filter(ranAndFailed);
  if (failed.length) {
    const out = failed.map((c) => [`## ${c.label}${c.matrix ? ` ${JSON.stringify(c.matrix)}` : ''} (exit ${c.exit_code})`, c.output ?? ''].join('\n')).join('\n\n');
    return { status: 1, out };
  }
  const stuck = cells.find((c) => !passed(c));
  if (stuck?.status === 'passed') return { notRun: `${stuck.label}: act reported success, but no job ran` };
  if (stuck) return { notRun: `${stuck.label}: ${lastLine(String(stuck.error ?? (stuck.output || stuck.status)))}` };
  return { status: 0, out: `${cells.length} of ${cells.length} passed` };
}

// How long a job may take before it is stopped.
export const limitOf = (check) => secondsOf(check.sandbox_ci) * 1000 + GRACE_MS;
const TOO_LONG = { notRun: 'Sandbox CI passed its time limit and was stopped' };

// A spooled worker's output, then the files go: they hold the output before
// any secret is taken out. Another process's token is not known here, so any
// installation token and its base64 forms come out.
const ANY_TOKEN = /ghs_[A-Za-z0-9_]{20,}|eC1hY2Nlc3MtdG9rZW46[A-Za-z0-9+/=]{20,}|Z2hzX[A-Za-z0-9+/=]{20,}/g;
function readSpool(spool) {
  const io = {};
  for (const [k, ext] of [['stdout', 'out'], ['stderr', 'err']]) {
    try { io[k] = fs.readFileSync(`${spool}.${ext}`, 'utf8'); } catch { io[k] = ''; }
    fs.rmSync(`${spool}.${ext}`, { force: true });
    io[k] = io[k].replace(ANY_TOKEN, '[secret removed]');
  }
  return io;
}
const spooledReport = (spool) => { try { return !!reportIn(fs.readFileSync(`${spool}.out`, 'utf8')); } catch { return false; } };

// A job a stopped dashboard started with a spool (runSandboxCi), taken up by
// the next one: wait for its process group to end, still within its time
// limit, then read its result. live: the worker still runs as pid (checked by
// the caller, by its command line). Without a live worker or a finished
// report there is nothing to wait for: null, and the job runs again.
export function adoptSandboxCi(check, { pid, live, spool, startedAt, limitMs, stopWaitMs = STOP_WAIT_MS, isLive = live ? () => { try { process.kill(pid, 0); return true; } catch { return false; } } : () => false, pollMs = 2000, now = Date.now }) {
  if (!spool || !fs.existsSync(`${spool}.out`)) return null;
  if (!live && !spooledReport(spool)) { readSpool(spool); return null; }
  const deadline = (startedAt ?? now()) + (limitMs ?? limitOf(check));
  return new Promise((resolve) => {
    let stopping = null;
    const look = () => {
      if (!isLive()) { const io = readSpool(spool); return resolve(stopping ? TOO_LONG : resultOf(io)); }
      if (!stopping && now() > deadline) {
        stopping = now();
        try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
      }
      if (stopping && now() - stopping > stopWaitMs) { readSpool(spool); return resolve(TOO_LONG); }
      setTimeout(look, pollMs).unref?.();
    };
    look();
  });
}

// ref: the commit to send, HEAD of the checkout at dir by default; a full sha
// sends that commit from a bare clone. onStart gets the process id, so that a
// restarted dashboard can stop a run it no longer waits for.
export async function runSandboxCi(check, dir, env = process.env, { limitMs, stopWaitMs = STOP_WAIT_MS, ref = 'HEAD', onStart, spool = null, repo = '', mint = mintCiToken, revoke = revokeCiToken } = {}) {
  const problem = sandboxCiProblem(check);
  if (problem) return Promise.resolve({ notRun: problem });
  if (!REF.test(ref)) return Promise.resolve({ notRun: 'not a commit to run' });
  const user = env.MIU_SANDBOX_USER;
  const worker = ownWorker(env.MIU_SANDBOX_WORKER);
  if (!user || !worker) return Promise.resolve({ notRun: 'Sandbox CI is not set up on this server; run install.sh with --sandbox-user' });
  const repos = [...new Map((check.sandbox_ci.repos ?? []).map((r) => [r.toLowerCase(), r])).values()];
  if (repos.length && (!CI_REPO.test(repo) || !repos.every((r) => r.split('/')[0].toLowerCase() === repo.split('/')[0].toLowerCase()))) {
    return { notRun: 'CI dependency repos must belong to the pull request repository owner' };
  }
  const keyed = new Map(deployKeyRepos(env.MIU_CI_MIRRORS_CONF).map((r) => [r.toLowerCase(), r]));
  const mirrors = repos.map((r) => keyed.get(r.toLowerCase())).filter(Boolean);
  const appRepos = repos.filter((r) => !keyed.has(r.toLowerCase()));
  let copies, token;
  try {
    if (mirrors.length) {
      copies = await withMirrors(dir, ref, mirrors, env);
      if (copies.notRun) return { notRun: copies.notRun };
    }
    if (appRepos.length) {
      try { token = await mint(repo.split('/')[0], appRepos.map((r) => r.split('/')[1])); }
      catch { return { notRun: 'could not get a read-only GitHub token for this job' }; }
      if (typeof token !== 'string' || !/^ghs_[A-Za-z0-9_]{20,4080}$/.test(token)) return { notRun: 'could not get a read-only GitHub token for this job' };
    }
    const header = repos.length
      ? `miu-access ${token ? 1 : 0} ${mirrors.join(',') || '-'}\n${token ? `GITHUB_TOKEN=${token}\n` : ''}` : null;
    const result = await sendCommit(check, dir, { ...env, ...copies?.gitEnv }, { ref: copies?.ref ?? ref, limitMs, stopWaitMs, onStart, spool, user, worker, header });
    if (!copies?.notes?.length || result.notRun) return result;
    const notes = copies.notes.join('\n') + '\n\n';
    return { ...result, out: notes + (result.out ?? ''), ...(result.log === undefined ? {} : { log: notes + result.log }) };
  } finally {
    copies?.done?.();
    if (token) await revoke(token).catch(() => console.error('Could not revoke a CI token. GitHub expires it within one hour.'));
  }
}

function sendCommit(check, dir, env, { ref, limitMs, stopWaitMs, onStart, spool, user, worker, header }) {
  const limit = limitMs ?? secondsOf(check.sandbox_ci) * 1000 + GRACE_MS;
  return new Promise((resolve) => {
    // Its own process group, so that stopping it also stops what it started.
    const outputs = [];
    try {
      if (spool) {
        outputs.push(fs.openSync(`${spool}.out`, 'w', 0o600));
        outputs.push(fs.openSync(`${spool}.err`, 'w', 0o600));
      }
    } catch (e) {
      for (const fd of outputs) fs.closeSync(fd);
      if (spool) readSpool(spool);
      resolve({ notRun: `could not open CI logs: ${e.message}` });
      return;
    }
    const input = header ? 'pipe' : 'ignore';
    const child = spawn('bash', ['-c', header ? SEND_WITH_ACCESS : SEND_COMMIT, 'miu-sandbox-ci', dir, ref, user, worker, ...workerArgs(check.sandbox_ci)], { env, detached: true, stdio: spool ? [input, ...outputs] : [input, 'pipe', 'pipe'] });
    if (header) {
      child.stdin.on('error', () => {});
      child.stdin.end(header);
    }
    for (const fd of outputs) fs.closeSync(fd);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let giveUp;
    const TOO_LONG = { notRun: 'Sandbox CI passed its time limit and was stopped' };
    const finish = (result) => { clearTimeout(timer); clearTimeout(giveUp); resolve(result); };
    if (child.pid) onStart?.(child.pid);
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      giveUp = setTimeout(() => { child.unref(); child.stdout?.destroy(); child.stderr?.destroy(); if (spool) readSpool(spool); finish(TOO_LONG); }, stopWaitMs);
    }, limit);
    child.on('close', () => {
      const io = spool ? readSpool(spool) : { stdout: stdout.replace(ANY_TOKEN, '[secret removed]'), stderr: stderr.replace(ANY_TOKEN, '[secret removed]') };
      finish(timedOut ? TOO_LONG : resultOf(io));
    });
    child.on('error', (e) => {
      if (spool) readSpool(spool);
      finish({ notRun: `could not start Sandbox CI: ${e.message}` });
    });
  });
}
