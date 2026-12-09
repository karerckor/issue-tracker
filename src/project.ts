import { loadConfig } from './config.js';
import { createTracker } from './core/engine.js';
import { describeConfig } from './discovery.js';
import { TrackerError } from './errors.js';
import { freeze } from './schema.js';
import type { CallContext, Tracker, TrackerConfig, TrackerDescription } from './types.js';

export interface ProjectOptions {
  cwd?: string;
  path?: string;
  actor?: string;
}
export interface ProjectSession {
  config: TrackerConfig;
  description: TrackerDescription;
  context: CallContext;
  getTracker(): Promise<Tracker>;
  close(): Promise<void>;
}

/** One configuration snapshot; introspection never opens the configured adapter. */
export async function openProject(options: ProjectOptions = {}): Promise<ProjectSession> {
  const config = await loadConfig({
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.path !== undefined ? { path: options.path } : {}),
  });
  const description = freeze(describeConfig(config));
  const context: CallContext = options.actor !== undefined ? { actor: options.actor } : {};
  let opening: Promise<Tracker> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  return {
    config,
    description,
    context,
    getTracker() {
      if (closed)
        return Promise.reject(new TrackerError('TrackerClosed', 'Project session is closed'));
      if (!opening) {
        const attempt = createTracker(config);
        opening = attempt;
        void attempt.catch(() => {
          if (opening === attempt) opening = undefined;
        });
      }
      return opening;
    },
    close() {
      if (!closing) {
        closed = true;
        const pending = opening;
        closing = (async () => {
          if (pending) {
            let tracker: Tracker;
            try {
              tracker = await pending;
            } catch {
              return;
            }
            await tracker.close();
          }
        })();
      }
      return closing;
    },
  };
}
