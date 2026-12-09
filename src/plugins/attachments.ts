import { defineCommand, defineComputed, definePlugin, schema, TrackerError } from '../plugin.js';
import type { JsonObject, Page } from '../plugin.js';

type AttachmentInput = { issueId: string; author: string; alt: string } & (
  { path: string; url?: never } | { url: string; path?: never }
);
export type Attachment = AttachmentInput & { id: string };
type ListInput = { issueId: string; limit?: number; cursor?: string };
type Options = { baseDirectory?: string };

const id = { type: 'string', minLength: 1 };
const idObject = schema<{ id: string }>({
  type: 'object',
  properties: { id },
  required: ['id'],
  additionalProperties: false,
});
const sourceShape = {
  type: 'object',
  properties: {
    issueId: id,
    author: { type: 'string', minLength: 1 },
    alt: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
    url: { type: 'string', pattern: '^[Hh][Tt][Tt][Pp][Ss]?://' },
  },
  required: ['issueId', 'author', 'alt'],
  oneOf: [{ required: ['path'] }, { required: ['url'] }],
  additionalProperties: false,
};
const input = schema<AttachmentInput>(sourceShape);
const attachment = schema<Attachment>({
  ...sourceShape,
  properties: { ...sourceShape.properties, id },
  required: ['id', ...sourceShape.required],
});

export function attachments(options: Options = {}) {
  return definePlugin({
    id: 'attachments',
    version: '1.0.0',
    dataVersion: 1,
    options: { ...options },
    optionsSchema: schema<Options>({
      type: 'object',
      properties: { baseDirectory: { type: 'string', minLength: 1 } },
      additionalProperties: false,
    }),
    collections: { attachments: { schema: attachment, indexes: [{ fields: ['issueId'] }] } },
    commands: {
      add: defineCommand({
        mode: 'write',
        input,
        output: idObject,
        async handler(value, context) {
          const { issueId, author, alt } = value;
          const id = context.newId();
          const record: JsonObject & { id: string } = { id, issueId, author, alt };
          if (value.path !== undefined) record.path = value.path;
          else record.url = value.url;
          await context.records.insert('attachments', record);
          return { id };
        },
      }),
      remove: defineCommand({
        mode: 'write',
        input: idObject,
        output: idObject,
        async handler({ id }, context) {
          await context.records.remove('attachments', id);
          return { id };
        },
      }),
      list: defineCommand({
        mode: 'read',
        input: schema<ListInput>({
          type: 'object',
          properties: {
            issueId: id,
            limit: { type: 'integer', minimum: 1, maximum: 1000 },
            cursor: { type: 'string' },
          },
          required: ['issueId'],
          additionalProperties: false,
        }),
        output: schema<Page<Attachment>>({
          type: 'object',
          properties: { items: { type: 'array', items: attachment }, cursor: { type: 'string' } },
          required: ['items'],
          additionalProperties: false,
        }),
        async handler({ issueId, ...pagination }, context) {
          await context.issues.get(issueId);
          const page = await context.records.query('attachments', {
            ...pagination,
            where: [{ field: 'issueId', op: 'eq', value: issueId }],
          });
          return {
            items: page.items.map(({ value }) => value as unknown as Attachment),
            ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
          };
        },
      }),
    },
    hooks: {
      validate: [
        {
          on: ['attachments/attachments'],
          async handler(changes, context) {
            for (const change of changes) {
              if (change.collection !== 'attachments/attachments' || !change.after) continue;
              const { issueId, url } = change.after.value as unknown as Attachment;
              await context.issues.get(issueId);
              if (url !== undefined && !URL.canParse(url)) {
                throw new TrackerError('ValidationError', 'Invalid attachment URL', {
                  source: 'attachments',
                  path: '/url',
                });
              }
            }
          },
        },
      ],
    },
    computed: {
      summary: defineComputed({
        schema: schema<{ count: number }>({
          type: 'object',
          properties: { count: { type: 'integer', minimum: 0 } },
          required: ['count'],
          additionalProperties: false,
        }),
        resolve({ issue }, context) {
          return context.read(async ({ records }) => {
            let count = 0;
            let cursor: string | undefined;
            do {
              const page = await records.query('attachments', {
                where: [{ field: 'issueId', op: 'eq', value: issue.id }],
                limit: 1000,
                ...(cursor !== undefined ? { cursor } : {}),
              });
              count += page.items.length;
              cursor = page.cursor;
            } while (cursor !== undefined);
            return { count };
          });
        },
      }),
    },
  });
}

export default attachments;
