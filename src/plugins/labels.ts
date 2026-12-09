import { defineCommand, definePlugin, schema, TrackerError } from '../plugin.js';
import type { Issue, StoredRecord, WriteContext } from '../plugin.js';

type Labels = { values: string[] };
type Assignment = { issueId: string; label: string };

const fields = schema<Labels>({
  type: 'object',
  properties: { values: { type: 'array', items: { type: 'string' }, default: [] } },
  required: ['values'],
  additionalProperties: false,
  default: { values: [] },
});
const assignment = schema<Assignment>({
  type: 'object',
  properties: { issueId: { type: 'string', minLength: 1 }, label: { type: 'string' } },
  required: ['issueId', 'label'],
  additionalProperties: false,
});
const result = schema<{ id: string }>({
  type: 'object',
  properties: { id: { type: 'string', minLength: 1 } },
  required: ['id'],
  additionalProperties: false,
});

function storedLabels(record?: StoredRecord) {
  return (record?.value.fields as Issue['fields'] | undefined)?.labels;
}

async function changeLabel({ issueId, label }: Assignment, context: WriteContext, add: boolean) {
  const { issue } = await context.issues.get(issueId);
  const values = (issue.fields.labels as Labels | undefined)?.values ?? [];
  const assigned = values.includes(label);
  if (assigned !== add) {
    const updated = add ? [...values, label] : values.filter((value) => value !== label);
    await context.issues.update({
      id: issueId,
      changes: { fields: { labels: { values: updated } } },
    });
  }
  return { id: issueId };
}

export function labels(options: Labels) {
  return definePlugin({
    id: 'labels',
    version: '1.0.0',
    dataVersion: 1,
    options: { ...options },
    optionsSchema: schema<Labels>({
      type: 'object',
      properties: { values: { type: 'array', items: { type: 'string' } } },
      required: ['values'],
      additionalProperties: false,
    }),
    fields,
    commands: {
      add: defineCommand({
        mode: 'write',
        input: assignment,
        output: result,
        handler: (input, context) => changeLabel(input, context, true),
      }),
      remove: defineCommand({
        mode: 'write',
        input: assignment,
        output: result,
        handler: (input, context) => changeLabel(input, context, false),
      }),
    },
    hooks: {
      prepare: [
        {
          on: ['issues'],
          handler(change) {
            const current = storedLabels(change.after);
            if (!Array.isArray(current?.values)) return;
            const values = [...new Set(current.values)];
            if (values.length < current.values.length) {
              return { fields: { labels: { ...current, values } } };
            }
          },
        },
      ],
      validate: [
        {
          on: ['issues'],
          handler(changes, context) {
            const allowed = new Set(context.options.values as string[]);
            for (const change of changes) {
              if (change.collection !== 'issues') continue;
              const before = new Set((storedLabels(change.before) as Labels | undefined)?.values);
              const after = (storedLabels(change.after) as Labels | undefined)?.values ?? [];
              for (const value of after) {
                if (!before.has(value) && !allowed.has(value)) {
                  throw new TrackerError('ValidationError', 'Label is not allowed', {
                    source: 'labels',
                    path: '/fields/labels/values',
                    id: change.id,
                    label: value,
                  });
                }
              }
            }
          },
        },
      ],
    },
  });
}

export default labels;
