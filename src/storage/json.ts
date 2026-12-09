import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fail, TrackerError } from '../errors.js';
import type {
  Awaitable,
  MaintenanceSession,
  ReadTransaction,
  StorageConnection,
  StoragePlugin,
  StoreState,
  WriteTransaction,
} from '../types.js';
import { closeTransaction, createTransaction, emptyState, validateState } from './state.js';

export interface JsonStorageOptions {
  directory: string;
  lockTimeoutMs?: number;
}

type LockMode = 'write' | 'maintenance';
interface LockOwner {
  host: string;
  pid: number;
  token: string;
  mode: LockMode;
}
interface StorePaths {
  directory: string;
  lock: string;
  snapshot: string;
}

const ownerFilename = /^([0-9a-f-]{36})\.json$/;
const readStabilizationTimeoutMs = 5000;

function storePaths(directory: string): StorePaths {
  return { directory, lock: join(directory, '.lock'), snapshot: join(directory, 'snapshot.json') };
}

function checkDirectory(directory: string): void {
  if (typeof directory !== 'string' || directory.length === 0 || directory.includes('\0')) {
    fail('InvalidConfig', 'JSON storage requires a directory path');
  }
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code ?? '');
}

function allowMissing(error: unknown): undefined {
  if (!hasCode(error, 'ENOENT')) throw error;
  return undefined;
}

async function storageIO<T>(message: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw new TrackerError('StorageError', message, {}, { cause });
  }
}

async function readOwner(paths: StorePaths): Promise<LockOwner | undefined> {
  const entries = await storageIO('Could not inspect JSON storage lock', () =>
    readdir(paths.lock).catch(allowMissing),
  );
  if (!entries?.length) return undefined;
  const filename = entries[0]!;
  const token = ownerFilename.exec(filename)?.[1];
  if (entries.length !== 1 || !token) fail('StorageError', 'Invalid JSON storage lock contents');

  const contents = await storageIO('Could not read JSON storage lock owner', () =>
    readFile(join(paths.lock, filename), 'utf8').catch(allowMissing),
  );
  if (contents === undefined) return undefined;
  let owner: Partial<LockOwner> | null;
  try {
    owner = JSON.parse(contents);
  } catch (cause) {
    throw new TrackerError('StorageError', 'Invalid JSON storage lock owner', {}, { cause });
  }
  if (
    !owner ||
    owner.token !== token ||
    typeof owner.host !== 'string' ||
    !owner.host ||
    typeof owner.pid !== 'number' ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid < 1 ||
    owner.pid > 2147483647 ||
    (owner.mode !== 'write' && owner.mode !== 'maintenance')
  ) {
    fail('StorageError', 'Invalid JSON storage lock owner');
  }
  return { token, host: owner.host, pid: owner.pid, mode: owner.mode };
}

async function rejectMaintenance(paths: StorePaths): Promise<void> {
  if ((await readOwner(paths))?.mode === 'maintenance')
    fail('StorageBusy', 'JSON storage maintenance is in progress');
}

async function acquireOwner(
  paths: StorePaths,
  mode: LockMode,
  timeout: number,
): Promise<LockOwner> {
  if (mode === 'write') await rejectMaintenance(paths);
  const owner: LockOwner = { host: hostname(), pid: process.pid, token: randomUUID(), mode };
  const candidate = await storageIO('Could not prepare JSON storage lock', () =>
    mkdtemp(join(paths.directory, '.lock-candidate-')),
  );
  let acquired = false;
  try {
    await storageIO('Could not write JSON storage lock owner', () =>
      writeFile(join(candidate, owner.token + '.json'), JSON.stringify(owner), {
        flag: 'wx',
        mode: 0o600,
      }),
    );

    const deadline = performance.now() + timeout;
    while (true) {
      try {
        // A nonempty directory can only be renamed into this slot when there is no owner.
        await rename(candidate, paths.lock);
        acquired = true;
        return owner;
      } catch (cause) {
        if (!hasCode(cause, 'EEXIST', 'ENOTEMPTY')) {
          throw new TrackerError(
            'StorageError',
            'Could not acquire JSON storage lock',
            {},
            { cause },
          );
        }
      }
      const current = await readOwner(paths);
      if (current?.mode === 'maintenance')
        fail('StorageBusy', 'JSON storage maintenance is in progress');
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        fail('StorageBusy', 'Timed out waiting for JSON storage lock', { timeoutMs: timeout });
      await sleep(Math.min(remaining, 10));
    }
  } finally {
    if (!acquired) await rm(candidate, { recursive: true, force: true }).catch(() => {});
  }
}

async function releaseOwner(paths: StorePaths, owner: LockOwner): Promise<void> {
  // Contending recovery processes can only unlink the token they inspected. A new
  // owner publishes a nonempty directory, so rmdir cannot remove its lock either.
  await storageIO('Could not remove JSON storage lock owner', () =>
    unlink(join(paths.lock, owner.token + '.json')).catch(allowMissing),
  );
  await rmdir(paths.lock).catch(() => {});
}

export async function recoverJsonStorageLock({
  directory,
}: Pick<JsonStorageOptions, 'directory'>): Promise<void> {
  checkDirectory(directory);
  const paths = storePaths(resolve(directory));
  const owner = await readOwner(paths);
  if (!owner) return;
  if (owner.host !== hostname()) {
    fail('StorageBusy', 'JSON storage lock belongs to another host', {
      host: owner.host,
      pid: owner.pid,
    });
  }

  try {
    process.kill(owner.pid, 0);
  } catch (cause) {
    if (hasCode(cause, 'ESRCH')) {
      await releaseOwner(paths, owner);
      return;
    }
    if (!hasCode(cause, 'EPERM')) {
      throw new TrackerError(
        'StorageError',
        'Could not verify JSON storage lock owner',
        {},
        { cause },
      );
    }
  }
  fail('StorageBusy', 'JSON storage lock belongs to a live process', {
    host: owner.host,
    pid: owner.pid,
  });
}

async function withOwner<T>(
  paths: StorePaths,
  mode: LockMode,
  timeout: number,
  run: () => Promise<T>,
): Promise<T> {
  const owner = await acquireOwner(paths, mode, timeout);
  try {
    return await run();
  } finally {
    // Cleanup cannot undo a published snapshot or replace the operation's error.
    await releaseOwner(paths, owner).catch(() => {});
  }
}

function decodeSnapshot(contents: string): StoreState {
  try {
    const state: unknown = JSON.parse(contents);
    validateState(state);
    return state;
  } catch (cause) {
    throw new TrackerError('StorageError', 'Invalid JSON storage snapshot', {}, { cause });
  }
}

async function readSnapshot(paths: StorePaths, lockHeld = false): Promise<StoreState> {
  if (lockHeld) {
    const contents = await storageIO('Could not read JSON storage snapshot', () =>
      readFile(paths.snapshot, 'utf8').catch(allowMissing),
    );
    return contents === undefined ? emptyState() : decodeSnapshot(contents);
  }

  const deadline = performance.now() + readStabilizationTimeoutMs;
  while (true) {
    await rejectMaintenance(paths);
    const file = await storageIO('Could not open JSON storage snapshot', () =>
      open(paths.snapshot, 'r').catch(allowMissing),
    );
    if (!file) {
      await rejectMaintenance(paths);
      return emptyState();
    }
    try {
      const opened = await storageIO('Could not inspect JSON storage snapshot', () =>
        file.stat({ bigint: true }),
      );
      await rejectMaintenance(paths);
      const current = await storageIO('Could not inspect JSON storage snapshot', () =>
        stat(paths.snapshot, { bigint: true }).catch(allowMissing),
      );
      // If a whole maintenance session finished during this read, the opened
      // inode may be an intermediate commit. A matching inode rules that out.
      if (opened.dev === current?.dev && opened.ino === current.ino) {
        const contents = await storageIO('Could not read JSON storage snapshot', () =>
          file.readFile('utf8'),
        );
        return decodeSnapshot(contents);
      }
    } finally {
      await storageIO('Could not close JSON storage snapshot', () => file.close());
    }
    if (performance.now() >= deadline)
      fail('StorageBusy', 'Timed out reading a stable JSON storage snapshot');
  }
}

async function publishSnapshot(paths: StorePaths, state: StoreState): Promise<void> {
  validateState(state);
  const temporary = join(paths.directory, '.snapshot-' + randomUUID() + '.tmp');
  let published = false;
  try {
    await storageIO('Could not publish JSON storage snapshot', async () => {
      await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, paths.snapshot);
      published = true;
    });
  } finally {
    if (!published) await unlink(temporary).catch(() => {});
  }
}

async function runScopedCallback<T>(fn: () => Awaitable<T>, revoke: () => void): Promise<T> {
  try {
    const result = fn();
    // Revoke in the same call stack when the callback completes synchronously.
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      'then' in result &&
      typeof result.then === 'function'
    )
      return await result;
    return result;
  } finally {
    revoke();
  }
}

function callTransaction<T>(
  state: StoreState,
  writable: boolean,
  fn: (tx: WriteTransaction) => Awaitable<T>,
): Promise<T> {
  const tx = createTransaction(state, writable);
  return runScopedCallback(
    () => fn(tx),
    () => closeTransaction(tx),
  );
}

function connect(paths: StorePaths, timeout: number): StorageConnection {
  let closed = false;
  const ensureOpen = () => {
    if (closed) fail('TrackerClosed', 'Storage connection is closed');
  };

  const read = async <T>(
    fn: (tx: ReadTransaction) => Awaitable<T>,
    lockHeld = false,
  ): Promise<T> => {
    const state = await readSnapshot(paths, lockHeld);
    return callTransaction(state, false, fn);
  };
  const write = async <T>(fn: (tx: WriteTransaction) => Awaitable<T>): Promise<T> => {
    const state = await readSnapshot(paths, true);
    const result = await callTransaction(state, true, fn);
    await publishSnapshot(paths, state);
    return result;
  };

  return {
    async read(fn) {
      ensureOpen();
      return read(fn);
    },
    async write(fn) {
      ensureOpen();
      return withOwner(paths, 'write', timeout, () => write(fn));
    },
    async maintenance<T>(fn: (session: MaintenanceSession) => Awaitable<T>) {
      ensureOpen();
      return withOwner(paths, 'maintenance', timeout, async () => {
        let active = true;
        let pending = Promise.resolve();
        const enqueue = <R>(run: () => Promise<R>): Promise<R> => {
          const result = pending.then(() => {
            if (!active) fail('StorageError', 'Maintenance session is closed');
            return run();
          });
          pending = result.then(
            () => {},
            () => {},
          );
          return result;
        };
        const session: MaintenanceSession = {
          read: (callback) => enqueue(() => read(callback, true)),
          write: (callback) => enqueue(() => write(callback)),
        };
        try {
          return await runScopedCallback(
            () => fn(session),
            () => {
              active = false;
            },
          );
        } finally {
          await pending;
        }
      });
    },
    async close() {
      closed = true;
    },
  };
}

export function jsonStorage({
  directory,
  lockTimeoutMs = 5000,
}: JsonStorageOptions): StoragePlugin {
  checkDirectory(directory);
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0) {
    fail('InvalidConfig', 'JSON storage lock timeout must be a nonnegative integer');
  }
  return {
    id: 'json',
    async open({ baseDirectory }) {
      const paths = storePaths(resolve(baseDirectory, directory));
      await storageIO('Could not create JSON storage directory', () =>
        mkdir(paths.directory, { recursive: true, mode: 0o700 }),
      );
      const connection = connect(paths, lockTimeoutMs);
      await connection.read(() => {});
      return connection;
    },
  };
}
