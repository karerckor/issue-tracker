import type { AnyCommand, Schema, WriteContext } from '../types.js';
const text = { type: 'string', minLength: 1 },
  revision = { type: 'integer', minimum: 1 },
  links = { type: 'array', items: text },
  fields = { type: 'object', additionalProperties: { type: 'object' } };
const object = (properties: object, required: string[]): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const commandInputs = {
  create: object(
    {
      id: text,
      title: { type: 'string', pattern: '\\S' },
      body: { type: 'string' },
      author: { type: 'string', pattern: '\\S' },
      status: text,
      related: links,
      blockers: links,
      subtasks: links,
      fields,
    },
    ['title', 'author'],
  ),
  update: object(
    {
      id: text,
      expectedRevision: revision,
      changes: object(
        { title: { type: 'string', pattern: '\\S' }, body: { type: 'string' }, fields },
        [],
      ),
    },
    ['id', 'changes'],
  ),
  transition: object({ id: text, expectedRevision: revision, status: text }, ['id', 'status']),
  link: object(
    {
      id: text,
      expectedRevision: revision,
      target: text,
      relation: { enum: ['related', 'blockers', 'subtasks'] },
    },
    ['id', 'target', 'relation'],
  ),
};
export function coreCommands(): Map<string, { owner: string; definition: AnyCommand }> {
  const map = new Map<string, { owner: string; definition: AnyCommand }>();
  for (const name of ['create', 'update', 'transition', 'link', 'unlink'] as const) {
    map.set(`issues.${name}`, {
      owner: 'issues',
      definition: {
        mode: 'write',
        input: commandInputs[name === 'unlink' ? 'link' : name],
        output: object({ id: text }, ['id']),
        async handler(input: any, ctx: WriteContext) {
          const snapshot = await ctx.issues[name](input);
          return { id: snapshot.issue.id };
        },
      },
    });
  }
  return map;
}
