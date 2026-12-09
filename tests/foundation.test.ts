import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertJson, schema, validate } from '../src/schema.js';
import { queryRecords } from '../src/query.js';
import type { StoredRecord } from '../src/types.js';

test('JSON boundary rejects lossy values and validates schemas without coercion', () => {
  for (const value of [undefined, NaN, Infinity, new Date(), { a: undefined }]) {
    assert.throws(() => assertJson(value), { code: 'ValidationError' });
  }
  const cyclic: any = {};
  cyclic.self = cyclic;
  assert.throws(() => assertJson(cyclic), { code: 'ValidationError' });
  const s = schema<{ count: number }>({
    type: 'object',
    properties: { count: { type: 'number' } },
    required: ['count'],
    additionalProperties: false,
  });
  assert.throws(() => validate(s, { count: '2' }), { code: 'ValidationError' });
  validate(s, { count: 2 });
});

test('portable queries distinguish types, missing/null and stable pagination', () => {
  const rows: StoredRecord[] = [
    { value: { id: 'a', rank: null, tags: ['bug'] }, revision: 1 },
    { value: { id: 'b', rank: 1, tags: [] }, revision: 1 },
    { value: { id: 'c', tags: ['bug'] }, revision: 1 },
    { value: { id: 'd', rank: '1', tags: [] }, revision: 1 },
  ];
  const first = queryRecords(rows, { orderBy: [{ field: 'rank', direction: 'asc' }], limit: 2 });
  assert.deepEqual(
    first.items.map((r) => r.value.id),
    ['c', 'a'],
  );
  const next = queryRecords(rows, {
    orderBy: [{ field: 'rank', direction: 'asc' }],
    limit: 2,
    cursor: first.cursor,
  });
  assert.deepEqual(
    next.items.map((r) => r.value.id),
    ['b', 'd'],
  );
  assert.deepEqual(
    queryRecords(rows, { where: [{ field: 'rank', op: 'eq', value: 1 }] }).items.map(
      (r) => r.value.id,
    ),
    ['b'],
  );
  assert.deepEqual(
    queryRecords(rows, { where: [{ field: 'tags', op: 'contains', value: 'bug' }] }).items.map(
      (r) => r.value.id,
    ),
    ['a', 'c'],
  );
});

test('malformed cursor values always report a validation error', () => {
  for (const value of [null, {}, { signature: '{}', values: [null] }]) {
    const cursor = Buffer.from(JSON.stringify(value)).toString('base64url');
    assert.throws(() => queryRecords([{ value: { id: 'a' }, revision: 1 }], { cursor }), {
      code: 'ValidationError',
    });
  }
});
test('portable query refuses nonscalar sorting and operands', () => {
  const rows = [
    { value: { id: 'a', nested: { x: 1 } }, revision: 1 },
    { value: { id: 'b', nested: { x: 1 } }, revision: 1 },
  ];
  assert.throws(() => queryRecords(rows, { orderBy: [{ field: 'nested' }], limit: 1 }), {
    code: 'ValidationError',
  });
  assert.throws(
    () => queryRecords(rows, { where: [{ field: 'id', op: 'in', value: [{}] as any }] }),
    { code: 'ValidationError' },
  );
});
test('malformed query containers and paths produce typed errors', () => {
  for (const query of [
    null,
    [],
    { where: {} },
    { where: [{ field: 1, op: 'eq', value: 'a' }] },
    { orderBy: {} },
    { cursor: 5 },
  ])
    assert.throws(() => queryRecords([{ value: { id: 'a' }, revision: 1 }], query as any), {
      code: 'ValidationError',
    });
});
