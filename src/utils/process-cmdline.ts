import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * Read a live process's full command line (argv joined by single spaces).
 *
 * Linux reads `/proc/<pid>/cmdline` (NUL-separated) directly: it is a kernel
 * interface identical under glibc and musl, and needs no subprocess. macOS/BSD
 * has no `/proc`, so `ps -p <pid> -o command=` is the real thing there.
 *
 * Returns `''` when the pid is gone, unreadable, or `ps` fails. Callers must
 * treat an empty string as "cannot identify", never as "no arguments" — a
 * zombie's cmdline is empty, and we must not act on a process we cannot name.
 */
export function readProcessCommandLine(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      return raw.replace(/\0+$/, '').split('\0').join(' ').trim();
    } catch {
      return '';
    }
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8', timeout: 5_000 });
  if (ps.error || ps.status !== 0) return '';
  return (ps.stdout || '').trim();
}
