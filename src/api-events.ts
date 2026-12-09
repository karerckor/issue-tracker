import type {
  ChangedIssue,
  CommandMode,
  CommandResult,
  IssueSnapshot,
  JsonObject,
} from './types.js';

/** Realtime streams served over WebSocket. */
export type EventStream = 'commands' | 'issues' | 'issue';

export interface EventBase {
  /** Monotonic sequence number for this server process. */
  seq: number;
  /** ISO timestamp of publication. */
  time: string;
  requestId?: string;
  actor?: string;
}
export interface CommandExecutedEvent extends EventBase {
  type: 'command.executed';
  command: string;
  plugin: string | null;
  mode: CommandMode;
  ok: true;
  input: unknown;
  result: CommandResult;
}
export interface CommandFailedEvent extends EventBase {
  type: 'command.failed';
  command: string;
  plugin: string | null;
  mode: CommandMode;
  ok: false;
  input: unknown;
  error: { code: string; message: string; details: JsonObject };
  /** Issues committed before an action failed; their changes remain. */
  changedIssues: ChangedIssue[];
}
export type CommandEvent = CommandExecutedEvent | CommandFailedEvent;
export interface IssueChangedEvent extends EventBase {
  type: 'issue.changed';
  id: string;
  /** Revision written by the command. The snapshot can be newer. */
  revision: number;
  command: string;
  /** Current snapshot (with requested computed fields), or null if it could not be read. */
  snapshot: (IssueSnapshot & { computed?: Record<string, unknown> }) | null;
}
export interface IssueSnapshotEvent {
  type: 'issue.snapshot';
  id: string;
  snapshot: (IssueSnapshot & { computed?: Record<string, unknown> }) | null;
}
export interface ReadyEvent {
  type: 'ready';
  stream: EventStream;
  filters: JsonObject;
}
export interface ErrorEvent {
  type: 'error';
  error: { code: string; message: string; details: JsonObject };
}
export type ServerEvent =
  | CommandEvent
  | IssueChangedEvent
  | IssueSnapshotEvent
  | ReadyEvent
  | ErrorEvent
  | { type: 'pong' };

export interface Subscriber {
  stream: EventStream;
  /** Issue IDs to follow; undefined follows every issue. */
  ids?: ReadonlySet<string>;
  commands?: ReadonlySet<string>;
  plugins?: ReadonlySet<string>;
  computed?: readonly string[];
  send(event: ServerEvent): void;
  close(code: number, reason: string): void;
}

export interface CommandOutcome {
  command: string;
  plugin: string | null;
  mode: CommandMode;
  input: unknown;
  requestId?: string;
  actor?: string;
  result?: CommandResult;
  error?: CommandFailedEvent['error'];
  changedIssues: ChangedIssue[];
}

type LoadSnapshot = (
  id: string,
  computed: readonly string[],
) => Promise<IssueSnapshotEvent['snapshot']>;

/**
 * Fans command outcomes out to WebSocket subscribers. Publication is
 * serialized so every subscriber observes events in commit order of this
 * process, and never delays the HTTP response that caused it.
 */
export class EventHub {
  readonly subscribers = new Set<Subscriber>();
  #seq = 0;
  #queue: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(private readonly load: LoadSnapshot) {}

  get closed(): boolean {
    return this.#closed;
  }

  add(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  /** Runs a task in publication order, e.g. an initial snapshot before later changes. */
  run(task: () => Promise<void>): void {
    if (this.#closed) return;
    this.#queue = this.#queue.then(task).catch(() => {});
  }

  publish(outcome: CommandOutcome): void {
    if (this.#closed || !this.subscribers.size) return;
    this.#queue = this.#queue.then(() => this.#dispatch(outcome)).catch(() => {});
  }

  async #dispatch(outcome: CommandOutcome): Promise<void> {
    const time = new Date().toISOString();
    const base = () => ({
      seq: ++this.#seq,
      time,
      ...(outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}),
      ...(outcome.actor !== undefined ? { actor: outcome.actor } : {}),
    });
    const common = {
      command: outcome.command,
      plugin: outcome.plugin,
      mode: outcome.mode,
      input: outcome.input,
    };
    for (const subscriber of this.subscribers) {
      if (subscriber.stream !== 'commands') continue;
      if (subscriber.commands && !subscriber.commands.has(outcome.command)) continue;
      if (subscriber.plugins && !subscriber.plugins.has(outcome.plugin ?? 'issues')) continue;
      subscriber.send(
        outcome.error
          ? {
              type: 'command.failed',
              ...base(),
              ...common,
              ok: false,
              error: outcome.error,
              changedIssues: outcome.changedIssues,
            }
          : { type: 'command.executed', ...base(), ...common, ok: true, result: outcome.result! },
      );
    }

    // Keep the last revision per issue when an action changed one issue several times.
    const changed = new Map<string, number>();
    for (const { id, revision } of outcome.changedIssues)
      changed.set(id, Math.max(revision, changed.get(id) ?? 0));
    const snapshots = new Map<string, Promise<IssueSnapshotEvent['snapshot']>>();
    for (const [id, revision] of changed) {
      for (const subscriber of this.subscribers) {
        if (subscriber.stream === 'commands') continue;
        if (subscriber.ids && !subscriber.ids.has(id)) continue;
        const computed = subscriber.computed ?? [];
        const key = `${id}\u0000${computed.join(',')}`;
        if (!snapshots.has(key))
          snapshots.set(
            key,
            this.load(id, computed).catch(() => null),
          );
        const snapshot = await snapshots.get(key)!;
        subscriber.send({
          type: 'issue.changed',
          ...base(),
          id,
          revision,
          command: outcome.command,
          snapshot,
        });
      }
    }
  }

  /** Delivers queued events, then closes every socket. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue;
    for (const subscriber of this.subscribers) subscriber.close(1001, 'Server shutting down');
    this.subscribers.clear();
  }
}
