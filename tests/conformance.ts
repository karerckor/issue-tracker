import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type {
  StorageConnection,
  StoredRecord,
  StoreRegistry,
  WriteTransaction,
} from '../src/storage.js';

const registry: StoreRegistry = {
  formatVersion: 1,
  schemaEpoch: 1,
  plugins: {
    sample: {
      dataVersion: 1,
      collections: {
        'sample.rows': {
          schema: { type: 'object' },
          indexes: [{ fields: ['key', 'scope'], unique: true }],
        },
      },
    },
  },
};

export function storageConformance(
  name: string,
  connect: (context: TestContext) => Promise<StorageConnection>,
): void {
  test(name + ' rejects adding a unique index over duplicate existing keys', async (context) => {
    const storage = await connect(context);
    await storage.write(async (tx) => {
      await tx.insert('sample.rows', { id: 'a', key: 'same', scope: 1 });
      await tx.insert('sample.rows', { id: 'b', key: 'same', scope: 1 });
    });
    await assert.rejects(
      storage.write((tx) => tx.setRegistry(registry)),
      { code: 'Conflict' },
    );
    assert.equal((await storage.read((tx) => tx.getRegistry())).schemaEpoch, 0);
  });
  test(name + ' commits and rolls back registry and records together', async (context) => {
    const storage = await connect(context);
    const canceled = new Error('cancel');
    await assert.rejects(
      storage.write(async (tx) => {
        await tx.setRegistry(registry);
        await tx.insert('core.issues', { id: 'a' });
        await tx.insert('sample.rows', { id: 'b' });
        throw canceled;
      }),
      canceled,
    );
    await storage.read(async (tx) => {
      assert.equal((await tx.getRegistry()).schemaEpoch, 0);
      assert.equal(await tx.get('core.issues', 'a'), undefined);
      assert.equal(await tx.get('sample.rows', 'b'), undefined);
    });

    await storage.write(async (tx) => {
      await tx.setRegistry(registry);
      await tx.insert('core.issues', { id: 'a' });
      await tx.insert('sample.rows', { id: 'b' });
    });
    await storage.read(async (tx) => {
      assert.deepEqual(await tx.getRegistry(), registry);
      assert.deepEqual(await tx.get('core.issues', 'a'), { value: { id: 'a' }, revision: 1 });
      assert.deepEqual(await tx.get('sample.rows', 'b'), { value: { id: 'b' }, revision: 1 });
    });
  });

  test(name + ' honors revisions and unique indexes for prototype-like IDs', async (context) => {
    const storage = await connect(context);
    const row = { id: '__proto__', key: 'first', scope: 2 };
    await storage.write(async (tx) => {
      await tx.setRegistry(registry);
      assert.equal((await tx.insert('sample.rows', row)).revision, 1);
      await assert.rejects(tx.insert('sample.rows', row), { code: 'Conflict' });
      await assert.rejects(tx.insert('sample.rows', { ...row, id: 'constructor' }), {
        code: 'Conflict',
      });
      await tx.insert('sample.rows', { ...row, id: 'constructor', scope: 1 });
      assert.equal(await tx.get('sample.rows', 'toString'), undefined);
    });

    await storage.write(async (tx) => {
      assert.equal(
        (await tx.replace('sample.rows', { scope: 2, key: 'first', id: '__proto__' }, 1)).revision,
        1,
      );
      assert.equal((await tx.replace('sample.rows', { ...row, key: 'second' }, 1)).revision, 2);
    });
    await storage.write(async (tx) => {
      await assert.rejects(tx.replace('sample.rows', row, 1), { code: 'Conflict' });
      await assert.rejects(tx.remove('sample.rows', row.id, 1), { code: 'Conflict' });
      await tx.remove('sample.rows', row.id, 2);
      await assert.rejects(tx.replace('sample.rows', row), { code: 'RecordNotFound' });
      await assert.rejects(tx.remove('sample.rows', row.id), { code: 'RecordNotFound' });
    });
    assert.equal(await storage.read((tx) => tx.get('sample.rows', row.id)), undefined);
  });

  test(name + ' filters and paginates with stable scalar ordering', async (context) => {
    const storage = await connect(context);
    await storage.write(async (tx) => {
      await tx.insert('sample.rows', { id: 'c', tags: ['bug'] });
      await tx.insert('sample.rows', { id: 'n', rank: null, tags: [] });
      await tx.insert('sample.rows', { id: 'b', rank: 1, tags: ['bug'] });
      await tx.insert('sample.rows', { id: 'a', rank: 1, tags: ['feature'] });
      await tx.insert('sample.rows', { id: 's', rank: '1', tags: ['bug'] });
    });
    await storage.read(async (tx) => {
      const byRank = [{ field: 'rank' }];
      const ids = (page: Awaited<ReturnType<typeof tx.query>>) =>
        page.items.map(({ value }) => value.id);
      const first = await tx.query('sample.rows', { orderBy: byRank, limit: 3 });
      assert.deepEqual(ids(first), ['c', 'n', 'a']);
      assert.ok(first.cursor);
      const second = await tx.query('sample.rows', {
        orderBy: byRank,
        limit: 3,
        cursor: first.cursor,
      });
      assert.deepEqual(ids(second), ['b', 's']);
      assert.equal(second.cursor, undefined);
      assert.deepEqual(
        ids(await tx.query('sample.rows', { orderBy: [{ field: 'rank', direction: 'desc' }] })),
        ['s', 'a', 'b', 'n', 'c'],
      );
      assert.deepEqual(
        ids(
          await tx.query('sample.rows', {
            where: [
              { field: 'rank', op: 'eq', value: 1 },
              { field: 'tags', op: 'contains', value: 'bug' },
            ],
          }),
        ),
        ['b'],
      );
      assert.deepEqual(
        ids(
          await tx.query('sample.rows', {
            where: [{ field: 'rank', op: 'in', value: [null, '1'] }],
          }),
        ),
        ['n', 's'],
      );
    });
  });

  test(
    name + ' gives ongoing reads an isolated snapshot while writes commit',
    { timeout: 5000 },
    async (context) => {
      const storage = await connect(context);
      await storage.write((tx) => tx.insert('sample.rows', { id: 'a', count: 0 }));
      let reading!: () => void;
      let resume!: () => void;
      const started = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const resumeRead = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const read = storage.read(async (tx) => {
        reading();
        await resumeRead;
        const row = await tx.get('sample.rows', 'a');
        assert.equal(row?.value.count, 0);
        assert.ok(row);
        row.value.count = 8;
        assert.equal((await tx.get('sample.rows', 'a'))?.value.count, 0);
      });
      try {
        await Promise.race([started, read]);
        await storage.write((tx) => tx.replace('sample.rows', { id: 'a', count: 1 }));
      } finally {
        resume();
        await read;
      }
      assert.equal(
        await storage.read(async (tx) => (await tx.get('sample.rows', 'a'))?.value.count),
        1,
      );
    },
  );

  test(
    name + ' holds maintenance exclusion across independently committed steps',
    async (context) => {
      const storage = await connect(context);
      await assert.rejects(
        storage.maintenance(async (session) => {
          await session.write(async (tx) => {
            await tx.setRegistry(registry);
            await tx.insert('sample.rows', { id: 'first' });
          });
          await assert.rejects(
            storage.read(() => assert.fail('Ordinary reader entered')),
            { code: 'StorageBusy' },
          );
          await assert.rejects(
            storage.write(() => assert.fail('Ordinary writer entered')),
            { code: 'StorageBusy' },
          );
          assert.equal((await session.read((tx) => tx.getRegistry())).schemaEpoch, 1);
          await session.write(async (tx) => {
            await tx.insert('sample.rows', { id: 'second' });
            throw new Error('step failed');
          });
        }),
        /step failed/,
      );
      assert.deepEqual(
        await storage.read(async (tx) =>
          (await tx.query('sample.rows')).items.map(({ value }) => value.id),
        ),
        ['first'],
      );
    },
  );

  test(name + ' rejects operations on a closed connection', async (context) => {
    const storage = await connect(context);
    await storage.close();
    for (const operation of [storage.read, storage.write, storage.maintenance]) {
      await assert.rejects(
        operation.call(storage, () => assert.fail('Closed connection entered')),
        { code: 'TrackerClosed' },
      );
    }
  });

  test(name + ' expires transaction handles when their callbacks settle', async (context) => {
    const storage = await connect(context);
    const reader = await storage.read((tx) => tx);
    await assert.rejects(reader.getRegistry(), { code: 'StorageError' });

    const committed = await storage.write((tx) => tx);
    await assert.rejects(committed.insert('sample.rows', { id: 'outside' }), {
      code: 'StorageError',
    });

    let failed!: WriteTransaction;
    await assert.rejects(
      storage.write((tx) => {
        failed = tx;
        throw new Error('transaction failed');
      }),
      /transaction failed/,
    );
    await assert.rejects(failed.insert('sample.rows', { id: 'outside' }), { code: 'StorageError' });
  });

  test(
    name + ' revokes synchronous transaction handles before detached microtasks',
    async (context) => {
      const storage = await connect(context);
      let detached!: Promise<StoredRecord>;
      await storage.write((tx) => {
        detached = new Promise((resolve, reject) => {
          queueMicrotask(() => {
            void tx.insert('sample.rows', { id: 'outside' }).then(resolve, reject);
          });
        });
        void detached.catch(() => {});
      });
      await assert.rejects(detached, { code: 'StorageError' });
      assert.equal(await storage.read((tx) => tx.get('sample.rows', 'outside')), undefined);
    },
  );

  test(
    name + ' rejects queued steps after a synchronous maintenance callback returns',
    async (context) => {
      const storage = await connect(context);
      let detached!: Promise<StoredRecord>;
      await storage.maintenance((session) => {
        detached = session.write((tx) => tx.insert('sample.rows', { id: 'outside' }));
        void detached.catch(() => {});
      });
      await assert.rejects(detached, { code: 'StorageError' });
      assert.equal(await storage.read((tx) => tx.get('sample.rows', 'outside')), undefined);
    },
  );

  test(
    name + ' rejects retained maintenance handles after the session returns',
    async (context) => {
      const storage = await connect(context);
      const retained = await storage.maintenance(async (session) => {
        await session.write((tx) => tx.insert('sample.rows', { id: 'inside' }));
        return session;
      });
      await assert.rejects(
        retained.read(() => assert.fail('Expired session read ran')),
        { code: 'StorageError' },
      );
      await assert.rejects(
        retained.write(() => assert.fail('Expired session write ran')),
        { code: 'StorageError' },
      );
      assert.equal((await storage.read((tx) => tx.get('sample.rows', 'inside')))?.revision, 1);
    },
  );
}
