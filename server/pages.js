// Client of the pages worker: starts it on demand, stops it when idle and
// replaces it when it crashes or hangs.
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pages-worker.js');
const TIMEOUT_MS = 120_000;
const IDLE_MS = 5 * 60_000;

let worker = null;
let nextId = 1;

function startWorker() {
  const child = fork(WORKER, [], { serialization: 'advanced' });
  const pending = new Map();
  const current = { child, pending, idleTimer: null };

  const fail = (message) => {
    if (worker === current) worker = null;
    clearTimeout(current.idleTimer);
    for (const job of pending.values()) job.settle(() => job.reject(new Error(message)));
    pending.clear();
  };
  child.on('message', ({ id, result, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    job.settle(() => (error ? job.reject(new Error(error)) : job.resolve(result)));
    if (!pending.size) {
      current.idleTimer = setTimeout(() => {
        if (worker === current) worker = null;
        child.disconnect();
      }, IDLE_MS);
      current.idleTimer.unref();
    }
  });
  child.on('error', (err) => fail(err.message));
  child.on('exit', (code, signal) => fail(`lettura interrotta (${signal || code})`));
  return current;
}

function request(operation, args) {
  worker ||= startWorker();
  const { child, pending, idleTimer } = worker;
  clearTimeout(idleTimer);
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    pending.set(id, {
      resolve,
      reject,
      settle: (done) => {
        clearTimeout(timer);
        done();
      },
    });
    child.send({ id, operation, args });
  });
}

/**
 * Metadata and page count of a comic or DjVu file; with coverPath, its first
 * page is also saved there as the cover.
 * @returns {Promise<{metadata: object, pageCount: number, cover: boolean}>}
 */
export function inspectPages(file, { coverPath = null } = {}) {
  return request('inspect', { file, coverPath });
}

/** @returns {Promise<{data: Uint8Array, contentType: string}>} page `number`, from 1 */
export function readPage(file, number) {
  return request('page', { file, number });
}
