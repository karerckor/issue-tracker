import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonStorage } from '../src/storage-json.js';
import { storageConformance } from './conformance.js';
import { memoryStorage } from './helpers/memory.js';

storageConformance('memory storage', async (context) => {
  const storage = await memoryStorage().open({ baseDirectory: process.cwd() });
  context.after(() => storage.close());
  return storage;
});

storageConformance('JSON storage', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'issue-tracker-conformance-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const storage = await jsonStorage({ directory }).open({ baseDirectory: process.cwd() });
  context.after(() => storage.close());
  return storage;
});
