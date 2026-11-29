// What may start from the test queue, and in what order.
//
// Two settings decide it, both kept in runs/.config.json so they survive a
// restart. autoTest true is auto mode: Miu starts what it queued by itself.
// autoTest false is manual mode: Miu still queues new pull requests and new
// commits, but only what a person picked starts. paused: nothing new starts in
// either mode; what is running goes on, and resuming takes the line as it was.
//
// A queue entry: { repo, pr, why, by, held, full, force, note, at, label? }.
// by is 'person' (the dashboard or the CLI), 'github' (a team member's /miu
// comment or request label) or 'auto' (Miu's own scan). Manual mode starts
// only what a person picked on the dashboard or the CLI: Miu's own entries and
// GitHub's (a label or a /miu comment) wait for a person too, so one run at a
// time is a person's choice. held: a person set this one aside; it keeps
// its place and does not
// start until released.

export const modeOf = (cfg) => (cfg.autoTest === false ? 'manual' : 'auto');

// Seed each repository when its first listing succeeds. A failed listing
// leaves that repository pending without holding up the others.
export function seedBaseline(cfg, repos, listed, list) {
  const initial = !cfg.baseline || (!cfg.autoTest && !cfg.manualListing);
  const pending = initial ? repos : cfg.baselinePending ?? [];
  if (!initial && !pending.length) return null;
  const recorded = new Set(pending.filter((repo) => listed.has(repo)));
  if (!initial && !recorded.size) return null;
  const heads = list.filter((p) => recorded.has(p.repo)).map((p) => [`${p.repo}#${p.number}`, p.headRefOid]);
  return {
    baseline: { ...(initial ? {} : cfg.baseline), ...Object.fromEntries(heads) },
    baselinePending: pending.filter((repo) => !recorded.has(repo)),
    manualListing: true,
  };
}

// Older queue entries recorded the source in their reason.
export function queueOrigin(q) {
  if (q.by !== undefined) return q.by;
  if (/^(labelled |\/miu from )/.test(q.why)) return 'github';
  if (['new commits', 'a paired PR changed', 'Miu pushed a fix'].includes(q.why)) return 'auto';
  if (q.why === 'asked from the dashboard') return 'person';
  return undefined;
}

// Why an entry does not start now, or null when it may.
export function holdReason(q, { mode, paused }) {
  if (paused) return 'paused';
  if (q.held) return 'held';
  if (mode === 'manual' && (q.by === 'auto' || q.by === 'github')) return 'manual';
  return null;
}

export const startable = (q, st) => holdReason(q, st) === null;

// Removing a request suppresses its head. A request label already on the
// PR also needs suppressing, since removing a queue entry leaves labels alone.
export function dismissal(q, head, hasRequestLabel = !!labelOf(q)) {
  return head ? { baseline: head, ...(hasRequestLabel ? { label: head } : {}) } : null;
}
export const labelDismissed = (cfg, key, head) => !!head && cfg?.labelDismissed?.[key] === head;

// A label put this entry in the line (q.label, the request label's name), and
// labels can come off while it waits. An entry queued before q.label existed
// says so in its why ("labelled <name>"). null: no label decides (a person's
// pick, a /miu comment, Miu's own scan).
export function labelOf(q) {
  if (q?.label !== undefined) return q.label || null;
  return (q?.by === 'github' || q?.by === undefined) && typeof q.why === 'string' && q.why.startsWith('labelled ') ? q.why.slice(9) : null;
}

// Why a label's entry should go instead of starting, or null when it may start.
// pr: the pull request as GitHub has it now ({ state, labels: [names] }), or
// null when that could not be read: then it starts as before. asks: the
// request label names.
export function labelGone(q, pr, asks) {
  if (!labelOf(q) || q.by === 'person' || !pr) return null;
  if (pr.state && pr.state !== 'OPEN') return 'closed while queued';
  const names = (pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name));
  if (!names.some((l) => asks.includes(l))) return 'label removed while queued';
  return null;
}

// Take the next eligible entry. Confirm it is still open and any request
// label is still present. Read queue state again after GitHub answers.
export async function takeNext(queue, state, { readPr, asks, busy = () => false, covered = async () => null, log = () => {} }) {
  const dropped = [];
  for (;;) {
    const at = nextIndex(queue, state());
    if (at < 0 || busy()) return { next: null, dropped };
    const cand = queue[at];
    const checked = { ...cand };
    let now = null;
    try { now = await readPr(cand.repo, cand.pr); } catch (e) { log(`queue: could not read ${cand.repo}#${cand.pr} (${e.message}); starting it`); }
    let why = now?.state && now.state !== 'OPEN' ? 'closed while queued' : labelGone(cand, now, asks);
    if (!why) { try { why = await covered(cand); } catch (e) { log(`queue: pair check of ${cand.repo}#${cand.pr} failed (${e.message}); starting it`); } }
    if (busy()) return { next: null, dropped };
    const i = queue.indexOf(cand);
    // A person can pause, reorder or promote an entry while GitHub answers.
    if (i < 0 || i !== nextIndex(queue, state())) continue;
    if (Object.keys(cand).some((key) => cand[key] !== checked[key])) continue;
    queue.splice(i, 1);
    if (why) { dropped.push({ ...cand, dropWhy: why }); log(`queue: dropped ${cand.repo}#${cand.pr}: ${why}`); continue; }
    return { next: cand, dropped };
  }
}

// A finished paired run tested every PR of its pair, each at its own head
// (verdict.json members). A queued entry for one of those PRs is covered when
// the run started after the request and every member's head is
// still the commit the run tested: one paired run tests them all. A person's
// full or forced re-run, and an entry with a note (a /miu comment's ask the
// run never read), are never covered. runs: [{ name, key, startedAt, members }].
// headOf(key): that PR's head now, or undefined. -> the covering run's name, or null.
const CONCLUSIVE = new Set(['ok', 'partial', 'not_ok']);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const pairCandidates = (entry, runs) => {
  if (entry.full || entry.force || entry.note) return [];
  const key = `${entry.repo}#${entry.pr}`;
  return runs.filter((r) => !same(r.key, key) && r.startedAt >= (entry.at ?? 0)
    && (r.members ?? []).some((m) => same(m.key, key) && !m.read_only && CONCLUSIVE.has(m.verdict)));
};
export function pairCovered(entry, headOf, runs) {
  const hit = pairCandidates(entry, runs).find((r) => r.members.every((m) => { const h = headOf(m.key); return !!h && h === m.sha; }));
  return hit?.name ?? null;
}

// The first entry that may start, or -1.
export const nextIndex = (queue, st) => queue.findIndex((q) => startable(q, st));

// Put the picked pull requests at the front of the line, in the order given,
// as a person's pick: they start in either mode. Changes queue in place.
export function pick(queue, picks, { full = false, now = Date.now() } = {}) {
  const front = [];
  for (const { repo, pr } of picks) {
    if (front.some((q) => q.repo === repo && q.pr === pr)) continue;
    const i = queue.findIndex((q) => q.repo === repo && q.pr === pr);
    const q = i > -1 ? queue.splice(i, 1)[0] : { repo, pr, why: 'started from the dashboard', full: false, force: false, note: '', at: now };
    q.by = 'person';
    q.at = now;
    q.held = false;
    if (full) q.full = true;
    front.push(q);
  }
  queue.unshift(...front);
  return front;
}
