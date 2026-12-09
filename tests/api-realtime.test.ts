import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { hc } from 'hono/client';
import { parse } from 'yaml';
import { createIssueTrackerApi, serveApi, toYaml, type ServerEvent } from '../src/api.js';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../.bin/issues-api', import.meta.url));
const dist = (path: string) => JSON.stringify(new URL(`../dist/${path}`, import.meta.url).href);

const config = `
  import { jsonStorage } from ${dist('storage-json.js')};
  import { defaultStatuses } from ${dist('plugins/default-statuses.js')};
  import { labels } from ${dist('plugins/labels.js')};
  import { attachments } from ${dist('plugins/attachments.js')};
  export default {
    storage: jsonStorage({ directory: 'store' }),
    plugins: [
      defaultStatuses(),
      labels({ values: ['bug'] }),
      attachments(),
      {
        id: 'shapes',
        version: '1.0.0',
        dataVersion: 1,
        commands: {
          pair: {
            mode: 'read',
            input: {
              definitions: { word: { type: 'string' } },
              type: 'array',
              items: [{ $ref: '#/definitions/word' }, { type: 'number' }],
              additionalItems: false,
            },
            output: { $ref: '#/definitions/out', definitions: { out: { type: 'string' } } },
            handler: (input) => input[0],
          },
          retitle: {
            mode: 'action',
            input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
            output: { type: 'null' },
            async handler(input, ctx) {
              await ctx.execute('issues.update', { id: input.id, changes: { title: 'Renamed' } });
              throw new Error('fails after a commit');
            },
          },
        },
      },
    ],
  };
`;

async function project(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'issues-api-rt-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await writeFile(join(cwd, 'issues.config.js'), config);
  return cwd;
}

async function live(t: TestContext, options: Parameters<typeof createIssueTrackerApi>[0] = {}) {
  const cwd = await project(t);
  const api = await createIssueTrackerApi({ cwd, ...options });
  const server = await serveApi(api, { port: 0 });
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      await server.close();
    }
  };
  t.after(stop);
  const url = `http://127.0.0.1:${server.address.port}${options.basePath ?? ''}`;
  return { api, url, stop, cwd };
}

/** Collects the JSON messages of a socket; resolves once the stream says it is ready. */
async function listen(socket: WebSocket) {
  const messages: ServerEvent[] = [];
  const waiters: (() => void)[] = [];
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener('close', resolve));
  socket.addEventListener('message', (message) => {
    messages.push(JSON.parse(String(message.data)));
    for (const wake of waiters.splice(0)) wake();
  });
  const until = async (predicate: (all: ServerEvent[]) => boolean, timeout = 2000) => {
    const deadline = Date.now() + timeout;
    while (!predicate(messages)) {
      if (Date.now() > deadline) throw new Error(`Timed out; received ${JSON.stringify(messages)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    return messages;
  };
  await until((all) => all.some((event) => event.type === 'ready'));
  return { messages, until, closed, socket };
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('WebSocket streams deliver command results and issue changes', async (t) => {
  const { url, stop } = await live(t);
  const client = hc(url) as any;
  const create = (id: string) =>
    fetch(`${url}/issues`, json({ id, title: id, author: 'me' })).then((r) => r.json());
  await create('a');

  const commands = await listen(client.ws.commands.$ws());
  const labelsOnly = await listen(client.ws.commands.$ws({ query: { plugin: 'labels' } }));
  const issues = await listen(client.ws.issues.$ws({ query: { computed: 'attachments.summary' } }));
  const onlyB = await listen(client.ws.issues.$ws({ query: { id: ['b'] } }));
  const issueA = await listen(client.ws.issues[':id'].$ws({ param: { id: 'a' } }));
  const issueB = await listen(client.ws.issues[':id'].$ws({ param: { id: 'b' } }));
  assert.deepEqual(commands.messages[0], { type: 'ready', stream: 'commands', filters: {} });
  assert.deepEqual(labelsOnly.messages[0], {
    type: 'ready',
    stream: 'commands',
    filters: { plugin: ['labels'] },
  });
  await issueA.until((all) => all.some((event) => event.type === 'issue.snapshot'));
  await issueB.until((all) => all.some((event) => event.type === 'issue.snapshot'));
  assert.equal((issueA.messages[1] as any).snapshot.issue.id, 'a');
  assert.deepEqual(issueB.messages[1], { type: 'issue.snapshot', id: 'b', snapshot: null });

  const added = await fetch(`${url}/commands/labels.add`, {
    ...json({ issueId: 'a', label: 'bug' }),
    headers: { 'content-type': 'application/json', 'x-issues-actor': 'alice' },
  });
  const requestId = added.headers.get('x-request-id');
  await fetch(`${url}/commands/labels.add`, json({ issueId: 'a', label: 'nope' }));
  await create('b');
  await fetch(`${url}/commands/shapes.pair`, json(['x', 1]));

  await commands.until((all) => all.filter((e) => e.type.startsWith('command.')).length === 4);
  const events = commands.messages.filter((e) => e.type.startsWith('command.')) as any[];
  assert.deepEqual(
    events.map((e) => [e.type, e.command, e.plugin, e.mode, e.ok]),
    [
      ['command.executed', 'labels.add', 'labels', 'write', true],
      ['command.failed', 'labels.add', 'labels', 'write', false],
      ['command.executed', 'issues.create', null, 'write', true],
      ['command.executed', 'shapes.pair', 'shapes', 'read', true],
    ],
  );
  assert.equal(events[0].requestId, requestId);
  assert.equal(events[0].actor, 'alice');
  assert.deepEqual(events[0].input, { issueId: 'a', label: 'bug' });
  assert.deepEqual(events[0].result, {
    data: { id: 'a' },
    changedIssues: [{ id: 'a', revision: 2 }],
    warnings: [],
  });
  assert.equal(events[1].error.code, 'ValidationError');
  assert.deepEqual(events[1].changedIssues, []);
  assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq));
  assert.ok(!Number.isNaN(Date.parse(events[0].time)));

  await labelsOnly.until((all) => all.length === 3);
  assert.deepEqual(
    labelsOnly.messages.slice(1).map((e: any) => e.command),
    ['labels.add', 'labels.add'],
  );

  await issues.until((all) => all.filter((e) => e.type === 'issue.changed').length === 2);
  const changes = issues.messages.filter((e) => e.type === 'issue.changed') as any[];
  assert.deepEqual(
    changes.map((e) => [e.id, e.revision, e.command, e.snapshot.revision]),
    [
      ['a', 2, 'labels.add', 2],
      ['b', 1, 'issues.create', 1],
    ],
  );
  assert.deepEqual(changes[0].snapshot.issue.fields.labels, { values: ['bug'] });
  assert.deepEqual(changes[0].snapshot.computed, { 'attachments.summary': { count: 0 } });

  await onlyB.until((all) => all.some((e) => e.type === 'issue.changed'));
  await issueA.until((all) => all.some((e) => e.type === 'issue.changed'));
  await issueB.until((all) => all.some((e) => e.type === 'issue.changed'));
  assert.deepEqual(
    onlyB.messages.filter((e) => e.type === 'issue.changed').map((e: any) => e.id),
    ['b'],
  );
  assert.equal((issueB.messages.at(-1) as any).snapshot.issue.title, 'b');
  assert.equal(
    issueA.messages.filter((e) => e.type === 'issue.changed').length,
    1,
    'issue stream ignores other issues',
  );

  // An action that fails after committing still reports the committed change.
  await fetch(`${url}/commands/shapes.retitle`, json({ id: 'a' }));
  await commands.until((all) => all.some((e: any) => e.command === 'shapes.retitle'));
  const failed = commands.messages.find((e: any) => e.command === 'shapes.retitle') as any;
  assert.equal(failed.error.code, 'ActionFailed');
  assert.deepEqual(failed.changedIssues, [{ id: 'a', revision: 3 }]);
  await issueA.until((all) => all.some((e: any) => e.command === 'shapes.retitle'));
  assert.equal((issueA.messages.at(-1) as any).snapshot.issue.title, 'Renamed');

  issueA.socket.send(JSON.stringify({ type: 'ping' }));
  issueA.socket.send('nonsense');
  await issueA.until((all) => all.some((e) => e.type === 'error'));
  assert.deepEqual(
    issueA.messages.slice(-2).map((e) => e.type),
    ['pong', 'error'],
  );

  const plain = await fetch(`${url}/ws/issues`);
  assert.equal(plain.status, 426);
  assert.equal(((await plain.json()) as any).code, 'UpgradeRequired');
  assert.equal((await fetch(`${url}/ws/issues?computed=nope.field`)).status, 400);

  await stop();
  const closed = await commands.closed;
  assert.equal(closed.code, 1001);
});

test('WebSocket streams accept the token as a query parameter', async (t) => {
  const { url } = await live(t, { token: 'sesame', basePath: '/api' });
  const ws = url.replace(/^http/, 'ws');
  const rejected = new WebSocket(`${ws}/ws/commands`);
  const outcome = await new Promise((resolve) => {
    rejected.onopen = () => resolve('open');
    rejected.onerror = () => resolve('error');
  });
  assert.equal(outcome, 'error');
  const accepted = await listen(new WebSocket(`${ws}/ws/commands?token=sesame`));
  assert.equal(accepted.messages[0]!.type, 'ready');
  accepted.socket.close();
  // The query token is limited to WebSocket routes.
  assert.equal((await fetch(`${url}/meta?token=sesame`)).status, 401);
});

function documentValidator(document: any) {
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
  ajv.addSchema({ ...document, $id: 'https://issues.invalid/openapi.json' });
  return (name: string) =>
    ajv.compile({ $ref: `https://issues.invalid/openapi.json#/components/schemas/${name}` });
}

function refs(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) refs(item, found);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      if (key === '$ref' && typeof item === 'string') found.push(item);
      else refs(item, found);
    }
  return found;
}

function resolvePointer(document: unknown, ref: string): unknown {
  let current: any = document;
  for (const part of ref.slice(2).split('/'))
    current = current?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
  return current;
}

test('--openapi serves a valid OpenAPI 3.1 document, YAML and a Scalar page', async (t) => {
  const { url, api } = await live(t, { openapi: true, token: 'sesame', basePath: '/api' });
  const auth = { headers: { authorization: 'Bearer sesame' } };
  const response = await fetch(`${url}/openapi.json`);
  assert.equal(response.status, 200, 'documentation is public');
  const document = (await response.json()) as any;
  assert.deepEqual(api.openapi, document);
  const yaml = await fetch(`${url}/openapi.yaml`);
  assert.match(yaml.headers.get('content-type')!, /^application\/yaml/);
  assert.deepEqual(parse(await yaml.text()), document);
  const docs = await (await fetch(`${url}/docs`)).text();
  assert.match(
    docs,
    /Scalar\.createApiReference\('#app', \{"url":"\/api\/openapi\.json","showDeveloperTools":"never"\}\)/,
  );

  assert.equal(document.openapi, '3.1.0');
  assert.deepEqual(document.servers, [{ url: '/api' }]);
  assert.deepEqual(document.security, [{ bearer: [] }]);
  assert.deepEqual(document.paths['/health'].get.security, []);
  for (const ref of refs(document)) {
    assert.ok(ref.startsWith('#/'), ref);
    assert.notEqual(resolvePointer(document, ref), undefined, `unresolved ${ref}`);
  }
  for (const name of ['labels.add', 'shapes.pair', 'issues.create'])
    assert.ok(document.paths[`/commands/${name}`].post, name);
  assert.deepEqual(
    document.tags.map((tag: any) => tag.name),
    [
      'Issues',
      'Meta',
      'Realtime',
      'Core commands',
      'Plugin: labels',
      'Plugin: attachments',
      'Plugin: shapes',
    ],
  );
  assert.equal(document.paths['/ws/issues/{id}'].get['x-websocket'], true);
  assert.deepEqual(document.components.schemas['commands.shapes.pair.input'].prefixItems, [
    { $ref: '#/components/schemas/commands.shapes.pair.input/definitions/word' },
    { type: 'number' },
  ]);
  assert.equal(document.components.schemas['commands.shapes.pair.input'].items, false);

  const schema = documentValidator(document);
  for (const name of Object.keys(document.components.schemas)) schema(name);
  const check = (name: string, value: unknown) => {
    const validate = schema(name);
    assert.ok(validate(value), `${name}: ${JSON.stringify(validate.errors)}`);
  };
  check('commands.shapes.pair.input', ['x', 1]);
  assert.equal(schema('commands.shapes.pair.input')(['x', 'y']), false);
  check('TrackerMeta', await (await fetch(`${url}/meta`, auth)).json());
  const created = await (
    await fetch(`${url}/issues`, {
      ...json({ id: 'a', title: 'A', author: 'me', fields: { labels: { values: ['bug'] } } }),
      headers: { ...auth.headers, 'content-type': 'application/json' },
    })
  ).json();
  check('ChangedIssue', (created as any).changedIssues[0]);
  check('IssueSnapshot', await (await fetch(`${url}/issues/a?computed=*`, auth)).json());
  check('IssuePage', await (await fetch(`${url}/issues`, auth)).json());
  check('IssueSearch', { where: [{ field: 'status', op: 'eq', value: 'todo' }], computed: ['*'] });
  check('ApiError', await (await fetch(`${url}/issues/missing`, auth)).json());
  for (const name of ['PluginDescriptor', 'FieldDescriptor']) assert.ok(schema(name));

  const events = await listen(
    new WebSocket(`${url.replace(/^http/, 'ws')}/ws/commands?token=sesame`),
  );
  await fetch(`${url}/commands/labels.add`, {
    ...json({ issueId: 'a', label: 'bug' }),
    headers: { ...auth.headers, 'content-type': 'application/json' },
  });
  await events.until((all) => all.length === 2);
  check('StreamControlEvent', events.messages[0]);
  check('CommandEvent', events.messages[1]);
  events.socket.close();
});

test('OpenAPI routes are absent without the openapi option', async (t) => {
  const cwd = await project(t);
  const api = await createIssueTrackerApi({ cwd });
  t.after(() => api.close());
  for (const path of ['/openapi.json', '/openapi.yaml', '/docs'])
    assert.equal((await api.app.request(path)).status, 404);
  assert.ok(!api.meta.routes.some((route) => route.path === '/docs'));
  assert.ok(api.meta.routes.some((route) => route.path === '/ws/issues/:id'));
});

test('toYaml emits YAML that parses back to the same JSON', () => {
  const value = {
    plain: 'text',
    'needs quotes': 'line\nbreak "quoted" \\ back',
    yes: true,
    no: 'no',
    '200': { nested: [1, -2.5, null, false, [], {}, ['deep', { a: 1 }]] },
    controls: '\u0007\u007f\u0085  ﻿',
    unicode: 'Привет → 🎉',
    '': '',
    '~': '~',
    '- dash': ': colon #hash',
    list: [{ a: 1, b: [2] }, 'x'],
  };
  assert.deepEqual(parse(toYaml(value)), value);
  assert.equal(toYaml([]), '[]\n');
  assert.equal(toYaml('x'), '"x"\n');
});

test('issues-api openapi writes YAML or JSON and validates options', async (t) => {
  const cwd = await project(t);
  const yaml = await exec(process.execPath, [bin, 'openapi', '--base-path', '/api'], { cwd });
  const document = parse(yaml.stdout);
  assert.equal(document.openapi, '3.1.0');
  assert.deepEqual(document.servers, [{ url: '/api' }]);
  assert.equal(document.security, undefined);
  const asJson = await exec(
    process.execPath,
    [bin, 'openapi', '--format', 'json', '--base-path', '/api'],
    {
      cwd,
    },
  );
  assert.deepEqual(JSON.parse(asJson.stdout), document);
  for (const args of [
    ['openapi', '--port', '1'],
    ['openapi', '--format', 'xml'],
    ['types', '--format', 'json'],
    ['--format', 'json'],
  ])
    await assert.rejects(exec(process.execPath, [bin, ...args], { cwd }), (error: any) => {
      assert.equal(error.code, 2, args.join(' '));
      return true;
    });
});
