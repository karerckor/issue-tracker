import type {
  StoragePlugin,
  StoreState,
  Awaitable,
  ReadTransaction,
  WriteTransaction,
  MaintenanceSession,
} from '../../src/types.js';
import {
  emptyState,
  createTransaction,
  closeTransaction,
  validateState,
} from '../../src/storage/state.js';
import { clone } from '../../src/schema.js';
import { fail } from '../../src/errors.js';

async function runScopedCallback<T>(fn: () => Awaitable<T>, revoke: () => void): Promise<T> {
  try {
    const result = fn();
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

export function memoryStorage(initial: StoreState = emptyState()): StoragePlugin {
  let state = clone(initial);
  let tail = Promise.resolve();
  let maintaining = false;

  async function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const before = tail;
    let unlock!: () => void;
    tail = new Promise((resolve) => {
      unlock = resolve;
    });
    await before;
    try {
      return await fn();
    } finally {
      unlock();
    }
  }

  return {
    id: 'memory',
    async open() {
      let closed = false;
      const ensureOpen = () => {
        if (closed) fail('TrackerClosed', 'Connection closed');
      };
      const ensureIdle = () => {
        if (maintaining) fail('StorageBusy', 'Maintenance in progress');
      };
      const read = <T>(fn: (tx: ReadTransaction) => Awaitable<T>) => {
        ensureOpen();
        const tx = createTransaction(clone(state));
        return runScopedCallback(
          () => fn(tx),
          () => closeTransaction(tx),
        );
      };
      const write = async <T>(fn: (tx: WriteTransaction) => Awaitable<T>) => {
        ensureOpen();
        const draft = clone(state);
        const tx = createTransaction(draft, true);
        const result = await runScopedCallback(
          () => fn(tx),
          () => closeTransaction(tx),
        );
        validateState(draft);
        state = draft;
        return result;
      };

      return {
        async read(fn) {
          ensureOpen();
          ensureIdle();
          return read(fn);
        },
        async write(fn) {
          ensureOpen();
          ensureIdle();
          return serialized(() => {
            ensureIdle();
            return write(fn);
          });
        },
        async maintenance<T>(fn: (session: MaintenanceSession) => Awaitable<T>) {
          ensureOpen();
          ensureIdle();
          return serialized(async () => {
            maintaining = true;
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
              read: (callback) => enqueue(() => read(callback)),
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
              maintaining = false;
            }
          });
        },
        async close() {
          closed = true;
        },
      };
    },
  };
}
