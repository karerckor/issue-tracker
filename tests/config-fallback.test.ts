import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { TrackerError } from '../src/errors.js';
import { createTracker } from '../src/index.js';

async function foreignProject(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'issues-external-'));
  context.after(() => rm(root, { force: true, recursive: true }));
  return {
    root,
    async write(path: string, value: string | object) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
      return file;
    },
  };
}

const storage = {
  use: '@karerckor-dev/issue-tracker/storage-json',
  options: { directory: 'tracker-data' },
};
const statuses = { use: '@karerckor-dev/issue-tracker/plugins/default-statuses' };

test('ordinary CommonJS configs keep the native top-level receiver', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'commonjs' });
  await write('issues.config.js', `Object.assign(this, { storage: { id: 'local', open() {} } });`);

  assert.equal((await loadConfig({ cwd: root })).storage.id, 'local');
});

test('ordinary ESM configs keep native require visibility and import.meta.resolve', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'module' });
  await write(
    'issues.config.js',
    `
      // An unrelated marker should not activate tracker resolution: '@karerckor-dev/issue-tracker/storage-json'.
      const marker = '@karerckor-dev/issue-tracker/storage-json';
      const builtin = 'node:path';
      await import(builtin);
      export default {
        storage: { id: typeof require, open() {} },
        generateId: () => import.meta.resolve('./future.json'),
      };
    `,
  );

  const config = await loadConfig({ cwd: root });
  assert.equal(config.storage.id, 'undefined');
  assert.equal(
    config.generateId?.(),
    pathToFileURL(join(await realpath(root), 'future.json')).href,
  );
});

test('ordinary cyclic JavaScript configs initialize once', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'module' });
  await write(
    'issues.config.js',
    `
      import { appendFileSync } from 'node:fs';
      import { storage } from './helper.js';
      export function makeStorage() { return { id: 'local', open() {} }; }
      appendFileSync(new URL('./calls', import.meta.url), 'once\\n');
      export default { storage };
    `,
  );
  await write(
    'helper.js',
    `import { makeStorage } from './issues.config.js'; export const storage = makeStorage();`,
  );

  await loadConfig({ cwd: root });
  assert.equal(await readFile(join(root, 'calls'), 'utf8'), 'once\n');
});

test('concurrent native JavaScript configs share pending module evaluation', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'module' });
  await write(
    'issues.config.js',
    `
      import { appendFileSync } from 'node:fs';
      appendFileSync(new URL('./calls', import.meta.url), 'once\\n');
      await new Promise((resolve) => setTimeout(resolve, 25));
      export default { storage: { id: 'local', open() {} } };
    `,
  );

  await Promise.all([loadConfig({ cwd: root }), loadConfig({ cwd: root })]);
  assert.equal(await readFile(join(root, 'calls'), 'utf8'), 'once\n');
});

test('active Node conditions select project SDK exports in native and fallback configs', async (context) => {
  const { root, write } = await foreignProject(context);
  const sdk = 'node_modules/@karerckor-dev/issue-tracker';
  await write('package.json', { type: 'module' });
  await write(join(sdk, 'package.json'), {
    name: '@karerckor-dev/issue-tracker',
    type: 'module',
    exports: {
      './storage-json': { development: './dev.js', import: './regular.js' },
      './plugins/default-statuses': { import: { development: './statuses.js' } },
    },
  });
  await write(join(sdk, 'dev.js'), `export default { id: 'development', open() {} };`);
  await write(join(sdk, 'regular.js'), `export default { id: 'regular', open() {} };`);
  await write(
    join(sdk, 'statuses.js'),
    `export default () => ({ id: 'development-statuses', version: '1.0.0', dataVersion: 1 });`,
  );
  const imports = `
    import storage from '@karerckor-dev/issue-tracker/storage-json';
    import statuses from '@karerckor-dev/issue-tracker/plugins/default-statuses';
  `;
  await write('native.js', imports + 'export default { storage, plugins: [statuses()] };');
  const mixed =
    imports +
    `
    const sdk = '@karerckor-dev/issue-tracker/plugin';
    const { defineConfig } = await import(sdk);
    export default defineConfig({ storage, plugins: [statuses()] });
  `;
  await write('mixed.js', mixed);
  await write('mixed.ts', mixed);
  const loader = new URL('../src/config.ts', import.meta.url).href;
  const run = promisify(execFile);
  for (const path of ['native.js', 'mixed.js', 'mixed.ts']) {
    const useEnvironment = path === 'mixed.js';
    const { stdout } = await run(
      process.execPath,
      [
        ...(useEnvironment ? [] : ['--conditions=development']),
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { loadConfig } from ${JSON.stringify(loader)};
       const [cwd, path] = process.argv.slice(1);
       const config = await loadConfig({cwd, path});
       process.stdout.write(JSON.stringify([config.storage.id, config.plugins[0].id]));`,
        root,
        path,
      ],
      useEnvironment ? { env: { ...process.env, NODE_OPTIONS: '--conditions="development"' } } : {},
    );
    assert.deepEqual(JSON.parse(stdout), ['development', 'development-statuses'], path);
  }
});

test('requires a valid working directory for discovered and explicit configs', async (context) => {
  const { root, write } = await foreignProject(context);
  const configFile = await write('issues.config.json', { storage, plugins: [statuses] });
  const regularFile = await write('not-a-directory', 'ordinary file');

  for (const cwd of [join(root, 'missing'), regularFile]) {
    for (const path of [undefined, configFile]) {
      await assert.rejects(loadConfig({ cwd, path }), {
        code: 'InvalidConfig',
        details: { path: '/cwd' },
      });
    }
  }
  await assert.rejects(stat(join(root, 'tracker-data')), { code: 'ENOENT' });
});

test('foreign JSON config resolves the running package and local TS factories', async (context) => {
  const { root, write } = await foreignProject(context);
  const configPath = await write('project/issues.config.json', {
    storage,
    plugins: [statuses, { use: './rules.ts' }],
  });
  await write(
    'project/rules.ts',
    `
      enum Version { Initial = 1 }
      export default async () => {
        const { definePlugin } = await import('@karerckor-dev/issue-tracker/plugin');
        return definePlugin({ id: 'foreign-rules', version: '1.0.0', dataVersion: Version.Initial });
      };
    `,
  );
  const cwd = join(root, 'project', 'nested');
  await mkdir(cwd);

  const config = await loadConfig({ cwd });

  assert.equal(config.storage.id, 'json');
  assert.equal(config.baseDirectory, dirname(configPath));
  assert.deepEqual(
    config.plugins?.map((plugin) => plugin.id),
    ['default-statuses', 'foreign-rules'],
  );
  assert.ok(config.baseDirectory);
  const connection = await config.storage.open({ baseDirectory: config.baseDirectory });
  context.after(() => connection.close());
  assert.ok((await stat(join(root, 'project', 'tracker-data'))).isDirectory());
});

for (const extension of ['js', 'ts']) {
  test(`foreign ${extension.toUpperCase()} config resolves the running package's own exports`, async (context) => {
    const { root, write } = await foreignProject(context);
    await write('project/package.json', { type: 'module' });
    await write(
      `project/config/settings.${extension}`,
      `
        import { defineConfig } from '@karerckor-dev/issue-tracker';
        import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';
        import defaultStatuses from '@karerckor-dev/issue-tracker/plugins/default-statuses';
        import rules from './rules.ts';
        export default defineConfig({
          storage: jsonStorage({ directory: 'tracker-data' }),
          plugins: [defaultStatuses(), rules()],
        });
      `,
    );
    await write(
      'project/config/rules.ts',
      `
        import { definePlugin } from '@karerckor-dev/issue-tracker/plugin';
        import { emptyState } from '@karerckor-dev/issue-tracker/storage';
        export default () => definePlugin({
          id: 'local-rules', version: '1.0.0', dataVersion: emptyState().registry.formatVersion,
        });
      `,
    );

    const config = await loadConfig({
      cwd: join(root, 'project'),
      path: `config/settings.${extension}`,
    });

    assert.equal(config.storage.id, 'json');
    assert.equal(config.baseDirectory, join(root, 'project', 'config'));
    assert.deepEqual(
      config.plugins?.map((plugin) => plugin.id),
      ['default-statuses', 'local-rules'],
    );
  });
}

test('foreign CommonJS config resolves tracker exports and a local SDK re-export', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'commonjs' });
  await write(
    'issues.config.js',
    `
      const { defineConfig } = require('@karerckor-dev/issue-tracker');
      const { jsonStorage } = require('@karerckor-dev/issue-tracker/storage-json');
      const defaultStatuses = require('@karerckor-dev/issue-tracker/plugins/default-statuses').default;
      const localRules = require('./rules.cjs');
      module.exports = defineConfig({
        storage: jsonStorage({ directory: 'tracker-data' }),
        plugins: [defaultStatuses(), localRules()],
        generateId: () => ((require) => require('@karerckor-dev/issue-tracker'))((id) => id),
      });
    `,
  );
  await write('sdk.cjs', `module.exports = require('@karerckor-dev/issue-tracker/plugin');`);
  await write(
    'rules.cjs',
    `
      const { definePlugin } = require('./sdk.cjs');
      module.exports = () => definePlugin({ id: 'local-rules', version: '1.0.0', dataVersion: 1 });
    `,
  );

  const config = await loadConfig({ cwd: root });

  assert.equal(config.baseDirectory, root);
  assert.equal(config.storage.id, 'json');
  assert.deepEqual(
    config.plugins?.map((plugin) => plugin.id),
    ['default-statuses', 'local-rules'],
  );
  assert.equal(config.generateId?.(), '@karerckor-dev/issue-tracker');
});

test('foreign ESM config resolves computed tracker imports', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'module' });
  await write(
    'issues.config.js',
    `
      const specifier = '@karerckor-dev/issue-tracker/storage-json';
      const { jsonStorage } = await import(specifier);
      export default { storage: jsonStorage({ directory: 'tracker-data' }) };
    `,
  );

  assert.equal((await loadConfig({ cwd: root })).storage.id, 'json');
});

test('foreign CommonJS config resolves computed requires and preserves a shadowed require', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('package.json', { type: 'commonjs' });
  await write(
    'issues.config.js',
    `
      const specifier = '@karerckor-dev/issue-tracker/storage-json';
      const { jsonStorage } = require(specifier);
      module.exports = {
        storage: jsonStorage({ directory: 'tracker-data' }),
        generateId: () => ((require) => require(specifier))((id) => id),
      };
    `,
  );

  const config = await loadConfig({ cwd: root });
  assert.equal(config.storage.id, 'json');
  assert.equal(config.generateId?.(), '@karerckor-dev/issue-tracker/storage-json');
});

test('a local ESM plugin factory resolves a delayed computed SDK import', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('issues.config.json', { storage, plugins: [{ use: './rules.mjs' }] });
  await write(
    'rules.mjs',
    `
      export default async () => {
        const sdk = '@karerckor-dev/issue-tracker/plugin';
        const { definePlugin } = await import(sdk);
        return definePlugin({ id: 'esm-rules', version: '1.0.0', dataVersion: 1 });
      };
    `,
  );

  const config = await loadConfig({ cwd: root });
  assert.equal(config.plugins?.[0]?.id, 'esm-rules');
});

test('descriptors sharing a local JavaScript module evaluate it once', async (context) => {
  const { root, write } = await foreignProject(context);
  const rules = { use: './rules.mjs' };
  await write('issues.config.json', { storage, plugins: [rules, rules] });
  await write(
    'rules.mjs',
    `
      let count = 0;
      export default () => ({ id: 'rules-' + ++count, version: '1.0.0', dataVersion: 1 });
    `,
  );

  const config = await loadConfig({ cwd: root });
  assert.deepEqual(
    config.plugins?.map((plugin) => plugin.id),
    ['rules-1', 'rules-2'],
  );
});

async function installProjectCopy(
  write: Awaited<ReturnType<typeof foreignProject>>['write'],
  directory: string,
) {
  await write(join(directory, 'package.json'), {
    name: '@karerckor-dev/issue-tracker',
    type: 'module',
    exports: {
      './storage-json': { import: './storage.js' },
      './plugins/default-statuses': { import: './statuses.js' },
    },
  });
  await write(
    join(directory, 'storage.js'),
    `export default function storage() { return { id: 'project-json', async open() {} }; }`,
  );
  await write(
    join(directory, 'statuses.js'),
    `export default function statuses() { return { id: 'project-statuses', version: '2.0.0', dataVersion: 2 }; }`,
  );
}

test('project-local package exports win for JSON descriptors', async (context) => {
  const { root, write } = await foreignProject(context);
  await installProjectCopy(write, 'node_modules/@karerckor-dev/issue-tracker');
  await write('issues.config.json', { storage, plugins: [statuses] });

  const config = await loadConfig({ cwd: root });

  assert.equal(config.storage.id, 'project-json');
  assert.equal(config.plugins?.[0]?.id, 'project-statuses');
});

test('a project copy nearest to a local TS plugin wins over the running package', async (context) => {
  const { root, write } = await foreignProject(context);
  await installProjectCopy(write, 'rules/node_modules/@karerckor-dev/issue-tracker');
  await write('issues.config.json', { storage, plugins: [{ use: './rules/local.ts' }] });
  await write(
    'rules/local.ts',
    `
      import statuses from '@karerckor-dev/issue-tracker/plugins/default-statuses';
      const plugin: ReturnType<typeof statuses> = statuses();
      export default () => plugin;
    `,
  );

  const config = await loadConfig({ cwd: root });

  assert.equal(config.storage.id, 'json');
  assert.equal(config.plugins?.[0]?.id, 'project-statuses');
});

test('delayed computed plugin imports fall back per export and keep a nearer project installation', async (context) => {
  const { root, write } = await foreignProject(context);
  await installProjectCopy(write, 'rules/node_modules/@karerckor-dev/issue-tracker');
  await write('issues.config.json', { storage, plugins: [statuses, { use: './rules/local.ts' }] });
  await write(
    'rules/local.ts',
    `
      const storageSdk = '@karerckor-dev/issue-tracker/storage';
      const statusesModule = '@karerckor-dev/issue-tracker/plugins/default-statuses';
      export default () => ({
        id: 'rules', version: '1.0.0', dataVersion: 1,
        commands: { inspect: {
          mode: 'read', input: {type: 'object'}, output: {type: 'object'},
          async handler() {
            const { emptyState } = await import(storageSdk);
            const { default: statuses } = await import(statusesModule);
            return { format: emptyState().registry.formatVersion, statuses: statuses().id };
          },
        } },
      });
    `,
  );

  const tracker = await createTracker(await loadConfig({ cwd: root }));
  context.after(() => tracker.close());
  assert.deepEqual((await tracker.execute('rules.inspect', {})).data, {
    format: 1,
    statuses: 'project-statuses',
  });
});

test('a project copy nearest to a local CommonJS plugin uses its require export', async (context) => {
  const { root, write } = await foreignProject(context);
  const directory = 'rules/node_modules/@karerckor-dev/issue-tracker';
  await write(join(directory, 'package.json'), {
    name: '@karerckor-dev/issue-tracker',
    type: 'module',
    exports: {
      './plugins/default-statuses': { import: './statuses.js', require: './statuses.cjs' },
    },
  });
  await write(
    join(directory, 'statuses.js'),
    `throw new Error('Require selected the import condition');`,
  );
  await write(
    join(directory, 'statuses.cjs'),
    `module.exports = () => ({ id: 'project-require-statuses', version: '2.0.0', dataVersion: 2 });`,
  );
  await write('issues.config.json', { storage, plugins: [{ use: './rules/local.cjs' }] });
  await write(
    'rules/local.cjs',
    `
      const { definePlugin } = require('@karerckor-dev/issue-tracker/plugin');
      const statuses = require('@karerckor-dev/issue-tracker/plugins/default-statuses');
      module.exports = () => definePlugin(statuses());
    `,
  );

  const config = await loadConfig({ cwd: root });

  assert.equal(config.storage.id, 'json');
  assert.equal(config.plugins?.[0]?.id, 'project-require-statuses');
});

test('foreign descriptors cannot fall back to private files or dependencies of the loader', async (context) => {
  const { root, write } = await foreignProject(context);
  await write('local-storage.js', `export default () => ({ id: 'fixture', async open() {} });`);
  for (const [index, use] of [
    'ajv',
    '@karerckor-dev/issue-tracker/../errors.js',
    '@karerckor-dev/issue-tracker/internal-secret',
  ].entries()) {
    const path = await write(`config-${index}.json`, {
      storage: { use: './local-storage.js' },
      plugins: [{ use, options: { credential: 'fixture-secret' } }],
    });
    await assert.rejects(loadConfig({ cwd: root, path }), (error: unknown) => {
      assert.ok(error instanceof TrackerError);
      assert.equal(error.message, 'Could not load the descriptor module');
      assert.equal(error.code, 'InvalidConfig');
      assert.deepEqual(error.details, { path: '/plugins/0' });
      assert.doesNotMatch(JSON.stringify(error), /fixture-secret|internal-secret/);
      return true;
    });
  }
});
