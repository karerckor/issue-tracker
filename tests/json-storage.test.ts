import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { jsonStorage, recoverJsonStorageLock } from '../src/storage-json.js';

async function temporaryDirectory(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'issue-tracker-json-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const entrypoint = new URL('../src/storage-json.ts', import.meta.url).href;
function runChild(context: TestContext, directory: string, body: string, args: string[] = []) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { jsonStorage, recoverJsonStorageLock } from ${JSON.stringify(entrypoint)};
    const [directory, ...args] = process.argv.slice(1);
    const open = (lockTimeoutMs = 5000) => jsonStorage({ directory, lockTimeoutMs }).open({ baseDirectory: directory });
    const signalReady = () => process.send('ready');
    const waitForSignal = () => new Promise(resolve => process.once('message', resolve));
    ${body}
  `,
      directory,
      ...args,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    stderr += data;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  const ready = Promise.race([
    new Promise<void>((resolve, reject) =>
      child.once('message', (message) => {
        if (message === 'ready') resolve();
        else reject(new Error('Unexpected child message'));
      }),
    ),
    exited.then(() => {
      throw new Error('Child exited before becoming ready: ' + stderr);
    }),
  ]);
  void ready.catch(() => {});
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return {
    child,
    ready,
    exited,
    async expectSuccess() {
      assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
    },
  };
}

test('reopening JSON storage loads the whole store from the base directory', async (context) => {
  const baseDirectory = await temporaryDirectory(context);
  const adapter = jsonStorage({ directory: 'tracker' });
  const first = await adapter.open({ baseDirectory });
  await first.write(async (tx) => {
    await tx.setRegistry({ formatVersion: 1, schemaEpoch: 4, plugins: {} });
    await tx.insert('core.issues', { id: 'a' });
    await tx.insert('sample.rows', { id: 'b' });
  });
  await first.close();
  const second = await adapter.open({ baseDirectory });
  context.after(() => second.close());
  await second.read(async (tx) => {
    assert.equal((await tx.getRegistry()).schemaEpoch, 4);
    assert.equal((await tx.get('core.issues', 'a'))?.revision, 1);
    assert.equal((await tx.get('sample.rows', 'b'))?.revision, 1);
  });
});

test('opening JSON storage fails on corrupt or unsupported snapshots', async (context) => {
  const directory = await temporaryDirectory(context);
  const adapter = jsonStorage({ directory });
  const storage = await adapter.open({ baseDirectory: directory });
  await storage.write((tx) => tx.insert('core.issues', { id: 'a' }));
  await storage.close();
  const snapshots = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  assert.equal(snapshots.length, 1);
  const snapshot = join(directory, snapshots[0]!);
  const registry = { formatVersion: 1, schemaEpoch: 0, plugins: {} };
  for (const corrupt of [
    '{"registry":',
    JSON.stringify({ registry: { ...registry, formatVersion: 2 }, collections: {} }),
    JSON.stringify({ registry, collections: [] }),
    JSON.stringify({
      registry: {
        ...registry,
        workflow: { initial: 'missing', states: ['open'], transitions: [] },
      },
      collections: {},
    }),
    JSON.stringify({
      registry,
      collections: { 'core.issues': { '': { value: { id: '' }, revision: 1 } } },
    }),
  ]) {
    await writeFile(snapshot, corrupt);
    await assert.rejects(adapter.open({ baseDirectory: directory }), { code: 'StorageError' });
    assert.equal(await readFile(snapshot, 'utf8'), corrupt);
  }
});

test(
  'separate processes serialize concurrent writes without losing updates',
  { timeout: 20000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory }).open({ baseDirectory: directory });
    context.after(() => storage.close());
    await storage.write((tx) => tx.insert('sample.rows', { id: 'counter', count: 0 }));
    const workers = Array.from({ length: 4 }, (_, index) =>
      runChild(
        context,
        directory,
        `
    const storage = await open();
    const start = waitForSignal();
    signalReady();
    await start;
    let calls = 0;
    for (let i = 0; i < 10; i++) {
      await storage.write(async (tx) => {
        calls++;
        const row = await tx.get('sample.rows', 'counter');
        await tx.replace('sample.rows', { id: 'counter', count: row.value.count + 1 }, row.revision);
        await tx.insert('sample.rows', { id: args[0] + '-' + i });
      });
    }
    assert.equal(calls, 10);
    await storage.close();
    process.disconnect();
  `,
        [String(index)],
      ),
    );
    await Promise.all(workers.map((worker) => worker.ready));
    for (const { child } of workers) child.send('start');
    await Promise.all(workers.map((worker) => worker.expectSuccess()));
    await storage.read(async (tx) => {
      assert.deepEqual(await tx.get('sample.rows', 'counter'), {
        value: { id: 'counter', count: 40 },
        revision: 41,
      });
      assert.equal((await tx.query('sample.rows')).items.length, 41);
    });
  },
);

test(
  'a live writer survives timeout and refuses explicit recovery',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory, lockTimeoutMs: 40 }).open({
      baseDirectory: directory,
    });
    context.after(() => storage.close());
    const worker = runChild(
      context,
      directory,
      `
    const storage = await open();
    await storage.write(async (tx) => {
      await tx.insert('sample.rows', { id: 'a' });
      const resume = waitForSignal();
      signalReady();
      await resume;
    });
    await storage.close();
    process.disconnect();
  `,
    );
    await worker.ready;
    await assert.rejects(
      storage.write(() => assert.fail('Contending writer entered')),
      { code: 'StorageBusy' },
    );
    assert.equal(await storage.read((tx) => tx.get('sample.rows', 'a')), undefined);
    await assert.rejects(recoverJsonStorageLock({ directory }), { code: 'StorageBusy' });
    worker.child.send('commit');
    await worker.expectSuccess();
    assert.equal((await storage.read((tx) => tx.get('sample.rows', 'a')))?.revision, 1);
  },
);

test(
  'a process killed immediately before snapshot publication leaves the old commit intact',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory, lockTimeoutMs: 30 }).open({
      baseDirectory: directory,
    });
    context.after(() => storage.close());
    await storage.write((tx) => tx.insert('sample.rows', { id: 'a', count: 1 }));

    const worker = runChild(
      context,
      directory,
      `
    const storage = await open();
    const { default: fs } = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (String(to).endsWith('/snapshot.json')) {
        const resume = waitForSignal();
        signalReady();
        await resume;
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    await storage.write(async (tx) => {
      await tx.replace('sample.rows', { id: 'a', count: 2 });
      await tx.insert('sample.rows', { id: 'b' });
      await tx.setRegistry({ formatVersion: 1, schemaEpoch: 5, plugins: {} });
    });
  `,
    );
    await worker.ready;
    worker.child.kill('SIGKILL');
    assert.deepEqual(await worker.exited, { code: null, signal: 'SIGKILL' });
    await storage.read(async (tx) => {
      assert.equal((await tx.getRegistry()).schemaEpoch, 0);
      assert.deepEqual(await tx.get('sample.rows', 'a'), {
        value: { id: 'a', count: 1 },
        revision: 1,
      });
      assert.equal(await tx.get('sample.rows', 'b'), undefined);
    });
    await assert.rejects(
      storage.write(() => assert.fail('Stale lock was removed automatically')),
      { code: 'StorageBusy' },
    );
    await recoverJsonStorageLock({ directory });
    await storage.write((tx) => tx.insert('sample.rows', { id: 'c' }));
    assert.equal((await storage.read((tx) => tx.get('sample.rows', 'c')))?.revision, 1);
  },
);

test('explicit recovery refuses a foreign owner regardless of lock age', async (context) => {
  const directory = await temporaryDirectory(context);
  const token = '1c2f35c9-a24e-4058-9d6d-ea722a6a22b6';
  const lockDirectory = join(directory, '.lock');
  await mkdir(lockDirectory);
  const ownerFile = join(lockDirectory, token + '.json');
  const owner = JSON.stringify({
    token,
    mode: 'write',
    pid: 2147483647,
    host: hostname() + '-foreign',
  });
  await writeFile(ownerFile, owner);
  await utimes(ownerFile, 0, 0);
  await assert.rejects(recoverJsonStorageLock({ directory }), { code: 'StorageBusy' });
  assert.equal(await readFile(ownerFile, 'utf8'), owner);
});

test(
  'cross-process maintenance blocks existing and new connections between committed steps',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const adapter = jsonStorage({ directory, lockTimeoutMs: 30 });
    const storage = await adapter.open({ baseDirectory: directory });
    context.after(() => storage.close());
    const worker = runChild(
      context,
      directory,
      `
    const storage = await open();
    await storage.maintenance(async (session) => {
      await session.write((tx) => tx.insert('sample.rows', { id: 'first' }));
      const resume = waitForSignal();
      signalReady();
      await resume;
      await session.write((tx) => tx.insert('sample.rows', { id: 'second' }));
    });
    await storage.close();
    process.disconnect();
  `,
    );
    await worker.ready;
    await assert.rejects(
      storage.read(() => assert.fail('Ordinary reader entered')),
      { code: 'StorageBusy' },
    );
    await assert.rejects(
      storage.write(() => assert.fail('Ordinary writer entered')),
      { code: 'StorageBusy' },
    );
    await assert.rejects(adapter.open({ baseDirectory: directory }), { code: 'StorageBusy' });
    await assert.rejects(recoverJsonStorageLock({ directory }), { code: 'StorageBusy' });
    worker.child.send('resume');
    await worker.expectSuccess();
    assert.deepEqual(
      await storage.read(async (tx) =>
        (await tx.query('sample.rows')).items.map(({ value }) => value.id),
      ),
      ['first', 'second'],
    );
  },
);

test('a late recovery cannot remove the next live owner', { timeout: 10000 }, async (context) => {
  const directory = await temporaryDirectory(context);
  const holder = `
    const storage = await open();
    await storage.write(async (tx) => {
      const resume = waitForSignal();
      signalReady();
      await resume;
      await tx.insert('sample.rows', { id: 'new-owner' });
    });
    await storage.close();
    process.disconnect();
  `;
  const crashed = runChild(context, directory, holder);
  await crashed.ready;
  crashed.child.kill('SIGKILL');
  assert.deepEqual(await crashed.exited, { code: null, signal: 'SIGKILL' });

  const recovering = runChild(
    context,
    directory,
    `
    const { default: fs } = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    const unlink = fs.unlink;
    fs.unlink = async (path) => {
      if (String(path).endsWith('.json')) {
        const resume = waitForSignal();
        signalReady();
        await resume;
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    await recoverJsonStorageLock({ directory });
    process.disconnect();
  `,
  );
  await recovering.ready;
  await recoverJsonStorageLock({ directory });
  const live = runChild(context, directory, holder);
  await live.ready;
  recovering.child.send('resume');
  await recovering.expectSuccess();
  await assert.rejects(recoverJsonStorageLock({ directory }), { code: 'StorageBusy' });
  live.child.send('commit');
  await live.expectSuccess();
  const storage = await jsonStorage({ directory }).open({ baseDirectory: directory });
  context.after(() => storage.close());
  assert.equal((await storage.read((tx) => tx.get('sample.rows', 'new-owner')))?.revision, 1);
});

test(
  'recovering crashed maintenance preserves the last completed step',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory, lockTimeoutMs: 30 }).open({
      baseDirectory: directory,
    });
    context.after(() => storage.close());
    const worker = runChild(
      context,
      directory,
      `
    const storage = await open();
    await storage.maintenance(async (session) => {
      await session.write(async (tx) => {
        await tx.insert('sample.rows', { id: 'first' });
        await tx.setRegistry({ formatVersion: 1, schemaEpoch: 1, plugins: {} });
      });
      await session.write(async (tx) => {
        await tx.insert('sample.rows', { id: 'second' });
        const resume = waitForSignal();
        signalReady();
        await resume;
      });
    });
  `,
    );
    await worker.ready;
    worker.child.kill('SIGKILL');
    assert.deepEqual(await worker.exited, { code: null, signal: 'SIGKILL' });
    await assert.rejects(
      storage.read(() => assert.fail('Crashed maintenance guard was ignored')),
      { code: 'StorageBusy' },
    );
    await recoverJsonStorageLock({ directory });
    await storage.read(async (tx) => {
      assert.equal((await tx.getRegistry()).schemaEpoch, 1);
      assert.deepEqual(
        (await tx.query('sample.rows')).items.map(({ value }) => value.id),
        ['first'],
      );
    });
  },
);

test('JSON storage requires a finite nonnegative lock timeout', () => {
  for (const lockTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.1]) {
    assert.throws(() => jsonStorage({ directory: 'tracker', lockTimeoutMs }), {
      code: 'InvalidConfig',
    });
  }
});

function pausedReader(
  context: TestContext,
  directory: string,
  lockTimeoutMs: number,
  expectedCounts: number[],
) {
  return runChild(
    context,
    directory,
    `
    const storage = await open(Number(args[0]));
    const { default: fs } = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    const openFile = fs.open;
    let pause = true;
    fs.open = async (...args) => {
      if (!pause) return openFile(...args);
      pause = false;
      const beforeOpen = waitForSignal();
      signalReady();
      await beforeOpen;
      const file = await openFile(...args);
      const afterOpen = waitForSignal();
      process.send('snapshot opened');
      await afterOpen;
      return file;
    };
    syncBuiltinESMExports();
    const count = await storage.read(async (tx) => (await tx.get('sample.rows', 'a'))?.value.count);
    assert.ok(args.slice(1).map(Number).includes(count));
    await storage.close();
    process.disconnect();
  `,
    [String(lockTimeoutMs), ...expectedCounts.map(String)],
  );
}

async function openPausedSnapshot(worker: ReturnType<typeof pausedReader>) {
  const opened = Promise.race([
    new Promise<unknown>((resolve) => worker.child.once('message', resolve)),
    worker.exited.then(() => {
      throw new Error('Reader exited before opening snapshot');
    }),
  ]);
  worker.child.send('open snapshot');
  assert.equal(await opened, 'snapshot opened');
}

test(
  'ordinary publication does not impose the writer lock timeout on an overlapping reader',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory }).open({ baseDirectory: directory });
    context.after(() => storage.close());
    await storage.write((tx) => tx.insert('sample.rows', { id: 'a', count: 0 }));

    const worker = pausedReader(context, directory, 0, [0, 1]);
    await worker.ready;
    await openPausedSnapshot(worker);
    await storage.write((tx) => tx.replace('sample.rows', { id: 'a', count: 1 }));
    worker.child.send('resume read');
    await worker.expectSuccess();
  },
);

test(
  'a reader straddling a complete maintenance session skips intermediate snapshots',
  { timeout: 10000 },
  async (context) => {
    const directory = await temporaryDirectory(context);
    const storage = await jsonStorage({ directory }).open({ baseDirectory: directory });
    context.after(() => storage.close());
    await storage.write((tx) => tx.insert('sample.rows', { id: 'a', count: 0 }));
    const worker = pausedReader(context, directory, 0, [2]);
    await worker.ready;
    await storage.maintenance(async (session) => {
      await session.write((tx) => tx.replace('sample.rows', { id: 'a', count: 1 }));
      await openPausedSnapshot(worker);
      await session.write((tx) => tx.replace('sample.rows', { id: 'a', count: 2 }));
    });
    worker.child.send('resume read');
    await worker.expectSuccess();
  },
);
