/**
 * Git workspace fingerprinting and changed-file delta audit.
 * Accurately identifies files modified by a task even in an already-dirty repo.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';

const MAX_HASH_BYTES = 2 * 1024 * 1024;

function runGit(cwd, args, timeoutMs = 10_000) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

export function fileFingerprint(filePath) {
  let info;
  try {
    info = lstatSync(filePath);
  } catch {
    return null;
  }
  if (info.isDirectory()) return null;

  let digest = null;
  if (info.isFile() && info.size <= MAX_HASH_BYTES) {
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.alloc(info.size);
      const bytesRead = info.size > 0 ? readSync(fd, buf, 0, info.size, 0) : 0;
      digest = createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex');
    } catch {
      digest = null;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  return [Math.trunc(info.mtimeMs * 1e6), info.size, digest];
}

export function gitRoot(cwd) {
  const probe = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!probe.ok) return null;
  const root = probe.stdout.replace(/\r?\n$/, '');
  return root || null;
}

export function getGitStatusMap(cwd) {
  if (!cwd) return null;
  const root = gitRoot(cwd);
  if (!root) return null;
  const statusProc = runGit(root, ['status', '--porcelain', '-uall', '-z']);
  if (!statusProc.ok) return null;

  const result = {};
  const parts = statusProc.stdout.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const line = parts[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const relPath = line.slice(3);
    if (code.includes('R') || code.includes('C')) {
      i += 1; // Skip original path in NUL-delimited rename/copy entry.
    }
    result[relPath] = [code, fileFingerprint(path.join(root, relPath))];
  }
  return result;
}

function sameEntry(a, b) {
  if (!a || !b) return false;
  if (a[0] !== b[0]) return false;
  const fa = a[1];
  const fb = b[1];
  if (fa === null && fb === null) return true;
  if (!fa || !fb) return false;
  return fa[0] === fb[0] && fa[1] === fb[1] && fa[2] === fb[2];
}

export function computeGitDelta(cwd, beforeMap) {
  if (!beforeMap || typeof beforeMap !== 'object') {
    return { is_git_repo: false, changed_files: [], diff_stat: '' };
  }
  const afterMap = getGitStatusMap(cwd);
  if (!afterMap) {
    return { is_git_repo: false, changed_files: [], diff_stat: '' };
  }

  const changedFiles = [];
  for (const relPath of Object.keys(afterMap).sort()) {
    const afterEntry = afterMap[relPath];
    const previous = beforeMap[relPath];
    if (!sameEntry(previous, afterEntry)) {
      changedFiles.push({
        path: relPath,
        status: afterEntry[0].trim() || afterEntry[0],
      });
    }
  }
  for (const relPath of Object.keys(beforeMap).sort()) {
    if (!Object.hasOwn(afterMap, relPath)) {
      changedFiles.push({ path: relPath, status: 'reverted_or_committed' });
    }
  }

  const trackedChanged = changedFiles
    .filter((item) => item.status !== '??')
    .map((item) => item.path);
  let diffStat = '';
  if (trackedChanged.length > 0) {
    const root = gitRoot(cwd);
    if (root) {
      const diffProc = runGit(root, ['--literal-pathspecs', 'diff', '--stat', '--', ...trackedChanged]);
      if (diffProc.ok) diffStat = diffProc.stdout.trim();
    }
  }

  return {
    is_git_repo: true,
    changed_files: changedFiles,
    diff_stat: diffStat,
  };
}
