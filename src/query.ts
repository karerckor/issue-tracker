import type { Page, Query, StoredRecord } from './types.js';
import { canonical, clone, assertJson } from './schema.js';
import { fail } from './errors.js';
export function getPath(value: unknown, path: string): unknown {
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part))
      return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}
function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const rank = (v: unknown) =>
    v === undefined
      ? 0
      : v === null
        ? 1
        : typeof v === 'boolean'
          ? 2
          : typeof v === 'number'
            ? 3
            : typeof v === 'string'
              ? 4
              : 5;
  const delta = rank(a) - rank(b);
  if (delta) return delta;
  return a! < b! ? -1 : 1;
}
export function validateQueryShape(query: unknown): asserts query is Query {
  if (!query || typeof query !== 'object' || Array.isArray(query))
    fail('ValidationError', 'Query must be an object');
  const q = query as Query;
  if (
    Object.keys(q).some((key) => !['where', 'orderBy', 'limit', 'cursor'].includes(key)) ||
    (q.where !== undefined && !Array.isArray(q.where)) ||
    (q.orderBy !== undefined && !Array.isArray(q.orderBy)) ||
    (q.cursor !== undefined && typeof q.cursor !== 'string')
  )
    fail('ValidationError', 'Malformed query');
  for (const p of q.where ?? [])
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.field !== 'string' ||
      !p.field ||
      !['eq', 'in', 'contains'].includes(p.op)
    )
      fail('ValidationError', 'Malformed predicate');
  for (const o of q.orderBy ?? [])
    if (!o || typeof o !== 'object' || typeof o.field !== 'string' || !o.field)
      fail('ValidationError', 'Malformed ordering');
}
export function queryRecords<T extends StoredRecord>(records: T[], query: Query = {}): Page<T> {
  validateQueryShape(query);
  const scalar = (v: unknown) =>
    v === null ||
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v));
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    fail('ValidationError', 'limit must be between 1 and 1000');
  const order = query.orderBy ?? [];
  for (const o of order)
    if (!o.field || (o.direction !== undefined && o.direction !== 'asc' && o.direction !== 'desc'))
      fail('ValidationError', 'Invalid ordering');
  const predicates = query.where ?? [];
  for (const p of predicates) {
    assertJson(p.value);
    if (
      !p.field ||
      !['eq', 'in', 'contains'].includes(p.op) ||
      (p.op === 'in' ? !Array.isArray(p.value) || !p.value.every(scalar) : !scalar(p.value))
    )
      fail('ValidationError', 'Invalid predicate');
  }
  const filtered = records.filter((record) =>
    predicates.every((p) => {
      const actual = getPath(record.value, p.field);
      if (p.op === 'eq') return actual === p.value;
      if (p.op === 'in') return (p.value as unknown[]).includes(actual);
      return Array.isArray(actual) && actual.includes(p.value);
    }),
  );
  const sort = [
    ...order,
    ...(!order.some((o) => o.field === 'id') ? [{ field: 'id', direction: 'asc' as const }] : []),
  ];
  for (const record of filtered)
    for (const item of sort) {
      const value = getPath(record.value, item.field);
      if (value !== undefined && !scalar(value))
        fail('ValidationError', 'Cannot sort a nonscalar field', { path: item.field });
    }
  const values = (r: T) => sort.map((o) => getPath(r.value, o.field));
  const compareValues = (a: unknown[], b: unknown[]) => {
    for (let i = 0; i < sort.length; i++) {
      const c = compare(a[i], b[i]) * (sort[i]!.direction === 'desc' ? -1 : 1);
      if (c) return c;
    }
    return 0;
  };
  filtered.sort((a, b) => compareValues(values(a), values(b)));
  const signature = canonical({ where: predicates, orderBy: order });
  let candidates = filtered;
  if (query.cursor !== undefined) {
    let decoded: any;
    try {
      decoded = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
    } catch {
      fail('ValidationError', 'Invalid cursor');
    }
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      decoded.signature !== signature ||
      !Array.isArray(decoded.values) ||
      decoded.values.length !== sort.length
    )
      fail('ValidationError', 'Cursor belongs to a different query');
    for (const wrapper of decoded.values) {
      if (
        !wrapper ||
        typeof wrapper !== 'object' ||
        Array.isArray(wrapper) ||
        (wrapper.missing === true
          ? Object.keys(wrapper).length !== 1
          : !Object.hasOwn(wrapper, 'value') ||
            Object.keys(wrapper).length !== 1 ||
            (wrapper.value !== null &&
              !['string', 'number', 'boolean'].includes(typeof wrapper.value)))
      )
        fail('ValidationError', 'Malformed cursor value');
    }
    const decodedValues = decoded.values.map((v: any) =>
      v.missing === true ? undefined : v.value,
    );
    candidates = filtered.filter((r) => compareValues(values(r), decodedValues) > 0);
  }
  const items = candidates.slice(0, limit);
  const last = items.at(-1);
  const cursor =
    candidates.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            signature,
            values: values(last).map((value) =>
              value === undefined ? { missing: true } : { value },
            ),
          }),
        ).toString('base64url')
      : undefined;
  return { items: clone(items), ...(cursor ? { cursor } : {}) };
}
