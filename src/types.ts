export type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type Awaitable<T> = T | Promise<T>;
export type Schema<T = unknown> = Readonly<Record<string, unknown>> & { readonly __type?: T };
export type InferSchema<S> = S extends Schema<infer T> ? T : never;

export interface Workflow {
  initial: string;
  states: string[];
  transitions: [string, string][];
}
export type Relation = 'related' | 'blockers' | 'subtasks';
export interface Issue {
  id: string;
  title: string;
  body: string;
  status: string;
  author: string;
  related: string[];
  blockers: string[];
  subtasks: string[];
  fields: Record<string, JsonObject>;
}
export interface IssueSnapshot {
  issue: Issue;
  revision: number;
}
export interface StoredRecord<T = JsonObject> {
  value: T & { id: string };
  revision: number;
}
export interface Predicate {
  field: string;
  op: 'eq' | 'in' | 'contains';
  value: JsonScalar | JsonScalar[];
}
export interface Order {
  field: string;
  direction?: 'asc' | 'desc';
}
export interface Query {
  where?: Predicate[];
  orderBy?: Order[];
  limit?: number;
  cursor?: string;
}
export interface Page<T> {
  items: T[];
  cursor?: string;
}
export interface IndexDefinition {
  fields: string[];
  unique?: boolean;
}
export interface CollectionDefinition {
  schema: Schema;
  indexes?: IndexDefinition[];
}
export interface PersistedPlugin {
  dataVersion: number;
  fields?: Schema;
  fieldsRequired?: boolean;
  collections: Record<string, CollectionDefinition>;
}
export interface StoreRegistry {
  formatVersion: 1;
  schemaEpoch: number;
  workflow?: Workflow;
  plugins: Record<string, PersistedPlugin>;
}
export interface ReadTransaction {
  getRegistry(): Promise<StoreRegistry>;
  get(collection: string, id: string): Promise<StoredRecord | undefined>;
  query(collection: string, query?: Query): Promise<Page<StoredRecord>>;
}
export interface WriteTransaction extends ReadTransaction {
  setRegistry(registry: StoreRegistry): Promise<void>;
  insert(collection: string, value: JsonObject & { id: string }): Promise<StoredRecord>;
  replace(
    collection: string,
    value: JsonObject & { id: string },
    expectedRevision?: number,
  ): Promise<StoredRecord>;
  remove(collection: string, id: string, expectedRevision?: number): Promise<void>;
}
export interface MaintenanceSession {
  read<T>(fn: (tx: ReadTransaction) => Awaitable<T>): Promise<T>;
  write<T>(fn: (tx: WriteTransaction) => Awaitable<T>): Promise<T>;
}
export interface StorageConnection extends MaintenanceSession {
  maintenance<T>(fn: (session: MaintenanceSession) => Awaitable<T>): Promise<T>;
  close(): Promise<void>;
}
export interface StoragePlugin {
  id: string;
  open(context: { baseDirectory: string }): Promise<StorageConnection>;
}
export interface StoreState {
  registry: StoreRegistry;
  collections: Record<string, Record<string, StoredRecord>>;
}

export interface CallContext {
  actor?: string;
  requestId?: string;
  signal?: AbortSignal;
  metadata?: JsonObject;
}
export interface BaseContext {
  readonly options: JsonObject;
  readonly call: Readonly<CallContext>;
  now(): string;
  newId(): string;
}
export interface IssueReader {
  get(id: string): Promise<IssueSnapshot>;
  list(query?: Query): Promise<Page<IssueSnapshot>>;
}
export interface RecordReader {
  get(collection: string, id: string): Promise<StoredRecord | undefined>;
  query(collection: string, query?: Query): Promise<Page<StoredRecord>>;
}
export interface ReadContext extends BaseContext {
  readonly issues: IssueReader;
  readonly records: RecordReader;
  read<T>(fn: (context: ReadContext) => Awaitable<T>): Promise<T>;
}
export interface CreateIssueInput {
  id?: string;
  title: string;
  body?: string;
  author: string;
  status?: string;
  related?: string[];
  blockers?: string[];
  subtasks?: string[];
  fields?: Record<string, JsonObject>;
}
export interface UpdateIssueInput {
  id: string;
  expectedRevision?: number;
  changes: { title?: string; body?: string; fields?: Record<string, JsonObject> };
}
export interface TransitionInput {
  id: string;
  status: string;
  expectedRevision?: number;
}
export interface LinkInput {
  id: string;
  relation: Relation;
  target: string;
  expectedRevision?: number;
}
export interface IssueWriter {
  create(input: CreateIssueInput): Promise<IssueSnapshot>;
  update(input: UpdateIssueInput): Promise<IssueSnapshot>;
  transition(input: TransitionInput): Promise<IssueSnapshot>;
  link(input: LinkInput): Promise<IssueSnapshot>;
  unlink(input: LinkInput): Promise<IssueSnapshot>;
}
export interface RecordWriter {
  insert(collection: string, value: JsonObject & { id: string }): Promise<StoredRecord>;
  replace(
    collection: string,
    value: JsonObject & { id: string },
    expectedRevision?: number,
  ): Promise<StoredRecord>;
  remove(collection: string, id: string, expectedRevision?: number): Promise<void>;
}
export interface WriteContext extends BaseContext {
  readonly issues: IssueReader & IssueWriter;
  readonly records: RecordReader & RecordWriter;
}
export interface ActionContext extends BaseContext {
  readonly issues: IssueReader;
  execute(name: string, input: unknown): Promise<CommandResult>;
}
export type CommandMode = 'read' | 'write' | 'action';
export type ContextFor<M extends CommandMode> = {
  read: ReadContext;
  write: WriteContext;
  action: ActionContext;
}[M];
export interface CommandDefinition<I = unknown, O = unknown, M extends CommandMode = CommandMode> {
  mode: M;
  description?: string;
  input: Schema<I>;
  output: Schema<O>;
  handler(input: I, context: ContextFor<M>): Awaitable<O>;
}
export type AnyCommand = CommandDefinition<any, any, any>;
export interface ComputedDefinition<T = unknown> {
  description?: string;
  schema: Schema<T>;
  resolve(snapshot: IssueSnapshot, context: ReadContext): Awaitable<T>;
}
export interface MutationChange {
  collection: string;
  id: string;
  cause: string;
  causes?: string[];
  before?: StoredRecord;
  after?: StoredRecord;
}
export interface PrepareHook {
  on?: string[];
  handler(change: Readonly<MutationChange>, context: ReadContext): Awaitable<JsonObject | void>;
}
export interface ValidateHook {
  on?: string[];
  handler(changes: readonly MutationChange[], context: ReadContext): Awaitable<void>;
}
export interface HookWarning {
  pluginId: string;
  code: string;
  message: string;
}
export interface ChangedIssue {
  id: string;
  revision: number;
}
export interface CommitNotification {
  changes: readonly MutationChange[];
  changedIssues: ChangedIssue[];
}
export interface AfterCommitHook {
  handler(notification: Readonly<CommitNotification>, context: BaseContext): Awaitable<void>;
}
export interface MigrationContext extends BaseContext {
  readonly issues: IssueReader & {
    setFields(id: string, fields: JsonObject | null): Promise<void>;
  };
  readonly records: RecordReader & RecordWriter;
}
export interface MigrationStep {
  from: number;
  to: number;
  schema?: {
    fields?: Schema;
    fieldsRequired?: boolean;
    collections?: Record<string, CollectionDefinition>;
  };
  migrate(context: MigrationContext): Awaitable<void>;
}
export interface PluginDefinition<
  ID extends string = string,
  C extends Record<string, AnyCommand> = Record<string, AnyCommand>,
  V extends Record<string, ComputedDefinition<any>> = Record<string, ComputedDefinition<any>>,
  F = JsonObject,
> {
  id: ID;
  description?: string;
  version: string;
  dataVersion: number;
  options?: JsonObject;
  optionsSchema?: Schema;
  dependencies?: Record<string, string>;
  fields?: Schema<F>;
  fieldsRequired?: boolean;
  collections?: Record<string, CollectionDefinition>;
  commands?: C;
  computed?: V;
  hooks?: { prepare?: PrepareHook[]; validate?: ValidateHook[]; afterCommit?: AfterCommitHook[] };
  workflow?: Workflow;
  migrations?: MigrationStep[];
}
export type AnyPlugin = PluginDefinition<
  string,
  Record<string, AnyCommand>,
  Record<string, ComputedDefinition<any>>,
  any
>;
export interface TrackerConfig<P extends readonly AnyPlugin[] = readonly AnyPlugin[]> {
  storage: StoragePlugin;
  plugins?: P;
  workflow?: Workflow;
  baseDirectory?: string;
  clock?: () => Date;
  generateId?: () => string;
}
export interface CommandResult<T = unknown> {
  data: T;
  changedIssues: ChangedIssue[];
  warnings: HookWarning[];
}
export interface CommandDescription {
  mode: CommandMode;
  input: Schema;
  output: Schema;
  description?: string;
}
export type TrackerDescription = JsonObject & {
  formatVersion: 1;
  issueSchema: Schema<Issue>;
  snapshotSchema: Schema<IssueSnapshot>;
  storage: { id: string };
  plugins: {
    id: string;
    version: string;
    dataVersion: number;
    description?: string;
    dependencies: Record<string, string>;
  }[];
  commands: Record<string, CommandDescription>;
  computed: Record<string, { schema: Schema; description?: string }>;
  fields: Record<string, Schema>;
  requiredFields: string[];
  collections: Record<string, CollectionDefinition>;
  workflow: Workflow;
  query: { schema: Schema<Query>; operators: string[]; computed: false; maxPageSize: number };
};
export interface CoreCommands {
  'issues.create': { input: CreateIssueInput; output: { id: string } };
  'issues.update': { input: UpdateIssueInput; output: { id: string } };
  'issues.transition': { input: TransitionInput; output: { id: string } };
  'issues.link': { input: LinkInput; output: { id: string } };
  'issues.unlink': { input: LinkInput; output: { id: string } };
}
type PluginCommands<U> =
  U extends PluginDefinition<infer ID, infer C, any, any>
    ? {
        [K in keyof C & string as `${ID}.${K}`]: C[K] extends CommandDefinition<
          infer I,
          infer O,
          any
        >
          ? { input: I; output: O }
          : never;
      }
    : never;
type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I,
) => void
  ? I
  : never;
export type CommandsOf<P extends readonly AnyPlugin[]> = CoreCommands &
  UnionToIntersection<PluginCommands<P[number]>>;
type PluginComputed<U> =
  U extends PluginDefinition<infer ID, any, infer C, any>
    ? {
        [K in keyof C & string as `${ID}.${K}`]: C[K] extends ComputedDefinition<infer O>
          ? O
          : never;
      }
    : never;
export type ComputedOf<P extends readonly AnyPlugin[]> = UnionToIntersection<
  PluginComputed<P[number]>
>;
type PluginFields<U> =
  U extends PluginDefinition<infer ID, any, any, infer F> ? { [K in ID]?: F } : never;
export type FieldsOf<P extends readonly AnyPlugin[]> = [P[number]] extends [never]
  ? {}
  : UnionToIntersection<PluginFields<P[number]>>;
export type TypedSnapshot<P extends readonly AnyPlugin[]> = Omit<IssueSnapshot, 'issue'> & {
  issue: Omit<Issue, 'fields'> & { fields: FieldsOf<P> };
};
export interface Tracker<P extends readonly AnyPlugin[] = readonly AnyPlugin[]> {
  execute<N extends keyof CommandsOf<P> & string>(
    name: N,
    input: CommandsOf<P>[N] extends { input: infer I } ? I : unknown,
    call?: CallContext,
  ): Promise<CommandResult<CommandsOf<P>[N] extends { output: infer O } ? O : unknown>>;
  getIssue<const K extends readonly (keyof ComputedOf<P> & string)[] = readonly []>(
    id: string,
    options?: { computed?: K; context?: CallContext },
  ): Promise<TypedSnapshot<P> & { computed?: Pick<ComputedOf<P>, K[number]> }>;
  listIssues(query?: Query, call?: CallContext): Promise<Page<TypedSnapshot<P>>>;
  describe(): TrackerDescription;
  close(): Promise<void>;
}
