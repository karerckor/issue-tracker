import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'issue-tracker-package-'));
const cacheDirectory = process.env.ISSUE_TRACKER_NPM_CACHE ?? join(temporary, 'npm-cache');
const run = (binary, args, cwd = root) =>
  execFileSync(binary, binary === 'npm' ? ['--cache', cacheDirectory, ...args] : args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
try {
  run('npm', ['run', 'build']);
  const [packed] = JSON.parse(
    run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary]),
  );
  assert.ok(packed.files.every((file) => !/^(src|tests|docs|node_modules)\//.test(file.path)));
  const consumer = join(temporary, 'consumer');
  await mkdir(consumer);
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({ private: true, type: 'module' }),
  );
  run(
    'npm',
    [
      'install',
      ...(process.env.ISSUE_TRACKER_NPM_OFFLINE === '1' ? ['--offline'] : []),
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      join(temporary, packed.filename),
    ],
    consumer,
  );
  await writeFile(
    join(consumer, 'smoke.mjs'),
    `
import assert from 'node:assert/strict';
import { mkdir, writeFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createTracker } from '@karerckor-dev/issue-tracker';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';
import { loadConfig } from '@karerckor-dev/issue-tracker/config';
import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses';
import { labels } from '@karerckor-dev/issue-tracker/plugins/labels';
import { attachments } from '@karerckor-dev/issue-tracker/plugins/attachments';
import { conversations } from '@karerckor-dev/issue-tracker/plugins/conversations';
for (const part of ['', '/plugin', '/storage', '/config', '/storage-json', '/plugins/default-statuses', '/plugins/labels', '/plugins/attachments', '/plugins/conversations', '/cli', '/mcp', '/api', '/discovery']) {
  assert.ok(Object.keys(await import('@karerckor-dev/issue-tracker' + part)).length);
}
const here = fileURLToPath(new URL('.', import.meta.url));
const tracker = await createTracker({ storage: jsonStorage({ directory: join(here, 'main') }), plugins: [defaultStatuses(), labels({ values: ['bug'] }), attachments(), conversations()] });
try {
  await tracker.execute('issues.create', { id: 'a', title: 'Packaged', author: 'human' });
  await tracker.execute('labels.add', { issueId: 'a', label: 'bug' });
  await tracker.execute('attachments.add', { issueId: 'a', author: 'human', alt: 'Reference', url: 'https://example.test/a' });
  const thread = await tracker.execute('conversations.createThread', { issueId: 'a' });
  await tracker.execute('conversations.addMessage', { threadId: thread.data.id, author: 'human', body: 'Works' });
  assert.equal((await tracker.getIssue('a')).computed, undefined);
  const full = await tracker.getIssue('a', { computed: ['attachments.summary', 'conversations.summary'] });
  assert.equal(full.computed['attachments.summary'].count, 1);
  assert.equal(full.computed['conversations.summary'].messages, 1);
} finally { await tracker.close(); }
for (const extension of ['json', 'js', 'ts']) {
  const directory = join(here, extension); await mkdir(directory);
  const path = join(directory, 'issues.config.' + extension);
  const moduleSource = "import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json'; import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses'; export default { storage: jsonStorage({ directory: './data' }), plugins: [defaultStatuses()] };";
  const content = extension === 'json' ? JSON.stringify({ storage: { use: '@karerckor-dev/issue-tracker/storage-json', options: { directory: './data' } }, plugins: [{ use: '@karerckor-dev/issue-tracker/plugins/default-statuses' }] }) : moduleSource;
  await writeFile(path, content);
  const configured = await createTracker(await loadConfig({ path, cwd: here }));
  try { await configured.execute('issues.create', { title: extension, author: 'human' }); } finally { await configured.close(); }
  await access(join(directory, 'data', 'snapshot.json'));
}
`,
  );
  run(process.execPath, ['smoke.mjs'], consumer);
  const foreign = join(temporary, 'foreign-project');
  await mkdir(foreign);
  const cli = join(consumer, 'node_modules', '.bin', 'issues');
  const mcp = join(consumer, 'node_modules', '.bin', 'issues-mcp');
  const httpApi = join(consumer, 'node_modules', '.bin', 'issues-api');
  for (const executable of [cli, mcp, httpApi]) assert.ok((await stat(executable)).mode & 0o111);
  const cliJson = (args) => JSON.parse(run(cli, args, foreign));
  cliJson(['init']);
  await writeFile(
    join(foreign, 'scores.ts'),
    `
import { dir } from 'node:console';
const sdk = '@karerckor-dev/issue-tracker/plugin';
const { definePlugin, defineCommand, defineComputed, schema } = await import(sdk);
dir({diagnostic:'foreign plugin loaded'});
export default options => definePlugin({
 id:'scores',description:'Issue estimates',version:'1.0.0',dataVersion:1,options,
 fields:schema({type:'object',properties:{points:{type:'number'}},required:['points'],default:{points:0}}),
 commands:{set:defineCommand({mode:'write',description:'Set estimate points',input:schema({type:'object',properties:{issueId:{type:'string'},points:{type:'number'}},required:['issueId','points'],additionalProperties:false}),output:schema({type:'object',properties:{id:{type:'string'}},required:['id']}),async handler(input,ctx){await ctx.issues.update({id:input.issueId,changes:{fields:{scores:{points:input.points}}}});return{id:input.issueId};}})},
 computed:{double:defineComputed({schema:schema({type:'number'}),resolve(snapshot){return snapshot.issue.fields.scores.points*2;}})},
});
`,
  );
  const configFile = join(foreign, 'issues.config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.plugins.push({ use: './scores.ts', options: { token: 'package-smoke-private-token' } });
  await writeFile(configFile, JSON.stringify(config));
  assert.equal(
    cliJson(['create', '--id', 'cli', '--title', 'CLI issue', '--author', 'human']).data.id,
    'cli',
  );
  cliJson(['scores.set', '--issueId', 'cli', '--points', '5']);
  assert.equal(
    cliJson(['get', 'cli', '--computed', 'scores.double']).computed['scores.double'],
    10,
  );
  assert.equal(cliJson(['list']).items.length, 1);
  assert.equal(
    JSON.stringify(cliJson(['describe'])).includes('package-smoke-private-token'),
    false,
  );
  const client = new Client({ name: 'package-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: mcp,
    args: ['--cwd', foreign],
    stderr: 'pipe',
  });
  let diagnostics = '';
  transport.stderr?.on('data', (chunk) => {
    diagnostics += chunk;
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === 'scores.set'));
    assert.ok(tools.tools.some((tool) => tool.name === 'tracker_get_issue'));
    const resources = await client.listResources();
    assert.equal(resources.resources.length, 5);
    const metadata = await client.readResource({ uri: 'issues://tracker/metadata' });
    const details = JSON.parse(metadata.contents[0].text);
    assert.ok(details.commands['scores.set']);
    assert.equal(details.fields.scores.properties.points.type, 'number');
    assert.equal(JSON.stringify(details).includes('package-smoke-private-token'), false);
    const set = await client.callTool({
      name: 'scores.set',
      arguments: { issueId: 'cli', points: 7 },
    });
    assert.equal(set.isError, undefined);
    const get = await client.callTool({
      name: 'tracker_get_issue',
      arguments: { id: 'cli', computed: ['scores.double'] },
    });
    assert.equal(get.structuredContent.computed['scores.double'], 14);
    const light = await client.callTool({ name: 'tracker_get_issue', arguments: { id: 'cli' } });
    assert.equal(light.structuredContent.computed, undefined);
  } finally {
    await client.close();
  }
  assert.match(diagnostics, /foreign plugin loaded/);
  const declarations = run(httpApi, ['types', '--cwd', foreign]);
  assert.match(declarations, /export type AppType = Hono</);
  assert.match(declarations, /"scores\.set": \{/);
  assert.match(declarations, /"scores\.double": number;/);
  assert.match(run(httpApi, ['openapi', '--cwd', foreign]), /^openapi: "3\.1\.0"/);
  const server = spawn(httpApi, ['--cwd', foreign, '--port', '0', '--openapi'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const [line] = await once(createInterface({ input: server.stdout }), 'line');
    const { url } = JSON.parse(line);
    const meta = await (await fetch(url + '/meta')).json();
    assert.ok(meta.commands['scores.set']);
    assert.deepEqual(
      meta.fields.filter((field) => field.plugin === 'scores').map((f) => [f.name, f.virtual]),
      [
        ['scores', false],
        ['scores.double', true],
      ],
    );
    assert.equal(JSON.stringify(meta).includes('package-smoke-private-token'), false);
    const issue = await (await fetch(url + '/issues/cli?computed=*')).json();
    assert.equal(issue.computed['scores.double'], 14);
    const document = await (await fetch(url + '/openapi.json')).json();
    assert.ok(document.paths['/commands/scores.set'].post);
    assert.match(await (await fetch(url + '/docs')).text(), /createApiReference/);
    const socket = new WebSocket(url.replace(/^http/, 'ws') + '/ws/issues/cli');
    const received = [];
    await new Promise((resolve, reject) => {
      socket.onerror = reject;
      socket.onmessage = (message) => {
        received.push(JSON.parse(message.data));
        if (received.length === 2) resolve();
      };
    });
    socket.close();
    assert.deepEqual(
      received.map((event) => event.type),
      ['ready', 'issue.snapshot'],
    );
    assert.equal(received[1].snapshot.issue.fields.scores.points, 7);
  } finally {
    server.kill('SIGTERM');
    await once(server, 'exit');
  }
  for (const extension of ['js', 'cjs']) {
    const directory = join(temporary, 'foreign-' + extension);
    await mkdir(directory);
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ type: extension === 'js' ? 'module' : 'commonjs' }),
    );
    const configName = 'issues.config.js';
    const imports =
      extension === 'js'
        ? 'const { jsonStorage } = await import(storageModule); const { defaultStatuses } = await import(statusModule); export default'
        : 'const { jsonStorage } = require(storageModule); const { defaultStatuses } = require(statusModule); module.exports =';
    await writeFile(
      join(directory, configName),
      "const storageModule = '@karerckor-dev/issue-tracker/storage-json'; const statusModule = '@karerckor-dev/issue-tracker/plugins/default-statuses'; " +
        imports +
        " { storage: jsonStorage({ directory: './data' }), plugins: [defaultStatuses()] };",
    );
    const args = ['--config', configName];
    const created = JSON.parse(
      run(
        cli,
        [
          ...args,
          'create',
          '--id',
          extension,
          '--title',
          'Foreign ' + extension,
          '--author',
          'human',
        ],
        directory,
      ),
    );
    assert.equal(created.data.id, extension);
    assert.equal(JSON.parse(run(cli, [...args, 'get', extension], directory)).issue.id, extension);
    await stat(join(directory, 'data', 'snapshot.json'));
  }
  await writeFile(
    join(consumer, 'types.mts'),
    `
import { createTracker } from '@karerckor-dev/issue-tracker';
import { jsonStorage } from '@karerckor-dev/issue-tracker/storage-json';
import { defaultStatuses } from '@karerckor-dev/issue-tracker/plugins/default-statuses';
import { labels } from '@karerckor-dev/issue-tracker/plugins/labels';
import { conversations } from '@karerckor-dev/issue-tracker/plugins/conversations';
const tracker = await createTracker({ storage: jsonStorage({directory:'./unused'}), plugins:[defaultStatuses(), labels({values:['bug']}), conversations()] });
await tracker.execute('labels.add', {issueId:'a',label:'bug'});
// @ts-expect-error unknown command names must stay rejected in the packed declarations
await tracker.execute('labels.unknown', {});
// @ts-expect-error input shape is checked
await tracker.execute('labels.add', {issueId:'a',label:1});
const issue = await tracker.getIssue('a', {computed:['conversations.summary']});
const count: number | undefined = issue.computed?.['conversations.summary'].messages;
const value: string[] | undefined = issue.issue.fields.labels?.values;
await tracker.close();
`,
  );
  run(
    join(root, 'node_modules/.bin/tsc'),
    [
      '--strict',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--skipLibCheck',
      '--noEmit',
      join(consumer, 'types.mts'),
    ],
    consumer,
  );
  console.log(
    'Package smoke passed: 13 public exports, npm bin links, foreign-project CLI, MCP tools/resources, HTTP API with WebSocket and OpenAPI, JSON/JS/TS configs and declaration types.',
  );
  console.log('Tarball contains ' + packed.files.length + ' files; source/tests/docs excluded.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
