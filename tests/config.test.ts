import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defineConfig, loadConfig } from '../src/config.js';
import { TrackerError } from '../src/errors.js';

const storageDefinition = '{ id: "fixture-storage", async open() { throw new Error("fixture"); } }';
const jsonStorage = { use: './storage.js' };
const secret = 'fixture-private-value';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'issues config '));
  t.after(() => rm(root, { force: true, recursive: true }));
  return {
    root,
    async write(path: string, source: string | object) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, typeof source === 'string' ? source : JSON.stringify(source));
      return file;
    },
  };
}

function redactedError(path: string) {
  return (error: unknown) => {
    assert.ok(error instanceof TrackerError);
    assert.equal(error.code, 'InvalidConfig');
    assert.equal(error.details.path, path);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(JSON.stringify(error), new RegExp(secret));
    assert.doesNotMatch(String(error.stack), new RegExp(secret));
    return true;
  };
}

test('discovers the nearest JSON config and resolves its local TS and installed factories', async (t) => {
  const { root, write } = await fixture(t);
  await write('issues.config.js', 'throw new Error("farther config evaluated")');
  await write('issues.config.ts', 'throw new Error("farther config evaluated")');
  const path = await write('project/issues.config.json', {
    storage: jsonStorage,
    plugins: [{ use: './plugin.ts', options: { enabled: true } }, { use: 'team-rules/plugin' }],
  });
  await write('project/storage.js', `export default () => (${storageDefinition})`);
  await write(
    'project/plugin.ts',
    `
    enum Version { Initial = 1 }
    export default (options: { enabled: boolean }) => ({
      id: 'local', version: '1.0.0', dataVersion: Version.Initial, options,
    });
  `,
  );
  await write('project/node_modules/team-rules/package.json', {
    type: 'module',
    exports: { './plugin': { import: './plugin.js' } },
  });
  await write(
    'project/node_modules/team-rules/plugin.js',
    `
    export default ({ configured = false }) => ({ id: 'installed', version: '1.0.0', dataVersion: 1, options: { configured } });
  `,
  );
  const cwd = join(root, 'project', 'nested', 'directory');
  await mkdir(cwd, { recursive: true });

  const config = await loadConfig({ cwd });

  assert.equal(config.baseDirectory, dirname(path));
  assert.equal(config.storage.id, 'fixture-storage');
  assert.deepEqual(
    config.plugins?.map((plugin) => [plugin.id, plugin.dataVersion, plugin.options]),
    [
      ['local', 1, { enabled: true }],
      ['installed', 1, { configured: false }],
    ],
  );
});

test('loads a JavaScript config with resolved definitions and preserves programmatic values', async (t) => {
  const { root, write } = await fixture(t);
  await write(
    'issues.config.js',
    `
    import storage from './adapter.js';
    export default {
      storage: storage(),
      plugins: [{ id: 'rules', version: '1.0.0', dataVersion: 1 }],
      workflow: { initial: 'todo', states: ['todo'], transitions: [] },
      baseDirectory: 'ignored-for-file-configs',
      generateId: () => 'fixed-id',
    };
  `,
  );
  await write('adapter.js', `export default () => (${storageDefinition})`);

  const config = await loadConfig({ cwd: root });

  assert.equal(config.baseDirectory, root);
  assert.equal(config.storage.id, 'fixture-storage');
  assert.equal(config.plugins?.[0]?.id, 'rules');
  assert.deepEqual(config.workflow, { initial: 'todo', states: ['todo'], transitions: [] });
  assert.equal(config.generateId?.(), 'fixed-id');
});

test('loads an explicit TypeScript config relative to the supplied cwd', async (t) => {
  const { root, write } = await fixture(t);
  await write('issues.config.js', 'throw new Error("discovered config evaluated")');
  await write('issues.config.ts', 'throw new Error("discovered config evaluated")');
  await write(
    'config/custom.ts',
    `
    import { storage } from './adapter.ts';
    const plugins: [] = [];
    export default { storage, plugins };
  `,
  );
  await write('config/adapter.ts', `export const storage = ${storageDefinition}`);

  const config = await loadConfig({ path: './config/custom.ts', cwd: root });

  assert.equal(config.baseDirectory, join(root, 'config'));
  assert.equal(config.storage.id, 'fixture-storage');
  assert.deepEqual(config.plugins, []);
});

test('re-exports defineConfig for programmatic use', () => {
  const config = {
    storage: {
      id: 'fixture-storage',
      async open() {
        throw new Error('fixture');
      },
    },
  };
  assert.equal(defineConfig(config), config);
});

test('rejects ambiguity in the nearest config directory', async (t) => {
  const { root, write } = await fixture(t);
  await write('issues.config.json', {});
  await write('issues.config.js', 'export default {};');

  await assert.rejects(loadConfig({ cwd: root }), { code: 'InvalidConfig', message: /multiple/i });
});

test('reports missing configs for discovery and explicit paths without fallback', async (t) => {
  const { root, write } = await fixture(t);
  await assert.rejects(loadConfig({ cwd: root }), { code: 'ConfigNotFound' });

  await write('issues.config.js', `export default { storage: ${storageDefinition} }`);
  await assert.rejects(loadConfig({ cwd: root, path: `${secret}/missing.ts` }), (error) => {
    assert.ok(error instanceof TrackerError);
    assert.equal(error.code, 'ConfigNotFound');
    assert.doesNotMatch(JSON.stringify(error), new RegExp(secret));
    return true;
  });
});

test('rejects malformed config and descriptor shapes with redacted public errors', async (t) => {
  const { root, write } = await fixture(t);
  await write('storage.js', `export default () => (${storageDefinition})`);
  const malformed: [string | object, string][] = [
    [`{"storage": ${secret}}`, ''],
    [[], ''],
    [{ storage: { options: { secret } } }, '/storage/use'],
    [{ storage: { use: '  ' } }, '/storage/use'],
    [{ storage: { use: 1 } }, '/storage/use'],
    [
      {
        storage: {
          use: `data:text/javascript,${encodeURIComponent(`export default () => (${storageDefinition})`)}`,
        },
      },
      '/storage/use',
    ],
    [{ storage: { ...jsonStorage, options: [secret] } }, '/storage/options'],
    [{ storage: jsonStorage, plugins: null }, '/plugins'],
    [
      { storage: jsonStorage, plugins: [{ use: './plugin.ts', options: null }] },
      '/plugins/0/options',
    ],
  ];
  for (const [index, [source, pointer]] of malformed.entries()) {
    const path = await write(`malformed-${index}.json`, source);
    await assert.rejects(loadConfig({ path, cwd: root }), redactedError(pointer));
  }
});

test('wraps module resolution, evaluation and factory failures and rejects invalid definitions', async (t) => {
  const { root, write } = await fixture(t);
  await write('storage.js', `export default () => (${storageDefinition})`);
  await write('invalid-storage.js', 'export default () => ({ id: "bad-storage", open: "wrong" });');
  await write('invalid-plugin.ts', 'export default () => ({ id: "bad-plugin" });');
  await write('named-only.js', `export const factory = () => (${storageDefinition});`);
  await write(
    'throwing.js',
    'export default async (options) => { throw new Error(options.secret); };',
  );
  await write('broken.ts', `throw new Error('${secret}');`);
  await write('invalid-config.ts', `export default { storage: '${secret}' }`);
  const configs: [object, string][] = [
    [{ storage: { use: `./${secret}/missing.ts` } }, '/storage'],
    [{ storage: { use: './invalid-storage.js' } }, '/storage'],
    [{ storage: jsonStorage, plugins: [{ use: './invalid-plugin.ts' }] }, '/plugins/0'],
    [{ storage: { use: './named-only.js' } }, '/storage'],
    [{ storage: { use: './throwing.js', options: { secret } } }, '/storage'],
  ];
  for (const [index, [source, pointer]] of configs.entries()) {
    const path = await write(`invalid-${index}.json`, source);
    await assert.rejects(loadConfig({ path, cwd: root }), redactedError(pointer));
  }
  for (const [path, pointer] of [
    ['broken.ts', ''],
    ['invalid-config.ts', '/storage'],
  ] as const) {
    await assert.rejects(loadConfig({ path, cwd: root }), redactedError(pointer));
  }
});
