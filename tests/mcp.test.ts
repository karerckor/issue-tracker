import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Ajv } from 'ajv';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../.bin/issues-mcp', import.meta.url));
const longCommand = 'scores.' + 'x'.repeat(65);
const otherLongCommand = longCommand + 'other';
const secret = 'fixture-options-private-token';

async function project(t: TestContext, configName = 'issues.config.ts', ownPluginExport = false) {
  const root = await mkdtemp(join(tmpdir(), 'issues mcp '));
  const clients: (() => Promise<void>)[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map((close) => close()));
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  if (ownPluginExport) {
    const localPackage = join(root, 'node_modules', '@karerckor-dev', 'issue-tracker');
    await mkdir(localPackage, { recursive: true });
    await writeFile(
      join(localPackage, 'package.json'),
      JSON.stringify({
        type: 'module',
        exports: { './plugin': './plugin.js' },
      }),
    );
    await copyFile(new URL('../dist/errors.js', import.meta.url), join(localPackage, 'plugin.js'));
  }
  await writeFile(
    join(root, configName),
    `
      import { writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';
      import { TrackerError } from '@karerckor-dev/issue-tracker/plugin';

      console.log('fixture config log');

      const store = jsonStorage({ directory: 'store' });
      const object = { type: 'object', additionalProperties: false };
      const record = {
        type: 'object',
        required: ['id', 'score'],
        properties: { id: { type: 'string' }, score: { type: 'number' } },
        additionalProperties: false,
      };
      export default {
        storage: {
          id: store.id,
          async open(ctx) {
            await writeFile(join(ctx.baseDirectory, 'opening'), '');
            await delay(120);
            const conn = await store.open(ctx);
            return {
              ...conn,
              async close() {
                await conn.close();
                await writeFile(join(ctx.baseDirectory, 'closed'), '');
              },
            };
          },
        },
        workflow: { initial: 'todo', states: ['todo', 'done'], transitions: [['todo', 'done']] },
        plugins: [{
          id: 'scores', version: '1.0.0', dataVersion: 1,
          description: 'Issue scores',
          options: { token: ${JSON.stringify(secret)} },
          fields: {
            $id: 'https://example.test/fields',
            type: 'object',
            properties: { score: { type: 'number' } },
          },
          collections: { events: { schema: record } },
          commands: {
            set: {
              description: 'Set an issue score',
              mode: 'write',
              input: record,
              output: { type: 'string' },
              async handler(input, ctx) {
                console.info('fixture command log');
                await ctx.issues.update({ id: input.id, changes: { fields: { scores: { score: input.score } } } });
                await ctx.records.insert('events', input);
                return ctx.call.actor ?? 'anonymous';
              },
            },
            identity: {
              mode: 'read',
              input: {
                type: 'array',
                definitions: { token: { type: 'string', pattern: '^ticket-' } },
                items: { $ref: '#/definitions/token' },
              },
              output: { type: 'array' },
              handler(input) { return input; },
            },
            relative: {
              mode: 'read',
              input: {
                $id: './input.json',
                type: 'array',
                definitions: { word: { type: 'string' } },
                items: { allOf: [
                  { $ref: '#/definitions/word' },
                  { $ref: './input.json#/definitions/word' },
                ] },
              },
              output: { type: 'array' },
              handler(input) { return input; },
            },
            openEcho: {
              mode: 'read', input: { type: 'object' }, output: { type: 'object' },
              handler(input) { return input; },
            },
            explicitEcho: {
              mode: 'read',
              input: {
                type: 'object',
                properties: { ['__proto__']: { type: 'string' } },
                patternProperties: { '^__proto__$': { type: 'string' } },
                additionalProperties: false,
              },
              output: { type: 'object' },
              handler(input) { return input; },
            },
            identified: {
              mode: 'read',
              input: {
                $id: 'https://example.test/score-input',
                definitions: { score: { type: 'number', minimum: 1 } },
                allOf: [{ $ref: '#/definitions/score' }],
                $ref: '#/allOf/0',
              },
              output: { type: 'number' },
              handler(input) { return input; },
            },
            anchored: {
              mode: 'read',
              input: {
                $id: '#input',
                definitions: { score: { type: 'number', minimum: 1 } },
                $ref: '#/definitions/score',
              },
              output: { type: 'number' },
              handler(input) { return input; },
            },
            ${longCommand.slice('scores.'.length)}: {
              mode: 'read', input: object, output: { type: 'boolean' },
              handler() { return true; },
            },
            ${otherLongCommand.slice('scores.'.length)}: {
              mode: 'read', input: object, output: { type: 'boolean' },
              handler() { return false; },
            },
            rejected: {
              mode: 'read', input: object, output: { type: 'boolean' },
              handler() { throw new TrackerError('ScoreUnavailable', 'A score is unavailable', { retryable: false }); },
            },
            fault: {
              mode: 'read', input: object, output: { type: 'boolean' },
              handler(_input, ctx) { throw new Error(ctx.options.token); },
            },
            cancel: {
              mode: 'write', input: record, output: { type: 'boolean' },
              async handler(input, ctx) {
                await ctx.issues.update({ id: input.id, changes: { fields: { scores: { score: input.score } } } });
                await writeFile(join(import.meta.dirname, 'started'), '');
                await delay(1500, undefined, { signal: ctx.call.signal }).catch(() => {});
                if (ctx.call.signal?.aborted) {
                  await writeFile(join(import.meta.dirname, 'aborted'), '');
                }
                return true;
              },
            },
          },
          computed: {
            doubled: {
              description: 'Twice the score',
              schema: { type: 'number' },
              async resolve(snapshot) {
                await writeFile(join(import.meta.dirname, 'computed'), '');
                return (snapshot.issue.fields.scores?.score ?? 0) * 2;
              },
            },
          },
          hooks: { afterCommit: [{ handler() { throw new Error('test warning'); } }] },
        }],
      };
    `,
  );
  return {
    root,
    connect(cwd = root, args: string[] = []) {
      return connect(cwd, args, (close) => clients.push(close));
    },
  };
}

async function connect(cwd: string, args: string[], cleanup: (close: () => Promise<void>) => void) {
  const transport = new StdioClientTransport({
    command: bin,
    args,
    cwd,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const errors: Error[] = [];
  const client = new Client({ name: 'tracker-test', version: '1.0.0' });
  client.onerror = (error) => errors.push(error);
  cleanup(async () => {
    await client.close();
    assert.deepEqual(errors, [], stderr);
  });
  try {
    await client.connect(transport, { timeout: 5000 });
  } catch (error) {
    throw new Error(`Could not initialize issues-mcp\n${stderr}`, { cause: error });
  }
  return { client, transport, stderr: () => stderr };
}

async function readResource(client: Client, name: string) {
  const uri = 'issues://tracker/' + name;
  const { contents } = await client.readResource({ uri });
  assert.equal(contents.length, 1);
  const content = contents[0]!;
  assert.equal(content.uri, uri);
  assert.equal(content.mimeType, 'application/json');
  assert.ok('text' in content);
  return JSON.parse(content.text);
}

test(
  'stdio lists configured tools and resources without opening storage',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t, 'custom.ts');
    const unrelated = join(root, 'unrelated');
    await mkdir(unrelated);
    const { client, stderr } = await connect(unrelated, ['--cwd', '..', '--config', 'custom.ts']);
    assert.equal(client.getServerVersion()?.name, 'issues-mcp');
    assert.match(client.getInstructions() ?? '', /author/i);
    assert.match(client.getInstructions() ?? '', /computed/i);
    const { tools } = await client.listTools();
    for (const name of [
      'tracker_describe',
      'tracker_get_issue',
      'tracker_list_issues',
      'tracker_execute',
      'issues.create',
      'scores.set',
    ]) {
      assert.ok(
        tools.some((tool) => tool.name === name),
        `Missing ${name}`,
      );
    }
    const score = tools.find((tool) => tool.name === 'scores.set')!;
    assert.equal(score.description, 'Set an issue score');
    assert.deepEqual(score.inputSchema.required, ['id', 'score']);
    assert.equal(score.annotations?.readOnlyHint, false);
    assert.equal(score.outputSchema, undefined);
    assert.equal(
      tools.find((tool) => tool.name === 'scores.identity')?.annotations?.readOnlyHint,
      true,
    );

    const resources = (await client.listResources()).resources;
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
    assert.deepEqual(
      resources.map((item) => item.uri).sort(),
      ['commands', 'metadata', 'plugins', 'schema', 'workflow'].map(
        (name) => 'issues://tracker/' + name,
      ),
    );
    const metadata = await readResource(client, 'metadata');
    assert.equal(metadata.storage.id, 'json');
    assert.equal(metadata.commands['scores.set'].output.type, 'string');
    assert.equal(metadata.computed['scores.doubled'].description, 'Twice the score');
    assert.equal(metadata.fields.scores.$id, 'https://example.test/fields');
    assert.equal(metadata.collections['scores/events'].schema.type, 'object');
    assert.deepEqual(
      (await client.callTool({ name: 'tracker_describe' })).structuredContent,
      metadata,
    );
    const payloads = await Promise.all(
      ['commands', 'plugins', 'schema', 'workflow'].map((name) => readResource(client, name)),
    );
    assert.doesNotMatch(
      JSON.stringify([tools, resources, metadata, ...payloads]),
      new RegExp(secret),
    );
    assert.deepEqual(payloads[3], {
      initial: 'todo',
      states: ['todo', 'done'],
      transitions: [['todo', 'done']],
    });
    await assert.rejects(access(join(root, 'opening')), { code: 'ENOENT' });
    await assert.rejects(access(join(root, 'computed')), { code: 'ENOENT' });
    assert.match(stderr(), /fixture config log/);
  },
);

test(
  'stdio executes core and plugin commands and computes fields only on request',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t);
    const { client, stderr } = await connect(root, ['--actor', 'operator']);
    const create = await client.callTool({
      name: 'issues.create',
      arguments: { id: 'mcp-issue', title: 'From MCP', author: 'reporter' },
    });
    assert.equal(create.isError, undefined);
    assert.deepEqual(create.structuredContent, {
      data: { id: 'mcp-issue' },
      changedIssues: [{ id: 'mcp-issue', revision: 1 }],
      warnings: [{ pluginId: 'scores', code: 'HookError', message: 'After-commit hook failed' }],
    });
    assert.deepEqual(create.content, [
      { type: 'text', text: JSON.stringify(create.structuredContent) },
    ]);

    const set = await client.callTool({
      name: 'scores.set',
      arguments: { id: 'mcp-issue', score: 6 },
    });
    assert.equal(set.isError, undefined, JSON.stringify(set));
    assert.equal((set.structuredContent as { data: unknown }).data, 'operator');
    const transitioned = await client.callTool({
      name: 'tracker_execute',
      arguments: { name: 'issues.transition', input: { id: 'mcp-issue', status: 'done' } },
    });
    assert.equal(transitioned.isError, undefined);

    const get = await client.callTool({
      name: 'tracker_get_issue',
      arguments: { id: 'mcp-issue' },
    });
    const result = get.structuredContent as {
      issue: { author: string; status: string; fields: unknown };
    };
    assert.equal(result.issue.author, 'reporter');
    assert.equal(result.issue.status, 'done');
    assert.deepEqual(result.issue.fields, { scores: { score: 6 } });
    assert.equal(Object.hasOwn(result, 'computed'), false);
    const page = await client.callTool({
      name: 'tracker_list_issues',
      arguments: { where: [{ field: 'status', op: 'eq', value: 'done' }] },
    });
    assert.deepEqual(page.structuredContent, { items: [result] });
    await assert.rejects(access(join(root, 'computed')), { code: 'ENOENT' });

    const withComputed = await client.callTool({
      name: 'tracker_get_issue',
      arguments: { id: 'mcp-issue', computed: ['scores.doubled'] },
    });
    assert.deepEqual(withComputed.structuredContent, {
      ...result,
      computed: { 'scores.doubled': 12 },
    });
    await access(join(root, 'computed'));
    assert.match(stderr(), /fixture command log/);
    await client.close();
    await access(join(root, 'closed'));
  },
);

test(
  'advertised wrapper schemas preserve references and long commands retain their identity',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t);
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const [command, valid, invalid] of [
      ['scores.identity', ['ticket-123'], ['invalid']],
      ['scores.identified', 5, 0],
      ['scores.anchored', 5, 0],
      ['scores.relative', ['word'], [0]],
    ] as const) {
      const tool = tools.find((candidate) => candidate.name === command)!;
      const validate = new Ajv({ strict: false }).compile(tool.inputSchema);
      assert.ok(validate({ input: valid }));
      assert.equal(validate({ input: invalid }), false);
      assert.deepEqual(
        (await client.callTool({ name: command, arguments: { input: valid } })).structuredContent,
        { data: valid, changedIssues: [], warnings: [] },
      );
    }
    assert.equal(
      (await readResource(client, 'commands')).commands['scores.identified'].input.$id,
      'https://example.test/score-input',
    );
    const { mcpToolNames } = await readResource(client, 'commands');
    const mapped = mcpToolNames[longCommand];
    assert.notEqual(mapped, mcpToolNames[otherLongCommand]);
    assert.match(mapped, /^[A-Za-z0-9._-]{1,64}$/);
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
    assert.equal(
      tools.find((tool) => tool.name === mapped)?._meta?.['issues/command'],
      longCommand,
    );
    assert.deepEqual((await client.callTool({ name: mapped })).structuredContent, {
      data: true,
      changedIssues: [],
      warnings: [],
    });
    await client.close();
    assert.equal(
      (await readResource((await connect()).client, 'commands')).mcpToolNames[longCommand],
      mapped,
    );
  },
);

test(
  'stdio preserves prototype-named properties in open and explicitly declared object inputs',
  { timeout: 10000 },
  async (t) => {
    const { connect } = await project(t);
    const { client } = await connect();
    const { tools } = await client.listTools();
    const input = JSON.parse('{"__proto__":"keep"}');
    const expected = { data: input, changedIssues: [], warnings: [] };
    for (const name of ['scores.openEcho', 'scores.explicitEcho']) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      assert.deepEqual(tool.inputSchema.required, ['input']);
      if (name === 'scores.explicitEcho')
        assert.match(JSON.stringify(tool.inputSchema), /"__proto__":/);
      const result = await client.callTool({ name, arguments: { input } });
      assert.deepEqual(result.structuredContent, expected);
      assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
    }
    assert.deepEqual(
      (
        await client.callTool({
          name: 'tracker_execute',
          arguments: { name: 'scores.explicitEcho', input },
        })
      ).structuredContent,
      expected,
    );
  },
);

test('named node:console imports send diagnostics to stderr', { timeout: 10000 }, async (t) => {
  const { root, connect } = await project(t, 'original.ts');
  await writeFile(
    join(root, 'issues.config.ts'),
    `
    import { log, dir } from 'node:console';
    import project from './original.ts';
    log('named console log');
    dir('named console dir');
    export default project;
  `,
  );
  const { client, stderr } = await connect();
  assert.ok((await client.listTools()).tools.length);
  assert.match(stderr(), /named console log/);
  assert.match(stderr(), /named console dir/);
});

test(
  'MCP distinguishes domain errors from protocol misses and redacts unexpected errors',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t);
    const { client } = await connect();
    await assert.rejects(client.callTool({ name: 'missing' }), { code: -32602 });
    await assert.rejects(client.readResource({ uri: 'issues://tracker/missing' }), {
      code: -32602,
      data: { uri: 'issues://tracker/missing' },
    });
    const unknown = await client.callTool({
      name: 'tracker_execute',
      arguments: { name: 'does.notExist', input: {} },
    });
    assert.equal(unknown.isError, true);
    assert.deepEqual(unknown.structuredContent, {
      code: 'UnknownCommand',
      message: 'Unknown command',
      details: { command: 'does.notExist' },
    });
    const invalid = await client.callTool({
      name: 'issues.create',
      arguments: { title: 'Missing required author' },
    });
    assert.equal(invalid.isError, true);
    assert.equal((invalid.structuredContent as { code: string }).code, 'ValidationError');
    assert.deepEqual(invalid.content, [
      { type: 'text', text: JSON.stringify(invalid.structuredContent) },
    ]);
    const unknownComputed = await client.callTool({
      name: 'tracker_get_issue',
      arguments: { id: 'unused', computed: ['invalid.field'] },
    });
    assert.equal(unknownComputed.isError, true);
    assert.equal(
      (unknownComputed.structuredContent as { code: string }).code,
      'UnknownComputedField',
    );
    const unknownQueryField = await client.callTool({
      name: 'tracker_list_issues',
      arguments: { where: [{ field: 'computed.scores.doubled', op: 'eq', value: 4 }] },
    });
    assert.equal(unknownQueryField.isError, true);
    assert.equal((unknownQueryField.structuredContent as { code: string }).code, 'ValidationError');
    const invalidCursor = await client.callTool({
      name: 'tracker_list_issues',
      arguments: { cursor: 'bad' },
    });
    assert.equal(invalidCursor.isError, true);
    assert.equal((invalidCursor.structuredContent as { code: string }).code, 'ValidationError');
    await assert.rejects(access(join(root, 'opening')), { code: 'ENOENT' });
    const fault = await client.callTool({ name: 'scores.fault' });
    assert.equal(fault.isError, true);
    assert.equal((fault.structuredContent as { code: string }).code, 'InternalError');
    assert.doesNotMatch(JSON.stringify(fault), new RegExp(secret));
  },
);

test(
  'stdio preserves domain errors from a separate package instance',
  { timeout: 10000 },
  async (t) => {
    const { connect } = await project(t, 'issues.config.ts', true);
    const { client } = await connect();
    const rejected = await client.callTool({ name: 'scores.rejected' });
    assert.equal(rejected.isError, true);
    assert.deepEqual(rejected.structuredContent, {
      code: 'ScoreUnavailable',
      message: 'A score is unavailable',
      details: { retryable: false },
    });
  },
);

async function waitForMarker(path: string) {
  for (let attempt = 0; attempt < 160; attempt++) {
    try {
      await access(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await delay(10);
  }
  assert.fail(`Marker was not written: ${path}`);
}

test(
  'stdio forwards request cancellation and rolls back a staged write',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t);
    const { client } = await connect();
    assert.equal(
      (
        await client.callTool({
          name: 'issues.create',
          arguments: { id: 'cancel-me', title: 'Cancellation', author: 'human' },
        })
      ).isError,
      undefined,
    );
    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'scores.cancel', arguments: { id: 'cancel-me', score: 11 } },
      { signal: controller.signal },
    );
    const pendingOutcome = pending.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    await Promise.race([
      waitForMarker(join(root, 'started')),
      pendingOutcome.then((outcome) => assert.fail(JSON.stringify(outcome))),
    ]);
    controller.abort();
    assert.ok('error' in (await pendingOutcome));
    await waitForMarker(join(root, 'aborted'));
    const current = await client.callTool({
      name: 'tracker_get_issue',
      arguments: { id: 'cancel-me' },
    });
    assert.equal((current.structuredContent as { revision: number }).revision, 1);
  },
);

test(
  'stdio EOF drains an outstanding lazy storage open and closes its tracker',
  { timeout: 10000 },
  async (t) => {
    const { root, connect } = await project(t);
    const { client } = await connect();
    const pending = client.callTool({ name: 'tracker_list_issues' });
    const interrupted = assert.rejects(pending);
    await waitForMarker(join(root, 'opening'));
    await client.close();
    await interrupted;
    await access(join(root, 'closed'));
  },
);

test('SIGTERM drains an active request and closes the tracker', { timeout: 10000 }, async (t) => {
  const { root, connect } = await project(t);
  const { client, transport } = await connect();
  const created = await client.callTool({
    name: 'issues.create',
    arguments: { id: 'shutdown', title: 'Shutdown', author: 'human' },
  });
  assert.equal(created.isError, undefined);
  const pending = client.callTool({
    name: 'scores.cancel',
    arguments: { id: 'shutdown', score: 11 },
  });
  const interrupted = assert.rejects(pending);
  await waitForMarker(join(root, 'started'));
  assert.ok(transport.pid);
  process.kill(transport.pid, 'SIGTERM');
  await interrupted;
  await access(join(root, 'aborted'));
  await access(join(root, 'closed'));
});

test('stdio supports help and version without config and reports invalid flags on stderr', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'issues-mcp-empty-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const help = await exec(bin, ['--help'], { cwd: root });
  assert.match(help.stdout, /--config/);
  assert.equal(help.stderr, '');
  const version = await exec(bin, ['--version'], { cwd: root });
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
  assert.equal(version.stderr, '');
  await assert.rejects(exec(bin, ['--unknown'], { cwd: root }), {
    code: 2,
    stdout: '',
    stderr: /UsageError/,
  });
});
