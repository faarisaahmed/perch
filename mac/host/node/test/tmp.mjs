// Temporary folders for one test file, all removed when it ends (even when a test fails): test homes made with a bare
// mkdtempSync were never removed, and the developer's temp folder held 1400 of them, 3.5 GB (December 2026).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made = [];
process.once('exit', () => { for (const d of made) try { rmSync(d, { recursive: true, force: true }); } catch {} });

export function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
