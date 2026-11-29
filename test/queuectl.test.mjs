import test from 'node:test';
import assert from 'node:assert/strict';
import { modeOf, seedBaseline, queueOrigin, holdReason, nextIndex, pick, dismissal, labelDismissed, labelOf, labelGone, takeNext, pairCandidates, pairCovered } from '../lib/queuectl.mjs';

const auto = { mode: 'auto', paused: false };
const manual = { mode: 'manual', paused: false };

test('auto-test on is auto mode, off is manual', () => {
  assert.equal(modeOf({ autoTest: true }), 'auto');
  assert.equal(modeOf({}), 'auto');
  assert.equal(modeOf({ autoTest: false }), 'manual');
});

test('auto mode starts what Miu queued; manual mode starts only a person\'s pick', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'auto' }, { repo: 'a/b', pr: 2, by: 'github' }, { repo: 'a/b', pr: 3, by: 'person' }, { repo: 'a/b', pr: 4 }];
  assert.equal(nextIndex(line, auto), 0);
  assert.equal(nextIndex(line, manual), 2, 'a label or /miu comment waits in manual mode, like Miu\'s own scan');
  assert.equal(holdReason(line[0], manual), 'manual');
  assert.equal(holdReason(line[1], manual), 'manual', 'the label scan\'s entries do not start on their own in manual mode');
  assert.equal(holdReason(line[1], auto), null);
  assert.equal(holdReason(line[2], manual), null);
  assert.equal(holdReason(line[3], manual), null, 'an entry without a known source stays eligible');
});

test('a failed repository listing seeds its backlog when it recovers', () => {
  const repos = ['a/ok', 'a/down'];
  const online = { repo: 'a/ok', number: 1, headRefOid: 'old' };
  const offline = { repo: 'a/down', number: 1, headRefOid: 'unread' };
  const first = seedBaseline({ autoTest: false, baseline: { 'a/down#1': 'months-old' } }, repos, new Set(['a/ok']), [online, offline]);
  assert.deepEqual(first, { baseline: { 'a/ok#1': 'old' }, baselinePending: ['a/down'], manualListing: true });
  assert.equal(seedBaseline({ ...first, autoTest: true }, repos, new Set(['a/ok']), [online]), null);
  const recovered = seedBaseline({ ...first, autoTest: true }, repos, new Set(repos), [{ ...online, headRefOid: 'new' }, offline]);
  assert.deepEqual(recovered, { baseline: { 'a/ok#1': 'old', 'a/down#1': 'unread' }, baselinePending: [], manualListing: true });
});

test('legacy entries retain their source when loaded in manual mode', () => {
  const line = ['labelled Needs Testing', '/miu from someone', 'new commits', 'a paired PR changed',
    'Miu pushed a fix', 'asked from the dashboard'].map((why) => ({ why, by: queueOrigin({ why }) }));
  assert.deepEqual(line.map((q) => q.by), ['github', 'github', 'auto', 'auto', 'auto', 'person']);
  assert.equal(nextIndex(line, manual), 5);
});

test('paused starts nothing, a person\'s pick included; a held entry waits in either mode', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'person', held: true }, { repo: 'a/b', pr: 2, by: 'person' }];
  assert.equal(nextIndex(line, { ...auto, paused: true }), -1);
  assert.equal(holdReason(line[1], { ...manual, paused: true }), 'paused');
  assert.equal(nextIndex(line, auto), 1);
  assert.equal(holdReason(line[0], auto), 'held');
});

test('pick puts the chosen pull requests first, in order, as a person\'s, and releases a held one', () => {
  const line = [{ repo: 'a/b', pr: 1, by: 'auto' }, { repo: 'a/b', pr: 2, by: 'auto', held: true }, { repo: 'a/b', pr: 3, by: 'auto' }];
  const front = pick(line, [{ repo: 'a/b', pr: 3 }, { repo: 'a/b', pr: 2 }, { repo: 'a/b', pr: 9 }, { repo: 'a/b', pr: 3 }], { full: true, now: 5 });
  assert.deepEqual(line.map((q) => q.pr), [3, 2, 9, 1]);
  assert.equal(front.length, 3);
  assert.ok(front.every((q) => q.by === 'person' && q.held === false && q.full === true));
  assert.equal(line[2].at, 5);
  assert.equal(nextIndex(line, manual), 0);
});

test('a person removing a waiting entry keeps it out at this commit: Miu\'s own and a label\'s', () => {
  assert.deepEqual(dismissal({ by: 'auto' }, 'h1'), { baseline: 'h1' });
  assert.deepEqual(dismissal({ by: 'github', label: 'Needs Testing' }, 'h1'), { baseline: 'h1', label: 'h1' }, 'the label stays on the PR, so the label scan must skip it');
  assert.deepEqual(dismissal({ by: 'person', label: 'Needs Testing' }, 'h1'), { baseline: 'h1', label: 'h1' });
  assert.deepEqual(dismissal({ by: 'person' }, 'h1', true), { baseline: 'h1', label: 'h1' });
  assert.deepEqual(dismissal({ by: 'github', why: '/miu from someone' }, 'h1'), { baseline: 'h1' });
  assert.equal(dismissal({ by: 'github' }, undefined), null);
  const cfg = { labelDismissed: { 'a/b#2': 'h1' } };
  assert.equal(labelDismissed(cfg, 'a/b#2', 'h1'), true);
  assert.equal(labelDismissed(cfg, 'a/b#2', 'h2'), false, 'a new commit asks again');
  assert.equal(labelDismissed({}, 'a/b#2', 'h1'), false);
});

const asks = ['Needs Testing', 'Needs Re-Test'];
const st = () => auto;

test('a label\'s entry whose label came off while it waited is dropped, and the next one starts', async () => {
  const line = [
    { repo: 'a/b', pr: 822, why: 'labelled Needs Re-Test', by: 'github', label: 'Needs Re-Test' },
    { repo: 'a/b', pr: 831, why: 'labelled Needs Re-Test', by: 'github', label: 'Needs Re-Test' },
  ];
  const now = { 822: { state: 'OPEN', labels: ['Miu Tested'] }, 831: { state: 'OPEN', labels: ['Needs Re-Test'] } };
  const read = [];
  const took = await takeNext(line, st, { readPr: async (repo, pr) => { read.push(pr); return now[pr]; }, asks });
  assert.deepEqual(read, [822, 831]);
  assert.equal(took.next.pr, 831, 'the PR that still asks starts');
  assert.deepEqual(took.dropped.map((d) => [d.pr, d.dropWhy]), [[822, 'label removed while queued']]);
  assert.equal(line.length, 0, 'both left the line: one dropped, one started');
});

test('a label\'s entry whose label is still there starts', async () => {
  const line = [{ repo: 'a/b', pr: 7, why: 'labelled Needs Testing', by: 'github', label: 'Needs Testing' }];
  const took = await takeNext(line, st, { readPr: async () => ({ state: 'OPEN', labels: [{ name: 'Needs Testing' }] }), asks });
  assert.equal(took.next.pr, 7);
  assert.deepEqual(took.dropped, []);
});

test('a closed PR\'s label entry goes; an unreadable PR starts as before', async () => {
  const closed = [{ repo: 'a/b', pr: 1, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const t1 = await takeNext(closed, st, { readPr: async () => ({ state: 'CLOSED', labels: ['Needs Testing'] }), asks });
  assert.equal(t1.next, null);
  assert.equal(t1.dropped[0].dropWhy, 'closed while queued');
  const logs = [];
  const unread = [{ repo: 'a/b', pr: 2, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const t2 = await takeNext(unread, st, { readPr: async () => { throw new Error('GitHub 502'); }, asks, log: (m) => logs.push(m) });
  assert.equal(t2.next.pr, 2);
  assert.match(logs[0], /could not read a\/b#2 \(GitHub 502\); starting it/);
});

test('a closed PR is dropped even when a person picked it', async () => {
  const line = [{ repo: 'a/b', pr: 3, by: 'person' }];
  const took = await takeNext(line, st, { readPr: async () => ({ state: 'CLOSED' }), asks });
  assert.equal(took.next, null);
  assert.equal(took.dropped[0].dropWhy, 'closed while queued');
});

test('a person\'s pick, a /miu comment and Miu\'s own scan stay queued when no request label is present', async () => {
  let reads = 0;
  const readPr = async () => { reads += 1; return { state: 'OPEN', labels: [] }; };
  for (const q of [
    { repo: 'a/b', pr: 1, by: 'person', label: 'Needs Testing', why: 'labelled Needs Testing' },
    { repo: 'a/b', pr: 2, by: 'github', label: null, why: 'labelled Needs Testing' },
    { repo: 'a/b', pr: 3, by: 'github', why: '/miu from someone' },
    { repo: 'a/b', pr: 4, by: 'auto', why: 'new commits' },
  ]) {
    const took = await takeNext([q], st, { readPr, asks });
    assert.equal(took.next?.pr, q.pr, `entry ${q.pr} starts`);
  }
  assert.equal(reads, 4, 'each entry is checked for an open PR');
});

test('an entry saved before q.label existed is a label\'s entry by its why', () => {
  assert.equal(labelOf({ by: 'github', why: 'labelled Needs Re-Test' }), 'Needs Re-Test');
  assert.equal(labelOf({ by: 'github', why: '/miu from x' }), null);
  assert.equal(labelOf({ by: 'github', why: 'labelled Needs Re-Test', label: null }), null, 'a /miu comment or a person cleared it');
  assert.equal(labelGone({ by: 'github', why: 'labelled Needs Re-Test' }, { state: 'OPEN', labels: [] }, asks), 'label removed while queued');
});

test('a run that started meanwhile stops the pick before anything leaves the line', async () => {
  let running = false;
  const line = [{ repo: 'a/b', pr: 9, by: 'github', label: 'Needs Testing', why: 'labelled Needs Testing' }];
  const took = await takeNext(line, st, { readPr: async () => { running = true; return { state: 'OPEN', labels: ['Needs Testing'] }; }, asks, busy: () => running });
  assert.equal(took.next, null);
  assert.equal(line.length, 1, 'it keeps its place for the next pump');
});

test('pausing during a request check leaves the entry in the queue', async () => {
  let state = auto;
  const q = { repo: 'a/b', pr: 1, by: 'github', label: 'Needs Testing' };
  const line = [q];
  const readPr = async () => {
    state = { ...auto, paused: true };
    return { state: 'OPEN', labels: [] };
  };
  assert.deepEqual(await takeNext(line, () => state, { readPr, asks }), { next: null, dropped: [] });
  assert.deepEqual(line, [q]);
});

test('a pick made during a label check takes priority and keeps the manual request', async () => {
  const automatic = { repo: 'a/b', pr: 1, by: 'github', label: 'Needs Testing' };
  const line = [automatic];
  const readPr = async (repo, pr) => {
    if (pr === 1) pick(line, [{ repo: 'a/b', pr: 2 }]);
    return { state: 'OPEN', labels: [] };
  };
  const took = await takeNext(line, st, { readPr, asks });
  assert.equal(took.next.pr, 2);
  assert.deepEqual(line, [automatic]);
});

test('promoting an entry during its label check keeps the request', async () => {
  const q = { repo: 'a/b', pr: 1, by: 'github', label: 'Needs Testing' };
  const line = [q];
  const readPr = async () => {
    if (q.by !== 'person') pick(line, [q], { full: true });
    return { state: 'OPEN', labels: [] };
  };
  const took = await takeNext(line, st, { readPr, asks });
  assert.equal(took.next, q);
  assert.equal(q.full, true);
  assert.deepEqual(took.dropped, []);
});

const cfeRun = { name: 'xspeed-hub-643-r3', key: 'o/hub#643', startedAt: 1500, doneAt: 2000, members: [
  { key: 'o/hub#643', sha: 'h3', verdict: 'ok' },
  { key: 'o/free#896', sha: 'f3', verdict: 'ok' },
  { key: 'o/pro#366', sha: 'p3', verdict: 'ok' },
] };
const atRun = { 'o/hub#643': 'h3', 'o/free#896': 'f3', 'o/pro#366': 'p3' };
const headsAt = (over = {}) => (k) => ({ ...atRun, ...over })[k];

test('a PR its pair\'s finished run tested at every head does not start again; the next one does', async () => {
  const line = [
    { repo: 'o/free', pr: 896, by: 'person', at: 1000 },
    { repo: 'o/pro', pr: 366, by: 'person', at: 1000 },
    { repo: 'o/other', pr: 5, by: 'person', at: 1000 },
  ];
  const covered = async (q) => pairCovered(q, headsAt(), [cfeRun]);
  const took = await takeNext(line, st, { readPr: async () => null, asks, covered });
  assert.equal(took.next.pr, 5);
  assert.deepEqual(took.dropped.map((d) => [d.pr, d.dropWhy]), [[896, 'xspeed-hub-643-r3'], [366, 'xspeed-hub-643-r3']]);
  assert.equal(line.length, 0);
});

test('a pair run does not cover a moved head or partner, a full, forced or noted re-run, its own PR, an inconclusive member, or a later entry', () => {
  const q = { repo: 'o/free', pr: 896, at: 1000 };
  assert.equal(pairCovered(q, headsAt(), [cfeRun]), 'xspeed-hub-643-r3');
  assert.equal(pairCovered({ ...q, repo: 'O/Free' }, headsAt(), [cfeRun]), 'xspeed-hub-643-r3', 'repo names compare without case');
  assert.equal(pairCovered(q, headsAt({ 'o/free#896': 'f4' }), [cfeRun]), null, 'new commits on the PR');
  assert.equal(pairCovered(q, headsAt({ 'o/hub#643': 'h4' }), [cfeRun]), null, 'a partner moved: tested against its old commit');
  assert.equal(pairCovered(q, headsAt({ 'o/pro#366': undefined }), [cfeRun]), null, 'a partner head unknown');
  assert.equal(pairCovered({ ...q, full: true }, headsAt(), [cfeRun]), null);
  assert.equal(pairCovered({ ...q, force: true }, headsAt(), [cfeRun]), null);
  assert.equal(pairCovered({ ...q, note: 'check the expiry banner' }, headsAt(), [cfeRun]), null, 'a /miu note the run never read');
  assert.equal(pairCovered({ ...q, at: 1700, by: 'github' }, headsAt(), [cfeRun]), null, 'a request received during the run');
  assert.equal(pairCovered({ ...q, at: 3000 }, headsAt(), [cfeRun]), null, 'queued after the pair run finished: a person wants it again');
  assert.equal(pairCovered({ repo: 'o/hub', pr: 643, at: 1000 }, headsAt(), [cfeRun]), null, 'the run of the PR itself is not a pair cover');
  const unsure = { ...cfeRun, members: cfeRun.members.map((m) => ({ ...m, verdict: 'inconclusive' })) };
  assert.equal(pairCovered(q, headsAt(), [unsure]), null);
  const readOnly = { ...cfeRun, members: cfeRun.members.map((m) => ({ ...m, read_only: true })) };
  assert.equal(pairCovered(q, headsAt(), [readOnly]), null);
  assert.deepEqual(pairCandidates({ ...q, at: 3000 }, [cfeRun]), [], 'no candidate, so no GitHub reads');
});

test('a failing pair check starts the entry, as an unreadable label does', async () => {
  const line = [{ repo: 'o/free', pr: 896, by: 'person', at: 1000 }];
  const took = await takeNext(line, st, { readPr: async () => null, asks, covered: async () => { throw new Error('GitHub down'); } });
  assert.equal(took.next.pr, 896);
});
