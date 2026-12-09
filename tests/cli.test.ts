import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../.bin/issues', import.meta.url));
const storage = new URL('../dist/storage-json.js', import.meta.url).href;
const statuses = new URL('../dist/plugins/default-statuses.js', import.meta.url).href;

async function directory(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'issues-cli-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return cwd;
}

async function project(t: TestContext, failClose = false) {
  const cwd = await directory(t);
  const configuration = `
    import { dir as consoleDir, log as consoleLog } from 'node:console';
    import { jsonStorage } from ${JSON.stringify(storage)};
    import { defaultStatuses } from ${JSON.stringify(statuses)};
    console.log('fixture config loaded');
    consoleLog('fixture named log');
    const text = { type: 'string' };
    const empty = { type: 'object', additionalProperties: false };
    const storage = jsonStorage({ directory: 'store' });
    const open = storage.open;
    if (${failClose}) {
      storage.open = async context => {
        const connection = await open(context);
        const close = connection.close;
        connection.close = async () => {
          await close();
          throw new Error('test close failure');
        };
        return connection;
      };
    }
    export default {
      storage,
      plugins: [defaultStatuses(), {
        id: 'example',
        version: '1.0.0',
        dataVersion: 1,
        options: { secret: 'private-cli-fixture' },
        commands: {
          echo: {
            mode: 'read',
            input: {
              type: 'object',
              properties: {
                text, count: { type: 'number' }, enabled: { type: 'boolean' },
                choice: { enum: ['20', 'false'] }, items: { type: 'array' },
                payload: { type: 'object' },
              },
              required: ['text', 'count', 'enabled', 'choice', 'items', 'payload'],
              additionalProperties: false,
            },
            output: { type: 'object' },
            handler(input, ctx) {
              console.info('example.echo called');
              console.dir({ command: 'example.echo' });
              consoleDir({ command: 'example.named' });
              return { ...input, actor: ctx.call.actor ?? null };
            },
          },
          scalar: {
            mode: 'read',
            input: { $ref: '#/definitions/value', definitions: { value: { type: 'integer' } } },
            output: { type: 'integer' },
            handler(input) { return input; },
          },
          reject: {
            mode: 'read',
            input: empty,
            output: empty,
            async handler() {
              const { TrackerError } = await import('./plugin-sdk-errors.mjs');
              throw new TrackerError('ExampleRejected', 'Example plugin rejected the request', { limit: 3 });
            },
          },
          partial: {
            mode: 'action',
            input: empty,
            output: empty,
            async handler(_, ctx) {
              await ctx.execute('issues.create', { id: 'partial', title: 'Partial', author: 'Ada' });
              console.log('action child committed');
              if (!ctx.call.signal.aborted) {
                await new Promise(resolve => ctx.call.signal.addEventListener('abort', resolve));
              }
              return {};
            },
          },
        },
        computed: {
          summary: { schema: text, resolve: snapshot => snapshot.issue.title + ' summary' },
          inspector: { schema: text, resolve: (_, ctx) => ctx.call.actor ?? 'anonymous' },
        },
        hooks: {
          afterCommit: [{
            async handler(notification, ctx) {
              if (!notification.changedIssues.some(change => change.id === 'completed')) return;
              console.log('write committed');
              if (!ctx.call.signal.aborted) {
                await new Promise(resolve => ctx.call.signal.addEventListener('abort', resolve));
              }
            },
          }],
        },
      }],
    };
  `;
  await writeFile(join(cwd, 'issues.config.js'), configuration);
  return cwd;
}

function run(cwd: string, args: string[], input?: string) {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', input, timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

function success(cwd: string, args: string[], input?: string) {
  const { status, stdout, stderr } = run(cwd, args, input);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
}

function failure(cwd: string, args: string[], status = 2) {
  const result = run(cwd, args);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, '');
  return JSON.parse(result.stderr.trim().split('\n').at(-1)!);
}

test('help and version run from an empty directory', async (t) => {
  const cwd = await directory(t);
  const help = run(cwd, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /issues init/);
  const version = run(cwd, ['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  assert.deepEqual(await readdir(cwd), []);
});

test('init writes a portable config and protects existing config files', async (t) => {
  const cwd = await directory(t);
  const config = join(cwd, 'issues.config.json');
  success(cwd, ['init', '--storage-dir', 'project-issues']);
  assert.deepEqual(await readdir(cwd), ['issues.config.json']);
  const initial = await readFile(config, 'utf8');
  assert.deepEqual(JSON.parse(initial).storage.options, { directory: 'project-issues' });
  assert.equal(failure(cwd, ['init'], 1).code, 'ConfigExists');
  assert.equal(await readFile(config, 'utf8'), initial);
  assert.equal(
    success(cwd, ['create', '--title', 'First', '--author', 'Ada']).changedIssues.length,
    1,
  );
  assert.ok((await readdir(cwd)).includes('project-issues'));

  const other = await project(t);
  assert.equal(failure(other, ['init'], 1).code, 'ConfigExists');
  assert.deepEqual(await readdir(other), ['issues.config.js']);
});

test('init requires its selected working directory to exist as a directory', async (t) => {
  const cwd = await directory(t);
  await writeFile(join(cwd, 'file'), '');
  for (const invalid of ['missing', 'file']) {
    const error = failure(cwd, ['--cwd', invalid, 'init', '--config', `../${invalid}.json`], 1);
    assert.equal(error.code, 'InvalidConfig');
  }
  assert.deepEqual(await readdir(cwd), ['file']);
});

test('reads project metadata without opening storage or printing plugin options', async (t) => {
  const cwd = await project(t);
  const child = join(cwd, 'nested');
  await mkdir(child);
  const description = success(child, ['describe']);
  assert.equal(description.storage.id, 'json');
  assert.equal(
    description.plugins.find((plugin: { id: string }) => plugin.id === 'example').id,
    'example',
  );
  assert.ok(description.commands['example.echo']);
  assert.ok(description.computed['example.summary']);
  assert.ok(success(child, ['plugins']).some((plugin: { id: string }) => plugin.id === 'example'));
  assert.ok(success(child, ['commands'])['issues.create']);
  assert.ok(success(child, ['help', 'example.echo']).input.properties.count);
  assert.ok(success(child, ['commands', 'create']).input.properties.author);
  assert.ok(success(child, ['schema']).fields);
  assert.doesNotMatch(JSON.stringify(description), /private-cli-fixture/);
  assert.deepEqual(await readdir(cwd), ['issues.config.js', 'nested']);
});

test('uses cwd and explicit config to create, read and query issues', async (t) => {
  const cwd = await directory(t);
  const root = await project(t);
  await mkdir(join(root, 'work'));
  const opts = [
    '--cwd',
    join(root, 'work'),
    '--config',
    '../issues.config.js',
    '--actor',
    'CLI User',
  ];
  const result = success(cwd, [
    'create',
    ...opts,
    '--id',
    'test-1',
    '--title',
    '123',
    '--body=',
    '--author',
    'Ada',
  ]);
  assert.deepEqual(result, {
    data: { id: 'test-1' },
    changedIssues: [{ id: 'test-1', revision: 1 }],
    warnings: [],
  });
  const get = success(cwd, [...opts, 'get', 'test-1']);
  assert.equal(get.issue.title, '123');
  assert.equal(get.issue.author, 'Ada');
  assert.equal(get.computed, undefined);
  assert.deepEqual(
    success(cwd, [
      'get',
      'test-1',
      '--computed',
      'example.summary,example.inspector',
      '--computed=example.summary',
      ...opts,
    ]).computed,
    { 'example.summary': '123 summary', 'example.inspector': 'CLI User' },
  );
  assert.deepEqual(
    success(cwd, ['get', '--computed', 'example.summary', ...opts, '--', 'test-1']).computed,
    { 'example.summary': '123 summary' },
  );
  const file = join(root, 'work', 'query.json');
  await writeFile(file, JSON.stringify({ where: [{ field: 'title', op: 'eq', value: '123' }] }));
  assert.deepEqual(success(cwd, [...opts, 'list', '--input-file', 'query.json']).items, [get]);
  assert.deepEqual(await readdir(join(root, 'work')), ['query.json']);
  assert.deepEqual(await readdir(cwd), []);
});

test('reads issue IDs that start with hyphens after the option delimiter', async (t) => {
  const cwd = await directory(t);
  success(cwd, ['init']);
  for (const id of ['--example', '--']) {
    success(cwd, ['create', `--id=${id}`, '--title', 'Flag-like ID', '--author', 'Ada']);
    assert.equal(success(cwd, ['get', '--', id]).issue.id, id);
  }
});

test('dispatches declared command flags with their schema types and keeps diagnostics on stderr', async (t) => {
  const cwd = await project(t);
  const result = run(cwd, [
    '--actor=Reader',
    'exec',
    'example.echo',
    '--text=false',
    '--count',
    '-2.5',
    '--enabled',
    'false',
    '--choice',
    '20',
    '--items',
    '[1,"2"]',
    '--payload',
    '{"key":true}',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /fixture config loaded/);
  assert.match(result.stderr, /fixture named log/);
  assert.match(result.stderr, /example.echo called/);
  assert.match(result.stderr, /command: 'example\.echo'/);
  assert.match(result.stderr, /command: 'example\.named'/);
  assert.deepEqual(JSON.parse(result.stdout), {
    data: {
      text: 'false',
      count: -2.5,
      enabled: false,
      choice: '20',
      items: [1, '2'],
      payload: { key: true },
      actor: 'Reader',
    },
    changedIssues: [],
    warnings: [],
  });
});

test('accepts a referenced scalar command input through stdin or a JSON argument', async (t) => {
  const cwd = await project(t);
  assert.equal(success(cwd, ['example.scalar', '--stdin'], '42\n').data, 42);
  assert.equal(success(cwd, ['exec', 'example.scalar', '--input=-4']).data, -4);
});

test('rejects invalid arguments before opening storage', async (t) => {
  const cwd = await project(t);
  const cases = [
    ['exec', 'example.unknown'],
    ['create', '--bogus', 'x'],
    ['create', '--input', '{"title":3,"author":"Ada"}'],
    ['create', '--title', 'First'],
    ['create', '--input', '{bad'],
    ['create', '--input', '{}', '--author', 'Ada'],
    ['create', '--input', '{}', '--stdin'],
    ['create', '--input-file', 'missing.json'],
    ['list', '--input', '{"limit":0}'],
    ['list', '--cursor', 'bad'],
    ['list', '--input', '{"where":[{"field":"title","op":"in","value":"wrong"}]}'],
    ['get', 'test-id', '--computed', 'example.missing'],
    ['workflow', '--input', '{"statusMap":{"todo":1}}'],
    ['migrate', '--typo'],
    ['describe', '--typo'],
  ];
  for (const args of cases) assert.equal(typeof failure(cwd, args).code, 'string', args.join(' '));
  assert.deepEqual(await readdir(cwd), ['issues.config.js']);
});

test('reports domain errors separately from usage errors', async (t) => {
  const cwd = await project(t);
  assert.equal(failure(cwd, ['get', 'missing'], 1).code, 'IssueNotFound');
  const empty = await directory(t);
  assert.equal(failure(empty, ['describe'], 1).code, 'ConfigNotFound');
});

test('rejects unknown query fields before opening storage', async (t) => {
  const cwd = await project(t);
  const error = failure(cwd, ['list', '--input', '{"orderBy":[{"field":"fields.unknown.value"}]}']);
  assert.equal(error.code, 'ValidationError');
  assert.deepEqual(await readdir(cwd), ['issues.config.js']);
});

test('preserves a domain error from a plugin using its own SDK module', async (t) => {
  const cwd = await project(t);
  await copyFile(new URL('../dist/errors.js', import.meta.url), join(cwd, 'plugin-sdk-errors.mjs'));
  assert.deepEqual(failure(cwd, ['example.reject'], 1), {
    code: 'ExampleRejected',
    message: 'Example plugin rejected the request',
    details: { limit: 3 },
  });
});

test('runs workflow changes and migrations only when requested', async (t) => {
  const cwd = await directory(t);
  success(cwd, ['init']);
  success(cwd, ['create', '--id', 'old', '--title', 'Old status', '--author', 'Ada']);
  const file = join(cwd, 'issues.config.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  config.workflow = { initial: 'queued', states: ['queued'], transitions: [] };
  await writeFile(file, JSON.stringify(config));
  assert.deepEqual(success(cwd, ['describe']).workflow.states, ['queued']);
  assert.equal(failure(cwd, ['get', 'old'], 1).code, 'WorkflowChangeRequired');
  success(cwd, ['workflow', '--input', '{"statusMap":{"todo":"queued"}}']);
  assert.equal(success(cwd, ['get', 'old']).issue.status, 'queued');
  assert.equal(success(cwd, ['migrate']).steps, 0);
});

async function interrupt(
  t: TestContext,
  cwd: string,
  args: string[],
  marker: string,
  expectedStatus = 130,
) {
  const child = spawn(bin, args, { cwd, stdio: 'pipe' });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  let stderr = '';
  let sentSignal = false;
  child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
    if (!sentSignal && stderr.includes(marker)) sentSignal = child.kill('SIGINT');
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.ok(sentSignal, stderr);
  assert.equal(status, expectedStatus, stderr);
  return { stdout, stderr };
}

test(
  'cancels a stdin read without waiting for the writer to close',
  { timeout: 5000 },
  async (t) => {
    const cwd = await project(t);
    const result = await interrupt(t, cwd, ['example.scalar', '--stdin'], 'fixture config loaded');
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)!).code, 'Aborted');
    assert.deepEqual(await readdir(cwd), ['issues.config.js']);
  },
);

test(
  'preserves receipts from committed child commands when an action is cancelled',
  { timeout: 5000 },
  async (t) => {
    const cwd = await project(t);
    const result = await interrupt(t, cwd, ['example.partial'], 'action child committed');
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr.trim().split('\n').at(-1)!);
    assert.equal(error.code, 'ActionFailed');
    assert.equal(error.details.causeCode, 'Aborted');
    assert.deepEqual(error.details.receipts, [{ changedIssues: [{ id: 'partial', revision: 1 }] }]);
    assert.equal(success(cwd, ['get', 'partial']).revision, 1);
  },
);

test(
  'reports success when interrupted during an after-commit hook',
  { timeout: 5000 },
  async (t) => {
    const cwd = await project(t);
    const result = await interrupt(
      t,
      cwd,
      ['create', '--id', 'completed', '--title', 'Committed write', '--author', 'Ada'],
      'write committed',
      0,
    );
    assert.deepEqual(JSON.parse(result.stdout).changedIssues, [{ id: 'completed', revision: 1 }]);
    assert.equal(success(cwd, ['get', 'completed']).revision, 1);
  },
);

test('keeps a successful write receipt when cleanup fails', async (t) => {
  const cwd = await project(t, true);
  const result = run(cwd, [
    'create',
    '--id',
    'committed',
    '--title',
    'Committed',
    '--author',
    'Ada',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).changedIssues, [{ id: 'committed', revision: 1 }]);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)!).code, 'CleanupError');
});
