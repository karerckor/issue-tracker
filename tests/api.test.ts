import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hc } from 'hono/client';
import { createIssueTrackerApi, schemaToType, type ApiMeta } from '../src/api.js';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const bin = join(root, '.bin', 'issues-api');
const dist = (path: string) => JSON.stringify(new URL(`../dist/${path}`, import.meta.url).href);
const secret = 'api-fixture-private-token';

const config = `
  import { jsonStorage } from ${dist('storage-json.js')};
  import { defaultStatuses } from ${dist('plugins/default-statuses.js')};
  import { labels } from ${dist('plugins/labels.js')};
  import { attachments } from ${dist('plugins/attachments.js')};
  import { conversations } from ${dist('plugins/conversations.js')};
  console.log('fixture config log');
  const id = { type: 'string', minLength: 1 };
  const node = {
    type: 'object',
    properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#' } } },
  };
  export default {
    storage: jsonStorage({ directory: 'store' }),
    plugins: [
      defaultStatuses(),
      labels({ values: ['bug', 'docs'] }),
      attachments(),
      conversations(),
      {
        id: 'estimates',
        description: 'Story point estimates',
        version: '2.0.0',
        dataVersion: 1,
        dependencies: { labels: '^1.0.0' },
        options: { token: ${JSON.stringify(secret)} },
        optionsSchema: { type: 'object', properties: { token: { type: 'string' } } },
        fields: {
          type: 'object',
          description: 'Estimate data',
          properties: {
            points: { type: 'integer', enum: [1, 2, 3, 5, 8] },
            confidence: { type: ['string', 'null'], enum: ['low', 'high', null] },
          },
          required: ['points'],
          additionalProperties: false,
        },
        fieldsRequired: true,
        computed: {
          weight: {
            description: 'Points multiplied by two',
            schema: { type: 'integer' },
            resolve: ({ issue }) => (issue.fields.estimates?.points ?? 0) * 2,
          },
        },
        commands: {
          estimate: {
            mode: 'write',
            description: 'Set */ estimate',
            input: {
              type: 'object',
              properties: { id, points: { type: 'integer', enum: [1, 2, 3, 5, 8] } },
              required: ['id', 'points'],
              additionalProperties: false,
            },
            output: { type: 'object', properties: { id }, required: ['id'], additionalProperties: false },
            async handler(input, ctx) {
              await ctx.issues.update({ id: input.id, changes: { fields: { estimates: { points: input.points } } } });
              return { id: input.id };
            },
          },
          whoami: {
            mode: 'read',
            input: { type: 'object', additionalProperties: false },
            output: {
              type: 'object',
              properties: { actor: { type: ['string', 'null'] }, requestId: { type: 'string' } },
            },
            handler: (_input, ctx) => ({ actor: ctx.call.actor ?? null, requestId: ctx.call.requestId }),
          },
          tree: {
            mode: 'read',
            input: { type: 'array', items: [{ type: 'string' }, { type: 'number' }], additionalItems: false },
            output: node,
            handler: () => ({ name: 'root', children: [] }),
          },
          slow: {
            mode: 'read',
            input: { type: 'object', additionalProperties: false },
            output: { const: 'done' },
            async handler() {
              await new Promise((resolve) => setTimeout(resolve, 150));
              return 'done';
            },
          },
        },
        hooks: { afterCommit: [{ handler() {} }], validate: [{ handler() {} }, { handler() {} }] },
      },
    ],
  };
`;

async function project(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'issues-api-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(join(cwd, 'issues.config.js'), config);
  return cwd;
}

async function api(t: TestContext, options: Parameters<typeof createIssueTrackerApi>[0] = {}) {
  const cwd = await project(t);
  const server = await createIssueTrackerApi({ cwd, actor: 'server', ...options });
  t.after(() => server.close());
  const request = (path: string, init?: RequestInit) => server.app.request(path, init);
  const json = async (path: string, init?: RequestInit) => {
    const response = await request(path, init);
    return { status: response.status, body: (await response.json()) as any, response };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    json(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  return { cwd, server, request, json, post };
}

test('meta describes plugins, commands, stored and virtual fields without option values', async (t) => {
  const { json, server } = await api(t);
  const { status, body } = await json('/meta');
  assert.equal(status, 200);
  const meta = body as ApiMeta;
  assert.deepEqual(meta, server.meta);
  assert.equal(JSON.stringify(meta).includes(secret), false);
  assert.deepEqual(
    meta.plugins.map((plugin) => plugin.id),
    ['default-statuses', 'labels', 'attachments', 'conversations', 'estimates'],
  );
  const estimates = meta.plugins.find((plugin) => plugin.id === 'estimates')!;
  assert.deepEqual(
    { ...estimates, storedField: { ...estimates.storedField, schema: undefined } },
    {
      id: 'estimates',
      version: '2.0.0',
      dataVersion: 1,
      description: 'Story point estimates',
      dependencies: { labels: '^1.0.0' },
      commands: ['estimates.estimate', 'estimates.whoami', 'estimates.tree', 'estimates.slow'],
      fields: ['estimates', 'estimates.weight'],
      storedField: { name: 'estimates', required: true, schema: undefined },
      computed: ['estimates.weight'],
      collections: [],
      hooks: { prepare: 0, validate: 2, afterCommit: 1 },
      providesWorkflow: false,
      optionsSchema: { type: 'object', properties: { token: { type: 'string' } } },
      migrations: [],
    },
  );
  assert.equal(meta.workflow.source, 'default-statuses');
  assert.equal(meta.plugins.find((p) => p.id === 'default-statuses')!.providesWorkflow, true);

  const byName = Object.fromEntries(meta.fields.map((field) => [field.name, field]));
  assert.deepEqual(Object.keys(byName), [
    'id',
    'title',
    'body',
    'status',
    'author',
    'related',
    'blockers',
    'subtasks',
    'labels',
    'estimates',
    'attachments.summary',
    'conversations.summary',
    'estimates.weight',
  ]);
  assert.equal(byName.status!.kind, 'core');
  assert.deepEqual(byName.status!.schema, {
    type: 'string',
    enum: ['todo', 'in-progress', 'done'],
  });
  assert.deepEqual(
    { ...byName.estimates!, schema: undefined },
    {
      name: 'estimates',
      kind: 'stored',
      plugin: 'estimates',
      virtual: false,
      required: true,
      queryable: true,
      queryPath: 'fields.estimates',
      pointer: '/issue/fields/estimates',
      select: 'always',
      description: 'Estimate data',
      schema: undefined,
    },
  );
  assert.deepEqual(
    { ...byName['estimates.weight']!, schema: undefined },
    {
      name: 'estimates.weight',
      kind: 'computed',
      plugin: 'estimates',
      virtual: true,
      required: false,
      queryable: false,
      queryPath: null,
      pointer: '/computed/estimates.weight',
      select: 'computed',
      description: 'Points multiplied by two',
      schema: undefined,
    },
  );
  assert.deepEqual(meta.commands['estimates.whoami']!.route, {
    method: 'POST',
    path: '/commands/estimates.whoami',
    description: 'Execute estimates.whoami.',
  });
  assert.equal(meta.commands['estimates.whoami']!.readOnly, true);
  assert.equal(meta.commands['issues.create']!.core, true);
  assert.equal(meta.commands['issues.create']!.plugin, null);
  assert.deepEqual(meta.collections['conversations/messages']!.plugin, 'conversations');
  assert.ok(meta.routes.some((route) => route.path === '/commands/labels.add'));

  assert.deepEqual((await json('/meta/plugins')).body, meta.plugins);
  assert.deepEqual((await json('/meta/plugins/estimates')).body, estimates);
  assert.equal((await json('/meta/plugins/nope')).body.code, 'UnknownPlugin');
  assert.deepEqual((await json('/meta/commands/labels.add')).body, meta.commands['labels.add']);
  assert.equal((await json('/meta/commands/nope.x')).status, 404);
  assert.deepEqual(
    (await json('/meta/fields?virtual=true')).body.map((f: { name: string }) => f.name),
    ['attachments.summary', 'conversations.summary', 'estimates.weight'],
  );
  assert.deepEqual(
    (await json('/meta/fields?kind=stored,computed&plugin=estimates')).body.map(
      (f: { name: string }) => f.name,
    ),
    ['estimates', 'estimates.weight'],
  );
  assert.equal((await json('/meta/fields?virtual=yes')).status, 400);
  assert.deepEqual((await json('/meta/workflow')).body, meta.workflow);
  assert.deepEqual(Object.keys((await json('/meta/schema')).body).sort(), [
    'computed',
    'fields',
    'issue',
    'query',
    'requiredNamespaces',
    'snapshot',
    'workflow',
  ]);
  const types = await (await server.app.request('/types')).text();
  assert.equal(types, server.types);
});

test('issue routes and plugin commands work over HTTP', async (t) => {
  const { json, post, request } = await api(t);
  const created = await post('/issues', {
    id: 'a',
    title: 'First',
    author: 'human',
    fields: { estimates: { points: 3 }, labels: { values: ['bug'] } },
  });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body, {
    data: { id: 'a' },
    changedIssues: [{ id: 'a', revision: 1 }],
    warnings: [],
  });
  await post('/issues', {
    id: 'b',
    title: 'Second',
    author: 'human',
    fields: { estimates: { points: 1 } },
  });
  assert.equal((await post('/commands/estimates.estimate', { id: 'a', points: 5 })).status, 200);
  await post('/commands/attachments.add', {
    issueId: 'a',
    author: 'human',
    alt: 'Spec',
    url: 'https://example.test/spec',
  });

  const plain = await json('/issues/a');
  assert.equal(plain.body.computed, undefined);
  assert.deepEqual(plain.body.issue.fields.estimates, { points: 5 });
  const one = await json('/issues/a?computed=estimates.weight,attachments.summary');
  assert.deepEqual(one.body.computed, {
    'estimates.weight': 10,
    'attachments.summary': { count: 1 },
  });
  const all = await json('/issues/a?computed=*');
  assert.deepEqual(Object.keys(all.body.computed).sort(), [
    'attachments.summary',
    'conversations.summary',
    'estimates.weight',
  ]);
  assert.equal((await json('/issues/a?computed=nope.field')).body.code, 'UnknownComputedField');

  const patched = await json('/issues/a', {
    method: 'PATCH',
    body: JSON.stringify({ expectedRevision: plain.body.revision, changes: { title: 'Renamed' } }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const stale = await json('/issues/a', {
    method: 'PATCH',
    body: JSON.stringify({ expectedRevision: 1, changes: { title: 'Again' } }),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'Conflict');
  assert.equal(
    (await json('/issues/a', { method: 'PATCH', body: JSON.stringify({ id: 'b', changes: {} }) }))
      .status,
    400,
  );
  assert.equal((await post('/issues/a/transition', { status: 'in-progress' })).status, 200);
  assert.equal((await post('/issues/a/transition', { status: 'nope' })).status, 400);
  assert.equal((await post('/issues/a/link', { relation: 'blockers', target: 'b' })).status, 200);
  assert.deepEqual((await json('/issues/a')).body.issue.blockers, ['b']);
  assert.equal((await post('/issues/a/unlink', { relation: 'blockers', target: 'b' })).status, 200);

  const byStatus = await json('/issues?status=in-progress&computed=estimates.weight');
  assert.deepEqual(
    byStatus.body.items.map((item: any) => [item.issue.id, item.computed]),
    [['a', { 'estimates.weight': 10 }]],
  );
  const ordered = await json(
    `/issues?limit=1&orderBy=${encodeURIComponent(JSON.stringify([{ field: 'title', direction: 'desc' }]))}`,
  );
  assert.deepEqual(
    ordered.body.items.map((item: any) => item.issue.id),
    ['b'],
  );
  assert.equal(typeof ordered.body.cursor, 'string');
  const order = encodeURIComponent(JSON.stringify([{ field: 'title', direction: 'desc' }]));
  const next = await json(
    `/issues?limit=1&orderBy=${order}&cursor=${encodeURIComponent(ordered.body.cursor)}`,
  );
  assert.deepEqual(
    next.body.items.map((item: any) => item.issue.id),
    ['a'],
  );
  const searched = await post('/issues/query', {
    where: [{ field: 'fields.estimates.points', op: 'eq', value: 1 }],
    computed: ['*'],
  });
  assert.deepEqual(
    searched.body.items.map((item: any) => [item.issue.id, item.computed['estimates.weight']]),
    [['b', 2]],
  );
  assert.equal((await json('/issues?limit=x')).status, 400);
  assert.equal((await json('/issues?where=%5B')).status, 400);
  assert.equal(
    (await post('/issues/query', { where: [{ field: 'nope', op: 'eq', value: 1 }] })).body.code,
    'ValidationError',
  );

  const tree = await post('/commands/estimates.tree', ['a', 1]);
  assert.deepEqual(tree.body.data, { name: 'root', children: [] });
  assert.equal((await post('/commands/estimates.tree', ['a', 'b'])).status, 400);
  const who = await post('/commands/estimates.whoami', {});
  assert.equal(who.body.data.actor, 'server');
  assert.equal(who.body.data.requestId, who.response.headers.get('x-request-id'));
  const alice = await post('/commands/estimates.whoami', {}, { 'X-Issues-Actor': 'alice' });
  assert.equal(alice.body.data.actor, 'alice');

  assert.equal((await post('/commands/labels.add', { issueId: 'a', label: 'evil' })).status, 400);
  assert.equal((await post('/commands/nope.x', {})).status, 404);
  assert.equal((await json('/issues/missing')).status, 404);
  const invalid = await json('/issues', { method: 'POST', body: '{nope' });
  assert.deepEqual(invalid, {
    status: 400,
    body: { code: 'InvalidJson', message: 'Request body is not valid JSON', details: {} },
    response: invalid.response,
  });
  const missing = await request('/nothing');
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as any).code, 'NotFound');
});

test('base path, bearer token, CORS and body limit options', async (t) => {
  const { json, request } = await api(t, {
    basePath: '/api/',
    token: 'sesame',
    cors: ['http://localhost:5173'],
    maxBodySize: 64,
  });
  assert.equal((await json('/api/health')).status, 200);
  assert.equal((await json('/health')).status, 404);
  const denied = await json('/api/meta');
  assert.equal(denied.status, 401);
  assert.equal(denied.body.code, 'Unauthorized');
  assert.equal(denied.response.headers.get('www-authenticate'), 'Bearer');
  assert.equal(
    (await json('/api/meta', { headers: { Authorization: 'Bearer nope' } })).status,
    401,
  );
  const auth = { Authorization: 'Bearer sesame' };
  assert.equal((await json('/api/meta', { headers: auth })).status, 200);
  const preflight = await request('/api/issues', {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  const large = await json('/api/issues', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: 'x'.repeat(100), author: 'a' }),
  });
  assert.equal(large.status, 413);
  assert.equal(large.body.code, 'PayloadTooLarge');
  await assert.rejects(createIssueTrackerApi({ cwd: '.', basePath: 'api' }));
});

test('close waits for running requests and rejects new ones', async (t) => {
  const { server, post } = await api(t);
  const running = post('/commands/estimates.slow', {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  const closed = server.close();
  const rejected = await post('/commands/estimates.slow', {});
  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.code, 'TrackerClosed');
  assert.equal((await running).body.data, 'done');
  await closed;
});

test('schemaToType converts JSON Schema constructs to TypeScript', () => {
  assert.equal(schemaToType({ type: ['string', 'null'] }), 'string | null');
  assert.equal(schemaToType({ enum: ['a', 1, null] }), '"a" | 1 | null');
  assert.equal(schemaToType({ const: { a: [1] } }), '{\n  a: readonly [1];\n}');
  assert.equal(schemaToType(true), 'unknown');
  assert.equal(schemaToType(false), 'never');
  assert.equal(schemaToType({}), 'unknown');
  assert.equal(
    schemaToType({ type: 'array', items: [{ type: 'string' }], additionalItems: false }),
    '[string]',
  );
  assert.equal(
    schemaToType({ type: 'array', items: { type: ['string', 'number'] } }),
    '(string | number)[]',
  );
  assert.equal(
    schemaToType({ type: 'object', additionalProperties: { type: 'number' } }),
    '{\n  [key: string]: number;\n}',
  );
  assert.equal(
    schemaToType({
      definitions: { id: { type: 'string' } },
      type: 'object',
      properties: { 'a-b': { $ref: '#/definitions/id' }, self: { $ref: '#' } },
      required: ['a-b'],
      additionalProperties: false,
    }),
    '{\n  "a-b": string;\n  self?: unknown;\n}',
  );
  assert.equal(schemaToType({ $ref: 'https://example.test/schema' }), 'unknown');
  assert.equal(
    schemaToType({
      allOf: [{ type: 'string' }, { minLength: 1 }],
      anyOf: [{ const: 'x' }, { const: 'y' }],
    }),
    'string & ("x" | "y")',
  );
});

async function typecheck(cwd: string, types: string, source: string, nodeTypes = false) {
  await writeFile(join(cwd, 'api.d.ts'), types);
  await writeFile(join(cwd, 'client.ts'), source);
  await writeFile(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'DOM'],
        types: nodeTypes ? ['node'] : [],
      },
      files: ['client.ts'],
    }),
  );
  await symlink(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir');
  return exec(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', cwd], {
    cwd,
  }).then(
    () => '',
    (error: { stdout: string }) => error.stdout,
  );
}

test('generated declarations type a hono/client and reject invalid calls', async (t) => {
  const { server, cwd } = await api(t);
  const output = await typecheck(
    cwd,
    server.types,
    `
      import { hc } from 'hono/client';
      import type { AppType, CommandStreamEvent, ComputedFields, IssueFields, IssueStreamEvent, PluginId, StreamClientMessage, TrackerMeta } from './api.js';
      const client = hc<AppType>('http://127.0.0.1:4000');
      export async function ok() {
        const created = await client.issues.$post({
          json: { title: 'T', author: 'me', status: 'todo', fields: { estimates: { points: 3 } } },
        });
        if (created.ok) {
          const { data } = await created.json();
          const got = await client.issues[':id'].$get({ param: { id: data.id }, query: { computed: '*' } });
          if (got.ok) {
            const snapshot = await got.json();
            const weight: number | undefined = snapshot.computed?.['estimates.weight'];
            const points: 1 | 2 | 3 | 5 | 8 = snapshot.issue.fields.estimates.points;
            const confidence: 'low' | 'high' | null | undefined = snapshot.issue.fields.estimates.confidence;
            void [weight, points, confidence];
          } else {
            const error = await got.json();
            const code: string = error.code;
            void code;
          }
        }
        const estimated = await client.commands['estimates.estimate'].$post({ json: { id: 'a', points: 8 } });
        if (estimated.ok) void ((await estimated.json()).data.id satisfies string);
        const tree = await client.commands['estimates.tree'].$post({ json: ['a', 1] });
        if (tree.ok) void (await tree.json()).data.children;
        await client.commands['attachments.add'].$post({ json: { issueId: 'a', author: 'me', alt: 'x', path: 'a.png' } });
        await client.issues[':id'].transition.$post({ param: { id: 'a' }, json: { status: 'done', expectedRevision: 2 } });
        await client.issues[':id'].$patch({ param: { id: 'a' }, json: { changes: { fields: { labels: { values: [] } } } } });
        await client.issues.query.$post({ json: { where: [{ field: 'status', op: 'in', value: ['todo'] }], computed: ['estimates.weight'] } });
        await client.issues.$get({ query: { status: ['todo', 'done'], limit: '10' } });
        const meta = await client.meta.$get();
        if (meta.ok) {
          const value: TrackerMeta = await meta.json();
          const plugin: PluginId = value.plugins[0]!.id;
          const virtual = value.fields.filter((field) => field.virtual).map((field) => field.name);
          void [plugin, virtual, value.commands['estimates.whoami'].readOnly];
        }
        const text: string = await (await client.types.$get()).text();
        const keys: (keyof ComputedFields)[] = ['estimates.weight', 'attachments.summary', 'conversations.summary'];
        const required: IssueFields['estimates'] = { points: 1 };
        void [text, keys, required];
      }
      export function realtime() {
        const commands = client.ws.commands.$ws({ query: { command: 'estimates.estimate', token: 't' } });
        commands.onmessage = (message) => {
          const event: CommandStreamEvent = JSON.parse(String(message.data));
          if (event.type === 'command.executed' && event.command === 'estimates.estimate') {
            const points: 1 | 2 | 3 | 5 | 8 = event.input.points;
            const id: string = event.result.data.id;
            const plugin: 'estimates' = event.plugin;
            void [points, id, plugin];
          }
          if (event.type === 'command.failed') void (event.error.code satisfies string);
        };
        const issue = client.ws.issues[':id'].$ws({ param: { id: 'a' }, query: { computed: ['estimates.weight'] } });
        issue.onmessage = (message) => {
          const event: IssueStreamEvent = JSON.parse(String(message.data));
          if (event.type === 'issue.changed' || event.type === 'issue.snapshot')
            void (event.snapshot?.computed?.['estimates.weight'] satisfies number | undefined);
        };
        client.ws.issues.$ws({ query: { id: ['a', 'b'] } });
        const ping: StreamClientMessage = { type: 'ping' };
        issue.send(JSON.stringify(ping));
        // @ts-expect-error unknown command filter
        client.ws.commands.$ws({ query: { command: 'nope.command' } });
        // @ts-expect-error issue stream needs an ID
        client.ws.issues[':id'].$ws({});
      }
      export async function invalid() {
        // @ts-expect-error status outside the workflow
        await client.issues[':id'].transition.$post({ param: { id: 'a' }, json: { status: 'nope' } });
        // @ts-expect-error points outside the enum
        await client.commands['estimates.estimate'].$post({ json: { id: 'a', points: 4 } });
        // @ts-expect-error attachments need a path or url
        await client.commands['attachments.add'].$post({ json: { issueId: 'a', author: 'me', alt: 'x' } });
        // @ts-expect-error command does not exist
        await client.commands['nope.command'].$post({ json: {} });
        // @ts-expect-error computed field does not exist
        await client.issues[':id'].$get({ param: { id: 'a' }, query: { computed: 'nope.field' } });
        // @ts-expect-error estimates are required on stored issues
        const missing: IssueFields = {};
        void missing;
      }
    `,
  );
  assert.equal(output, '');
  assert.match(server.types, /\/\*\* Set \*\\\/ estimate \*\//);
});

test('generated declarations stay assignable to the server metadata types', async (t) => {
  const { server, cwd } = await api(t);
  await writeFile(join(cwd, 'meta.json'), JSON.stringify(server.meta));
  const output = await typecheck(
    cwd,
    server.types,
    `
      import type { TrackerMeta } from './api.js';
      import type { ApiMeta } from ${JSON.stringify(join(root, 'dist/api.js'))};
      declare const generated: TrackerMeta;
      declare const runtime: ApiMeta;
      export const toRuntime: ApiMeta = generated;
      export const fromRuntime: Omit<TrackerMeta, 'commands' | 'plugins' | 'fields' | 'workflow' | 'collections'> = runtime;
    `,
    true,
  );
  assert.equal(output, '');
});

const lastJson = (text: string) => JSON.parse(text.trim().split('\n').at(-1)!);

function start(cwd: string, args: string[] = []) {
  const child = spawn(process.execPath, [bin, '--port', '0', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const line = new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout }).once('line', resolve);
    void exited.then(() => reject(new Error(`exited early: ${stderr}`)));
  });
  return { child, line, exited, stderr: () => stderr };
}

test('issues-api serves over HTTP, answers hono/client calls and stops on SIGTERM', async (t) => {
  const cwd = await project(t);
  const server = start(cwd, ['--base-path', '/api', '--actor', 'cli']);
  t.after(() => server.child.kill('SIGKILL'));
  const ready = JSON.parse(await server.line);
  assert.equal(ready.status, 'listening');
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+\/api$/);
  assert.deepEqual(ready.plugins, [
    'default-statuses',
    'labels',
    'attachments',
    'conversations',
    'estimates',
  ]);
  const client = hc(ready.url) as any;
  const created = await client.issues.$post({
    json: { title: 'Over HTTP', author: 'me', fields: { estimates: { points: 2 } } },
  });
  assert.equal(created.status, 200);
  const { data } = await created.json();
  const got = await client.issues[':id'].$get({
    param: { id: data.id },
    query: { computed: 'estimates.weight' },
  });
  assert.deepEqual((await got.json()).computed, { 'estimates.weight': 4 });
  const who = await client.commands['estimates.whoami'].$post({ json: {} });
  assert.equal((await who.json()).data.actor, 'cli');
  server.child.kill('SIGTERM');
  assert.equal(await server.exited, 143);
  assert.match(server.stderr(), /fixture config log/);
});

test('issues-api types prints or writes declarations', async (t) => {
  const cwd = await project(t);
  const printed = await exec(process.execPath, [bin, 'types'], { cwd });
  assert.match(printed.stdout, /^\/\/ Generated by issues-api/);
  assert.match(printed.stdout, /export type AppType = Hono<\{\}, ApiSchema, '\/'>;/);
  assert.match(printed.stdout, /"estimates\.weight": number;/);
  assert.doesNotMatch(printed.stdout, /fixture config log/);
  const written = await exec(process.execPath, [bin, 'types', '--out', 'client/../api.d.ts'], {
    cwd,
  });
  assert.deepEqual(JSON.parse(written.stdout), { written: join(await realpath(cwd), 'api.d.ts') });
  assert.equal(await readFile(join(cwd, 'api.d.ts'), 'utf8'), printed.stdout);
});

test('issues-api reports usage and startup errors', async (t) => {
  const cwd = await project(t);
  const help = await exec(process.execPath, [bin, '--help']);
  assert.match(help.stdout, /Usage: issues-api/);
  assert.match((await exec(process.execPath, [bin, '-v'])).stdout, /^\d+\.\d+\.\d+/);
  for (const args of [
    ['nope'],
    ['--port', 'x'],
    ['--port', '70000'],
    ['--unknown'],
    ['types', '--port', '1'],
    ['--out', 'x.d.ts'],
    ['--body-limit', '0'],
    ['--cwd', ''],
  ]) {
    await assert.rejects(exec(process.execPath, [bin, ...args], { cwd }), (error: any) => {
      assert.equal(error.code, 2, args.join(' '));
      assert.equal(lastJson(error.stderr).code, 'UsageError');
      return true;
    });
  }
  const empty = await mkdtemp(join(tmpdir(), 'issues-api-empty-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  await assert.rejects(
    exec(process.execPath, [bin, '--port', '0'], { cwd: empty }),
    (error: any) => {
      assert.equal(error.code, 1);
      assert.equal(lastJson(error.stderr).code, 'ConfigNotFound');
      return true;
    },
  );
  const first = start(cwd);
  t.after(() => first.child.kill('SIGKILL'));
  const { port } = JSON.parse(await first.line);
  await assert.rejects(
    exec(process.execPath, [bin, '--port', String(port)], { cwd }),
    (error: any) => {
      assert.equal(error.code, 1);
      assert.equal(lastJson(error.stderr).code, 'AddressInUse');
      return true;
    },
  );
  first.child.kill('SIGINT');
  assert.equal(await first.exited, 130);
});
