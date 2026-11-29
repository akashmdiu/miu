import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readRunReport, runReportName, runReportUrl } from '../lib/run-report.mjs';

test('creates a link to the selected dashboard run', () => {
  assert.equal(runReportUrl('https://miu.example.test', '/runs', '/runs/qa-1'),
    'https://miu.example.test/reports/qa-1');
});

test('refuses hidden names, other directories and untrusted URL shapes', () => {
  for (const name of ['.private', '../a', 'a%2Fb', '..', 'a/b']) {
    assert.equal(runReportName(name), false);
  }
  assert.equal(runReportUrl('https://miu.example.test', '/runs', '/other/qa-1'), null);
  for (const url of ['http://miu.example.test', 'https://user@miu.example.test',
    'https://miu.example.test/path', 'https://miu.example.test?extra']) {
    assert.equal(runReportUrl(url, '/runs', '/runs/qa-1'), null);
  }
});

test('a report read stays inside the run and returns only its report', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miu-reports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, 'safe-run');
  const other = path.join(root, 'other-run');
  fs.mkdirSync(run);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(run, 'report.md'), '# Report');
  fs.writeFileSync(path.join(other, 'report.md'), '# Other report');
  fs.symlinkSync(other, path.join(root, 'alias'));
  assert.equal(readRunReport(root, 'safe-run'), '# Report');
  assert.equal(readRunReport(root, 'alias'), null);
  assert.equal(readRunReport(root, '../safe-run'), null);
  fs.unlinkSync(path.join(run, 'report.md'));
  fs.symlinkSync(path.join(other, 'report.md'), path.join(run, 'report.md'));
  assert.equal(readRunReport(root, 'safe-run'), null);
});
