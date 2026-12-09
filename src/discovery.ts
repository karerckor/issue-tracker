import type {
  IssueSnapshot,
  JsonObject,
  Query,
  Schema,
  TrackerConfig,
  TrackerDescription,
} from './types.js';
import { clone, validate } from './schema.js';
import { fail } from './errors.js';
import { queryRecords } from './query.js';
import { coreCommands } from './core/commands.js';
import {
  issueSchema as baseIssueSchema,
  resolve,
  validateQuery,
  type Resolved,
} from './core/registry.js';

export type { CommandDescription, TrackerDescription } from './types.js';

const scalar = { type: ['string', 'number', 'boolean', 'null'] };
const predicate = (op: string, value: object) => ({
  type: 'object',
  properties: { field: { type: 'string', minLength: 1 }, op: { const: op }, value },
  required: ['field', 'op', 'value'],
  additionalProperties: false,
});
export const querySchema: Schema<Query> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    where: {
      type: 'array',
      items: {
        oneOf: [
          predicate('eq', scalar),
          predicate('contains', scalar),
          predicate('in', { type: 'array', items: scalar }),
        ],
      },
    },
    orderBy: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string', minLength: 1 },
          direction: { enum: ['asc', 'desc'] },
        },
        required: ['field'],
        additionalProperties: false,
      },
    },
    limit: { type: 'integer', minimum: 1, maximum: 1000 },
    cursor: { type: 'string' },
  },
};
export const snapshotSchema: Schema<IssueSnapshot> = {
  type: 'object',
  required: ['issue', 'revision'],
  additionalProperties: false,
  properties: {
    issue: baseIssueSchema,
    revision: { type: 'integer', minimum: 1 },
    computed: { type: 'object', additionalProperties: true },
  },
};

export function descriptionFromResolved(resolved: Resolved, storageId: string): TrackerDescription {
  if (typeof storageId !== 'string' || !storageId)
    fail('InvalidConfig', 'Storage plugin needs a nonempty ID');
  const commands = new Map([...coreCommands(), ...resolved.commands]);
  const issueSchema = {
    ...clone(baseIssueSchema),
    properties: {
      ...(clone(baseIssueSchema.properties) as object),
      status: { type: 'string', enum: [...resolved.workflow.states] },
    },
  };
  return clone({
    formatVersion: 1,
    issueSchema,
    snapshotSchema: {
      ...snapshotSchema,
      properties: { ...(snapshotSchema.properties as object), issue: issueSchema },
    },
    storage: { id: storageId },
    workflow: {
      initial: resolved.workflow.initial,
      states: [...resolved.workflow.states],
      transitions: resolved.workflow.transitions.map(([from, to]) => [from, to]),
    },
    plugins: resolved.plugins.map((p) => ({
      id: p.id,
      version: p.version,
      dataVersion: p.dataVersion,
      dependencies: p.dependencies ?? {},
      ...(p.description !== undefined ? { description: p.description } : {}),
    })),
    commands: Object.fromEntries(
      [...commands].map(([name, { definition: d }]) => [
        name,
        {
          mode: d.mode,
          input: d.input,
          output: d.output,
          ...(d.description !== undefined ? { description: d.description } : {}),
        },
      ]),
    ),
    computed: Object.fromEntries(
      [...resolved.computed].map(([name, { definition: d }]) => [
        name,
        {
          schema: d.schema,
          ...(d.description !== undefined ? { description: d.description } : {}),
        },
      ]),
    ),
    fields: Object.fromEntries(
      resolved.plugins.filter((p) => p.fields).map((p) => [p.id, p.fields]),
    ),
    requiredFields: resolved.plugins.filter((p) => p.fields && p.fieldsRequired).map((p) => p.id),
    collections: Object.fromEntries(
      resolved.plugins.flatMap((p) =>
        Object.entries(resolved.schemas[p.id]!.collections).map(([name, definition]) => [
          name,
          {
            schema: definition.schema,
            ...(definition.indexes
              ? {
                  indexes: definition.indexes.map((index) => ({
                    fields: [...index.fields],
                    ...(index.unique !== undefined ? { unique: index.unique } : {}),
                  })),
                }
              : {}),
          },
        ]),
      ),
    ),
    query: {
      schema: querySchema,
      operators: ['eq', 'in', 'contains'],
      computed: false,
      maxPageSize: 1000,
    },
  }) as unknown as TrackerDescription;
}

/** Describes configuration without initializing or accessing its storage. */
export function describeConfig(config: TrackerConfig): TrackerDescription {
  return descriptionFromResolved(resolve(config), config.storage.id);
}

/** Issue shape and extension schemas remain separately scoped JSON Schema documents. */
export function schemaView(description: TrackerDescription): JsonObject {
  return clone({
    issue: description.issueSchema,
    snapshot: description.snapshotSchema,
    fields: description.fields,
    requiredNamespaces: description.requiredFields,
    computed: description.computed,
    query: description.query.schema,
    workflow: description.workflow,
  }) as unknown as JsonObject;
}

/** Validates query grammar and registered persisted field paths without opening storage. */
export function validateIssueQuery(description: TrackerDescription, query: Query): void {
  validate(querySchema, query, 'query');
  validateQuery(query, {
    ...description.issueSchema,
    properties: {
      ...(description.issueSchema.properties as object),
      fields: { type: 'object', properties: description.fields },
    },
  });
  queryRecords([], query);
}
