import type {
  CommandDefinition,
  CommandMode,
  ComputedDefinition,
  AnyCommand,
  PluginDefinition,
  TrackerConfig,
  AnyPlugin,
} from './types.js';
export { schema } from './schema.js';
export { TrackerError } from './errors.js';
export type * from './types.js';
export function defineCommand<I, O, const M extends CommandMode>(
  definition: CommandDefinition<I, O, M>,
): CommandDefinition<I, O, M> {
  return definition;
}
export function defineComputed<T>(definition: ComputedDefinition<T>): ComputedDefinition<T> {
  return definition;
}
export function definePlugin<
  const ID extends string,
  const C extends Record<string, AnyCommand> = {},
  const V extends Record<string, ComputedDefinition<any>> = {},
  F = Record<string, never>,
>(definition: PluginDefinition<ID, C, V, F>): PluginDefinition<ID, C, V, F> {
  return definition;
}
export function defineConfig<const P extends readonly AnyPlugin[] = readonly []>(
  config: TrackerConfig<P>,
): TrackerConfig<P> {
  return config;
}
