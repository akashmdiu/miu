import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CI_REPO = /^[A-Za-z0-9-]+\/(?!-|\.{1,2}$)[A-Za-z0-9_.-]+$/;
const MAX_MINUTES = 240;
export const MIRRORS_FILE = '/etc/miu/ci-mirrors';

// Repositories this server reads with a deploy key instead of the GitHub App:
// the first word of each line of the root-owned list bin/miu-ci-mirror reads
// (repository, key file, the key's fingerprint). Miu only names them; the
// worker picks the key and checks it.
export function deployKeyRepos(file = MIRRORS_FILE) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0]).filter((r) => CI_REPO.test(r));
}

export const MAX_BUNDLE = 512 * 1024 * 1024;
const GITHUB_URL = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;

// composer.lock without the dist of each deploy-key package: Composer tries
// the zip from GitHub's API first, which the key cannot open, and does not fall
// back to the git source then. null when nothing changes.
export function lockWithoutDists(text, repos) {
  let lock;
  try { lock = JSON.parse(text); } catch { return null; }
  const want = new Set(repos.map((r) => r.toLowerCase()));
  let changed = false;
  for (const key of ['packages', 'packages-dev']) {
    for (const p of Array.isArray(lock?.[key]) ? lock[key] : []) {
      const m = String(p?.source?.url ?? '').match(GITHUB_URL);
      if (m && want.has(m[1].toLowerCase()) && p.dist !== undefined) { delete p.dist; changed = true; }
    }
  }
  return changed ? `${JSON.stringify(lock, null, 4)}\n` : null;
}

// The deploy-key repositories (the list's spelling, which the sudo rule names)
// that composer.lock installs from GitHub, each with the owner/name spellings
// its source URLs use, and those URLs as written: git's insteadOf matches a
// URL's start exactly.
export function lockKeyedRepos(text, repos) {
  let lock;
  try { lock = JSON.parse(text); } catch { return []; }
  const listed = new Map(repos.map((r) => [r.toLowerCase(), r]));
  const out = new Map();
  for (const key of ['packages', 'packages-dev']) {
    for (const p of Array.isArray(lock?.[key]) ? lock[key] : []) {
      const m = String(p?.source?.url ?? '').match(GITHUB_URL);
      const r = m && CI_REPO.test(m[1]) && listed.get(m[1].toLowerCase());
      if (r) {
        const k = out.get(r) ?? { names: new Set(), urls: new Set() };
        k.names.add(m[1]); k.urls.add(String(p.source.url));
        out.set(r, k);
      }
    }
  }
  return [...out].map(([repo, k]) => ({ repo, names: [...k.names], urls: [...k.urls] }));
}

const MIRROR_TMP = 'miu-ci-mirror-';
// Copies a run left when Miu stopped mid-run (its finally never ran): older
// than the longest run, they belong to no run. The dashboard calls this at start.
export function sweepMirrorCopies(olderThanMs = (MAX_MINUTES + 30) * 60 * 1000, dir = os.tmpdir()) {
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.startsWith(MIRROR_TMP))) {
    try {
      const entry = path.join(dir, f);
      const st = fs.lstatSync(entry);
      if (!st.isDirectory() || st.uid !== process.getuid?.() || Date.now() - st.mtimeMs <= olderThanMs) continue;
      fs.rmSync(entry, { recursive: true, force: true });
      n++;
    } catch { /* the run may have removed the copy */ }
  }
  return n;
}


const run = (cmd, args, { input, env, maxBuffer = 16 * 1024 * 1024 } = {}) => new Promise((resolve) => {
  const child = execFile(cmd, args, { encoding: 'buffer', maxBuffer, timeout: 600000, env }, (e, stdout, stderr) => resolve({ ok: !e, stdout, stderr: String(stderr ?? ''), error: e }));
  if (input !== undefined) child.stdin.end(input);
});

// A commit on top of ref with each deploy-key repository's bare copy at
// .miu-ci/mirrors/<owner>/<name>.git and the lock change above, for the tar.
// bin/miu-ci-mirror fetches with the key, as its own account, and hands over
// only a bundle. The new objects go to a throwaway object store beside dir's
// (gitEnv, for git archive too), so dir's clone does not grow with each run;
// done() removes it. { ref, notes, gitEnv, done } or { notRun }.
export async function withMirrors(dir, ref, mirrors, env) {
  const user = env.MIU_CI_MIRROR_USER, helper = env.MIU_CI_MIRROR_HELPER;
  if (!user || !helper) return { notRun: `this server reads ${mirrors.join(', ')} with a deploy key, but has no ci-mirror account; run install.sh again` };
  const reserved = await run('git', ['-C', dir, 'ls-tree', '--name-only', ref, '--', '.miu-ci']);
  if (!reserved.ok || reserved.stdout.length) return { notRun: 'the checkout reserves .miu-ci for dependency copies' };
  const objects = await run('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  if (!objects.ok) return { notRun: 'could not find the commit to run' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), MIRROR_TMP));
  const done = () => fs.rmSync(tmp, { recursive: true, force: true });
  const gitEnv = { GIT_OBJECT_DIRECTORY: path.join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: String(objects.stdout).trim() };
  const git = (args, opts = {}) => run('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { ...opts, env: { ...process.env, ...gitEnv, ...(opts.env ?? {}) } });
  const index = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  const notes = [];
  let handed = false;
  try {
    fs.mkdirSync(path.join(tmp, 'objects'));
    if (!(await git(['read-tree', ref], { env: index })).ok) return { notRun: 'could not read the commit to run' };
    const add = async (file, at) => {
      const blob = await git(['hash-object', '-w', '--', file]);
      if (!blob.ok) throw new Error(`could not store ${at}`);
      if (!(await git(['update-index', '--add', '--cacheinfo', `100644,${String(blob.stdout).trim()},${at}`], { env: index })).ok) throw new Error(`could not add ${at}`);
    };
    for (const repo of mirrors) {
      const got = await run('sudo', ['-n', '-H', '-u', user, helper, repo], { maxBuffer: MAX_BUNDLE, env });
      notes.push(...got.stderr.split('\n').filter((l) => l.startsWith('ci-mirror: note: ')).map((l) => `Note: ${l.slice(17)}`));
      if (!got.ok) return { notRun: `could not get ${repo} with the server's deploy key` };
      const bundle = path.join(tmp, 'r.bundle'), bare = path.join(tmp, 'r.git');
      fs.rmSync(bare, { recursive: true, force: true });
      fs.writeFileSync(bundle, got.stdout);
      const ok = (await run('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--bare', bundle, bare])).ok
        && (await run('git', ['-C', bare, '-c', 'core.hooksPath=/dev/null', 'remote', 'remove', 'origin'])).ok
        && (await run('git', ['-C', bare, 'repack', '-a', '-d', '-q'])).ok
        && (await run('git', ['-C', bare, 'pack-refs', '--all'])).ok;
      if (!ok) return { notRun: `the server's copy of ${repo} is not a git bundle` };
      const at = `.miu-ci/mirrors/${repo.toLowerCase()}.git`;
      fs.writeFileSync(path.join(bare, 'refs', '.miu'), 'refs live in packed-refs\n');
      fs.mkdirSync(path.join(bare, 'objects', 'info'), { recursive: true });
      fs.writeFileSync(path.join(bare, 'objects', 'info', '.miu'), '');
      const files = ['HEAD', 'config', 'packed-refs', 'refs/.miu', 'objects/info/.miu', ...fs.readdirSync(path.join(bare, 'objects', 'pack')).filter((f) => /^pack-[0-9a-f]+\.(pack|idx)$/.test(f)).map((f) => `objects/pack/${f}`)];
      for (const f of files) if (fs.existsSync(path.join(bare, f))) await add(path.join(bare, f), `${at}/${f}`);
    }
    const lock = await git(['show', `${ref}:composer.lock`]);
    const changed = lock.ok ? lockWithoutDists(String(lock.stdout), mirrors) : null;
    if (changed) { fs.writeFileSync(path.join(tmp, 'composer.lock'), changed); await add(path.join(tmp, 'composer.lock'), 'composer.lock'); }
    const tree = await git(['write-tree'], { env: index });
    const who = { GIT_AUTHOR_NAME: 'Miu', GIT_AUTHOR_EMAIL: 'miu@localhost', GIT_COMMITTER_NAME: 'Miu', GIT_COMMITTER_EMAIL: 'miu@localhost' };
    const sha = tree.ok && await git(['commit-tree', String(tree.stdout).trim(), '-p', ref, '-m', `Miu CI: ${mirrors.join(', ')} from the server's deploy key`], { env: who });
    if (!sha?.ok) return { notRun: 'could not make the commit with the deploy-key copies' };
    // The bundle and the unpacked copy are in the new pack already.
    for (const f of ['r.bundle', 'r.git', 'composer.lock']) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
    handed = true;
    return { ref: String(sha.stdout).trim(), notes, gitEnv, done };
  } catch (e) {
    return { notRun: String(e.message) };
  } finally {
    if (!handed) done();
  }
}
