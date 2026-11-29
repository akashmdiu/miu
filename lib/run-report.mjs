import path from 'node:path';
import fs from 'node:fs';

export const runReportName = (name) => typeof name === 'string' && /^[\w-][\w.-]{0,179}$/.test(name);

export function runReportUrl(publicUrl, runsDir, runDir) {
  const directory = path.resolve(runDir);
  const name = path.basename(directory);
  if (path.dirname(directory) !== path.resolve(runsDir) || !runReportName(name)) return null;
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || url.pathname !== '/') return null;
    return new URL(`/reports/${encodeURIComponent(name)}`, url).href;
  } catch {
    return null;
  }
}

export function readRunReport(runsDir, name) {
  if (!runReportName(name)) return null;
  let fd;
  try {
    const run = path.join(fs.realpathSync(runsDir), name);
    if (!fs.lstatSync(run).isDirectory()) return null;
    fd = fs.openSync(path.join(run, 'report.md'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 5 * 1024 * 1024) return null;
    const buffer = Buffer.alloc(info.size);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
