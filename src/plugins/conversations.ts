import { defineCommand, defineComputed, definePlugin, schema, TrackerError } from '../plugin.js';
import type { Page, Query, ReadContext, Schema, StoredRecord } from '../plugin.js';

type ThreadInput = { issueId: string };
type MessageInput = { threadId: string; author: string; body: string };
type Pagination = { limit?: number; cursor?: string };
export type Thread = ThreadInput & { id: string };
export type Message = MessageInput & { id: string; createdAt: string };

const id = { type: 'string', minLength: 1 };
const body = { type: 'string', pattern: '\\S' };
const messageProperties = { threadId: id, author: { type: 'string', minLength: 1 }, body };
const requiredMessageProperties = ['threadId', 'author', 'body'];
const pagination = {
  limit: { type: 'integer', minimum: 1, maximum: 1000 },
  cursor: { type: 'string' },
};
const idObject = schema<{ id: string }>({
  type: 'object',
  properties: { id },
  required: ['id'],
  additionalProperties: false,
});
const thread = schema<Thread>({
  type: 'object',
  properties: { id, issueId: id },
  required: ['id', 'issueId'],
  additionalProperties: false,
});
const message = schema<Message>({
  type: 'object',
  properties: { id, ...messageProperties, createdAt: { type: 'string', format: 'date-time' } },
  required: ['id', ...requiredMessageProperties, 'createdAt'],
  additionalProperties: false,
});

function pageSchema<T>(item: Schema<T>) {
  return schema<Page<T>>({
    type: 'object',
    properties: { items: { type: 'array', items: item }, cursor: pagination.cursor },
    required: ['items'],
    additionalProperties: false,
  });
}

function pageValues<T>(page: Page<StoredRecord>): Page<T> {
  return {
    items: page.items.map(({ value }) => value as T),
    ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
  };
}

async function getThread(context: ReadContext, id: string) {
  const found = await context.records.get('threads', id);
  if (!found)
    throw new TrackerError('RecordNotFound', 'Thread not found', {
      collection: 'conversations/threads',
      id,
    });
  return found.value as Thread;
}

async function countMessages(context: ReadContext, threadIds: string[]) {
  let count = 0;
  let cursor: string | undefined;
  const where: Query['where'] = [{ field: 'threadId', op: 'in', value: threadIds }];
  do {
    const page = await context.records.query('messages', {
      where,
      limit: 1000,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    count += page.items.length;
    cursor = page.cursor;
  } while (cursor !== undefined);
  return count;
}

export function conversations() {
  return definePlugin({
    id: 'conversations',
    version: '1.0.0',
    dataVersion: 1,
    collections: {
      threads: { schema: thread, indexes: [{ fields: ['issueId'] }] },
      messages: { schema: message, indexes: [{ fields: ['threadId'] }] },
    },
    commands: {
      createThread: defineCommand({
        mode: 'write',
        input: schema<ThreadInput>({
          type: 'object',
          properties: { issueId: id },
          required: ['issueId'],
          additionalProperties: false,
        }),
        output: idObject,
        async handler({ issueId }, context) {
          const id = context.newId();
          await context.records.insert('threads', { id, issueId });
          return { id };
        },
      }),
      addMessage: defineCommand({
        mode: 'write',
        input: schema<MessageInput>({
          type: 'object',
          properties: messageProperties,
          required: requiredMessageProperties,
          additionalProperties: false,
        }),
        output: idObject,
        async handler(input, context) {
          const id = context.newId();
          await context.records.insert('messages', { ...input, id, createdAt: context.now() });
          return { id };
        },
      }),
      editMessage: defineCommand({
        mode: 'write',
        input: schema<{ id: string; body: string }>({
          type: 'object',
          properties: { id, body },
          required: ['id', 'body'],
          additionalProperties: false,
        }),
        output: idObject,
        async handler({ id, body }, context) {
          const existing = await context.records.get('messages', id);
          if (!existing)
            throw new TrackerError('RecordNotFound', 'Message not found', {
              collection: 'conversations/messages',
              id,
            });
          await context.records.replace('messages', { ...existing.value, body });
          return { id };
        },
      }),
      removeMessage: defineCommand({
        mode: 'write',
        input: idObject,
        output: idObject,
        async handler({ id }, context) {
          await context.records.remove('messages', id);
          return { id };
        },
      }),
      listThreads: defineCommand({
        mode: 'read',
        input: schema<ThreadInput & Pagination>({
          type: 'object',
          properties: { issueId: id, ...pagination },
          required: ['issueId'],
          additionalProperties: false,
        }),
        output: pageSchema(thread),
        async handler({ issueId, ...pagination }, context) {
          await context.issues.get(issueId);
          const page = await context.records.query('threads', {
            ...pagination,
            where: [{ field: 'issueId', op: 'eq', value: issueId }],
          });
          return pageValues<Thread>(page);
        },
      }),
      listMessages: defineCommand({
        mode: 'read',
        input: schema<{ threadId: string } & Pagination>({
          type: 'object',
          properties: { threadId: id, ...pagination },
          required: ['threadId'],
          additionalProperties: false,
        }),
        output: pageSchema(message),
        async handler({ threadId, ...pagination }, context) {
          await getThread(context, threadId);
          const page = await context.records.query('messages', {
            ...pagination,
            where: [{ field: 'threadId', op: 'eq', value: threadId }],
            orderBy: [{ field: 'createdAt' }],
          });
          return pageValues<Message>(page);
        },
      }),
    },
    hooks: {
      validate: [
        {
          on: ['conversations/threads', 'conversations/messages'],
          async handler(changes, context) {
            for (const change of changes) {
              if (!change.after) continue;
              const value = change.after.value;
              if (change.collection === 'conversations/threads') {
                await context.issues.get((value as Thread).issueId);
              } else if (change.collection === 'conversations/messages') {
                const parent = await getThread(context, (value as Message).threadId);
                await context.issues.get(parent.issueId);
              }
            }
          },
        },
      ],
    },
    computed: {
      summary: defineComputed({
        schema: schema<{ threads: number; messages: number }>({
          type: 'object',
          properties: {
            threads: { type: 'integer', minimum: 0 },
            messages: { type: 'integer', minimum: 0 },
          },
          required: ['threads', 'messages'],
          additionalProperties: false,
        }),
        resolve({ issue }, context) {
          return context.read(async (snapshot) => {
            let threads = 0;
            let messages = 0;
            let cursor: string | undefined;
            do {
              const page = await snapshot.records.query('threads', {
                where: [{ field: 'issueId', op: 'eq', value: issue.id }],
                limit: 1000,
                ...(cursor !== undefined ? { cursor } : {}),
              });
              const threadIds = page.items.map(({ value }) => value.id);
              threads += threadIds.length;
              if (threadIds.length) messages += await countMessages(snapshot, threadIds);
              cursor = page.cursor;
            } while (cursor !== undefined);
            return { threads, messages };
          });
        },
      }),
    },
  });
}

export default conversations;
