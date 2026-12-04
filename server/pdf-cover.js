// Runs PDF metadata extraction and cover rendering in a child process.
// Covers are always taken from the first page only, at a reduced width; the
// child is killed if it takes too long so one bad file cannot stall a scan.
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pdf-cover-worker.js');
const RESULT_MARK = '@@PDF_RESULT@@';
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * @returns {Promise<{metadata: object, pageCount: number, cover: boolean}>}
 */
export function inspectPdfInChild(filePath, { coverPath = null, coverWidth = 600, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(WORKER, [filePath, coverPath || '-', String(coverWidth)], {
      execArgv: ['--max-old-space-size=512'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      fn(value);
    };

    const timer = setTimeout(
      () => finish(reject, new Error(`cover generation timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', (err) => finish(reject, err));
    child.on('exit', (code, signal) => {
      if (code === 0) {
        const line = stdout.split('\n').find((entry) => entry.startsWith(RESULT_MARK));
        if (!line) {
          finish(reject, new Error('cover worker returned no result'));
          return;
        }
        try {
          finish(resolve, JSON.parse(line.slice(RESULT_MARK.length)));
        } catch (err) {
          finish(reject, err);
        }
        return;
      }
      const reason = stderr.trim().split('\n').pop() || '';
      finish(reject, new Error(`cover worker exited (${signal || code})${reason ? `: ${reason}` : ''}`));
    });
  });
}
