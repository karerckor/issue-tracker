import type { StoreState, WriteTransaction, StoredRecord, StoreRegistry, Query } from '../types.js';
import { assertJson, canonical, clone } from '../schema.js';
import { getPath, queryRecords } from '../query.js';
import { fail } from '../errors.js';
export function emptyState(): StoreState {
  return { registry: { formatVersion: 1, schemaEpoch: 0, plugins: {} }, collections: {} };
}
export function validateState(state: unknown): asserts state is StoreState {
  assertJson(state);
  const s = state as unknown as StoreState;
  const object = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (
    !object(s) ||
    !object(s.registry) ||
    s.registry?.formatVersion !== 1 ||
    !Number.isSafeInteger(s.registry.schemaEpoch) ||
    s.registry.schemaEpoch < 0 ||
    !object(s.registry.plugins) ||
    !object(s.collections)
  )
    fail('StorageError', 'Invalid storage snapshot');
  if (s.registry.workflow !== undefined) {
    const w = s.registry.workflow;
    if (
      !object(w) ||
      typeof w.initial !== 'string' ||
      !Array.isArray(w.states) ||
      !w.states.length ||
      w.states.some((v) => typeof v !== 'string' || !v) ||
      !w.states.includes(w.initial) ||
      new Set(w.states).size !== w.states.length ||
      !Array.isArray(w.transitions) ||
      w.transitions.some(
        (e) =>
          !Array.isArray(e) ||
          e.length !== 2 ||
          !w.states.includes(e[0]) ||
          !w.states.includes(e[1]),
      )
    )
      fail('StorageError', 'Invalid persisted workflow');
  }
  for (const plugin of Object.values(s.registry.plugins)) {
    if (
      !object(plugin) ||
      !Number.isSafeInteger(plugin.dataVersion) ||
      plugin.dataVersion < 1 ||
      !object(plugin.collections) ||
      (plugin.fields !== undefined && !object(plugin.fields))
    )
      fail('StorageError', 'Invalid persisted plugin schema');
    for (const definition of Object.values(plugin.collections))
      if (
        !object(definition) ||
        !object(definition.schema) ||
        (definition.indexes !== undefined &&
          (!Array.isArray(definition.indexes) ||
            definition.indexes.some(
              (index) =>
                !object(index) ||
                !Array.isArray(index.fields) ||
                !index.fields.length ||
                index.fields.some((field) => typeof field !== 'string'),
            )))
      )
        fail('StorageError', 'Invalid collection schema');
  }
  for (const [name, rows] of Object.entries(s.collections)) {
    if (!rows || typeof rows !== 'object' || Array.isArray(rows))
      fail('StorageError', 'Invalid collection', { collection: name });
    for (const [id, row] of Object.entries(rows))
      if (
        !id ||
        !object(row) ||
        !object(row.value) ||
        row.value?.id !== id ||
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1
      )
        fail('StorageError', 'Invalid stored record', { collection: name, id });
  }
  for (const plugin of Object.values(s.registry.plugins))
    for (const [name, definition] of Object.entries(plugin.collections))
      for (const index of definition.indexes ?? [])
        if (index.unique) {
          const seen = new Set<string>();
          for (const row of Object.values(
            Object.hasOwn(s.collections, name) ? s.collections[name]! : {},
          )) {
            const values = index.fields.map((field) => getPath(row.value, field));
            if (values.some((value) => value === undefined)) continue;
            const key = canonical(values);
            if (seen.has(key)) fail('Conflict', 'Unique index conflict', { collection: name });
            seen.add(key);
          }
        }
}
const lifetimes = new WeakMap<object, () => void>();
export function closeTransaction(tx: Readonly<object>): void {
  lifetimes.get(tx)?.();
}
export function createTransaction(state: StoreState, writable = false): WriteTransaction {
  const original = clone(state);
  let active = true;
  const ensure = () => {
    if (!active) fail('StorageError', 'Transaction is closed');
  };
  const canWrite = () => {
    ensure();
    if (!writable) fail('ReadOnly', 'Read-only transaction');
  };
  const rows = (name: string) =>
    Object.hasOwn(state.collections, name) ? state.collections[name]! : undefined;
  const get = (name: string, id: string) => {
    const r = rows(name);
    return r && Object.hasOwn(r, id) ? r[id] : undefined;
  };
  const definitions = () =>
    Object.values(state.registry.plugins).flatMap((p) => Object.entries(p.collections));
  const checkUnique = (name: string, value: Record<string, unknown>) => {
    const definition = definitions().find(([n]) => n === name)?.[1];
    for (const index of definition?.indexes ?? [])
      if (index.unique) {
        const vals = index.fields.map((f) => getPath(value, f));
        if (vals.some((v) => v === undefined)) continue;
        for (const row of Object.values(rows(name) ?? {}))
          if (
            row.value.id !== value.id &&
            index.fields.every((f, i) => getPath(row.value, f) === vals[i])
          )
            fail('Conflict', 'Unique index conflict', { collection: name });
      }
  };
  const put = (
    name: string,
    value: StoredRecord['value'],
    insert: boolean,
    expected?: number,
  ): StoredRecord => {
    canWrite();
    assertJson(value);
    if (typeof value.id !== 'string' || !value.id)
      fail('ValidationError', 'Record needs a nonempty id');
    const prev = get(name, value.id);
    if (insert && prev)
      fail('Conflict', 'Record already exists', { collection: name, id: value.id });
    if (!insert && !prev)
      fail('RecordNotFound', 'Record not found', { collection: name, id: value.id });
    if (expected !== undefined && prev?.revision !== expected)
      fail('Conflict', 'Stale record revision', { collection: name, id: value.id });
    checkUnique(name, value);
    const origRows = Object.hasOwn(original.collections, name)
      ? original.collections[name]
      : undefined;
    const orig = origRows && Object.hasOwn(origRows, value.id) ? origRows[value.id] : undefined;
    const revision = orig
      ? orig.revision + (canonical(orig.value) === canonical(value) ? 0 : 1)
      : 1;
    const row = { value: clone(value), revision };
    if (!Object.hasOwn(state.collections, name))
      Object.defineProperty(state.collections, name, {
        value: {},
        writable: true,
        enumerable: true,
        configurable: true,
      });
    Object.defineProperty(state.collections[name]!, value.id, {
      value: row,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return clone(row);
  };
  const transaction: WriteTransaction = {
    async getRegistry() {
      ensure();
      return clone(state.registry);
    },
    async setRegistry(registry: StoreRegistry) {
      canWrite();
      assertJson(registry);
      state.registry = clone(registry);
    },
    async get(name, id) {
      ensure();
      return clone(get(name, id));
    },
    async query(name: string, query?: Query) {
      ensure();
      return queryRecords(Object.values(rows(name) ?? {}), query);
    },
    async insert(name, value) {
      return put(name, value, true);
    },
    async replace(name, value, expected) {
      return put(name, value, false, expected);
    },
    async remove(name, id, expected) {
      canWrite();
      const prev = get(name, id);
      if (!prev) fail('RecordNotFound', 'Record not found', { collection: name, id });
      if (expected !== undefined && prev.revision !== expected)
        fail('Conflict', 'Stale record revision');
      delete rows(name)![id];
    },
  };
  lifetimes.set(transaction, () => {
    active = false;
  });
  return transaction;
}
export async function collectRecords(
  tx: Pick<WriteTransaction, 'query'>,
  collection: string,
): Promise<StoredRecord[]> {
  const records: StoredRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await tx.query(collection, { limit: 1000, ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return records;
}
