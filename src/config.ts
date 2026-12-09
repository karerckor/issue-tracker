import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import {
  configResolverFile,
  needsConfigFallback,
  resolveConfigModule,
  sourceMentionsTracker,
  type ModuleCondition,
} from './config-resolver.js';
import { fail } from './errors.js';
import { assertJson } from './schema.js';
import type { AnyPlugin, StoragePlugin, TrackerConfig } from './types.js';

export { defineConfig } from './plugin.js';

const configNames = ['issues.config.json', 'issues.config.js', 'issues.config.ts'];
interface ConfigLoader {
  import<T>(specifier: string): Promise<T>;
}
type ModuleExpression = { type: string; value?: string };
type ExpressionPath = { evaluate(): { confident: boolean; value: unknown } };
type ModuleSource = {
  node: { source?: ModuleExpression | null };
  get(field: 'source'): ExpressionPath;
};
type ModuleCall = {
  node: { callee: { type: string; name?: string }; arguments: ModuleExpression[] };
  scope: { getBinding(name: string): unknown };
  get(field: 'arguments'): ExpressionPath[];
};
type ModuleVisitors = {
  ImportDeclaration(path: ModuleSource): void;
  ExportNamedDeclaration(path: ModuleSource): void;
  ExportAllDeclaration(path: ModuleSource): void;
  ImportExpression(path: ModuleSource): void;
  CallExpression(path: ModuleCall): void;
};
type BabelProgram = {
  node: { sourceType: string };
  scope: { generateUidIdentifier(name: string): { type: 'Identifier'; name: string } };
  traverse(visitors: ModuleVisitors): void;
  unshiftContainer(name: 'body', declaration: object): void;
};
type Babel = { template: { statement: { ast(source: string): object } } };
type JavaScriptPreflight = { needsFallback: boolean };

const pendingJavaScript = new Map<string, Promise<unknown>>();

function invalid(message: string, path = ''): never {
  fail('InvalidConfig', message, { path });
}

function rewriteConfigImports(importer: string, preflight?: JavaScriptPreflight) {
  return ({ template }: Babel) => ({
    visitor: {
      Program: {
        // Inspect import expressions before Jiti's transform replaces them.
        enter(program: BabelProgram) {
          let helper: ReturnType<BabelProgram['scope']['generateUidIdentifier']> | undefined;
          const rewriteLiteral = (
            source?: ModuleExpression | null,
            condition: ModuleCondition = 'import',
          ) => {
            if (source?.type === 'StringLiteral' && source.value !== undefined) {
              if (preflight) {
                preflight.needsFallback ||= needsConfigFallback(source.value, importer, condition);
              } else {
                source.value = resolveConfigModule(source.value, importer, condition);
              }
            }
          };
          const rewriteDynamic = (
            source: ModuleExpression,
            condition: ModuleCondition,
            path?: ExpressionPath,
          ) => {
            if (source.type === 'StringLiteral') {
              rewriteLiteral(source, condition);
              return source;
            }
            if (preflight) {
              if (!preflight.needsFallback) {
                const evaluated = path?.evaluate();
                if (evaluated?.confident)
                  preflight.needsFallback = needsConfigFallback(
                    evaluated.value,
                    importer,
                    condition,
                  );
              }
              return source;
            }
            helper ??= program.scope.generateUidIdentifier('resolveTrackerModule');
            return {
              type: 'CallExpression',
              callee: { ...helper },
              arguments: [
                source,
                { type: 'StringLiteral', value: importer },
                { type: 'StringLiteral', value: condition },
              ],
            };
          };
          const rewriteSource = ({ node }: ModuleSource) => rewriteLiteral(node.source);
          program.traverse({
            ImportDeclaration: rewriteSource,
            ExportNamedDeclaration: rewriteSource,
            ExportAllDeclaration: rewriteSource,
            ImportExpression(path: ModuleSource) {
              if (path.node.source)
                path.node.source = rewriteDynamic(
                  path.node.source,
                  'import',
                  preflight && path.get('source'),
                );
            },
            CallExpression(path: ModuleCall) {
              const { node, scope } = path;
              const source = node.arguments[0];
              if (!source || source.type === 'SpreadElement') return;
              if (node.callee.type === 'Import')
                node.arguments[0] = rewriteDynamic(
                  source,
                  'import',
                  preflight && path.get('arguments')[0],
                );
              if (
                node.callee.type === 'Identifier' &&
                node.callee.name === 'require' &&
                !scope.getBinding('require')
              ) {
                node.arguments[0] = rewriteDynamic(
                  source,
                  'require',
                  preflight && path.get('arguments')[0],
                );
              }
            },
          });
          if (helper) {
            const path = JSON.stringify(configResolverFile);
            const declaration =
              program.node.sourceType === 'module'
                ? `import { resolveConfigModule as ${helper.name} } from ${path};`
                : `const ${helper.name} = module.require(${path}).resolveConfigModule;`;
            program.unshiftContainer('body', template.statement.ast(declaration));
          }
        },
      },
    },
  });
}

function createConfigLoader(file: string): ConfigLoader {
  const transformer = createJiti(file, { fsCache: false });
  const loader = createJiti(file, {
    // Resolution depends on the importer's current node_modules, including for cached sources.
    fsCache: false,
    transform(options) {
      const transformed = transformer.transform({
        ...options,
        babel: {
          ...options.babel,
          plugins: [
            ...(options.babel?.plugins ?? []),
            rewriteConfigImports(options.filename ?? file),
          ],
        },
      });
      // Jiti 2.7's instance transformer returns source text at runtime.
      return typeof transformed === 'string' ? { code: transformed } : transformed;
    },
  });
  return {
    async import<T>(specifier: string): Promise<T> {
      if (isAbsolute(specifier) || specifier.startsWith('./') || specifier.startsWith('../')) {
        const filename = fileURLToPath(loader.esmResolve(specifier));
        if (/\.[cm]?js$/.test(filename)) {
          if (loader.cache[filename]?.loaded) return loader.import(filename);
          const source = await readFile(filename, 'utf8');
          const preflight: JavaScriptPreflight = { needsFallback: false };
          if (sourceMentionsTracker(source)) {
            transformer.transform({
              source,
              filename,
              async: true,
              babel: { plugins: [rewriteConfigImports(filename, preflight)] },
            });
          }
          if (!preflight.needsFallback || loader.cache[filename]?.loaded)
            return loader.import(filename);

          const pending = pendingJavaScript.get(filename);
          if (pending) return (await pending) as T;
          const evaluation = Promise.resolve().then(() =>
            loader.evalModule(source, { filename, async: true, forceTranspile: true }),
          );
          pendingJavaScript.set(filename, evaluation);
          try {
            return (await evaluation) as T;
          } finally {
            pendingJavaScript.delete(filename);
          }
        }
      }
      return loader.import(resolveConfigModule(specifier, file));
    },
  };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    invalid('Could not inspect a config file');
  }
}

async function findConfig(cwd: string, path?: string): Promise<string> {
  if (path !== undefined) {
    const file = resolve(cwd, path);
    if (await isFile(file)) return file;
    fail('ConfigNotFound', 'The specified config file was not found');
  }

  let directory = cwd;
  while (true) {
    const files = [];
    for (const name of configNames) {
      const file = join(directory, name);
      if (await isFile(file)) files.push(file);
    }
    if (files.length > 1) invalid('Multiple config files found in the nearest config directory');
    if (files[0] !== undefined) return files[0];

    const parent = dirname(directory);
    if (parent === directory) fail('ConfigNotFound', 'No issue tracker config file was found');
    directory = parent;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readConfig(file: string, jiti: ConfigLoader, json: boolean) {
  try {
    const value: unknown = json
      ? JSON.parse(await readFile(file, 'utf8'))
      : (await jiti.import<{ default?: unknown }>(file)).default;
    if (isRecord(value)) {
      const { storage, plugins, workflow, clock, generateId } = value;
      return { storage, plugins, workflow, clock, generateId };
    }
  } catch {
    invalid('Could not load the config file');
  }
  invalid('Expected a config object');
}

async function resolveDescriptor(
  value: unknown,
  jiti: ConfigLoader,
  path: string,
): Promise<unknown> {
  if (!isRecord(value)) invalid('Expected a module descriptor', path);
  const { use, options = {} } = value;
  if (
    typeof use !== 'string' ||
    use.trim().length === 0 ||
    (!isAbsolute(use) && URL.canParse(use))
  ) {
    invalid('Expected an installed module specifier or local path', `${path}/use`);
  }
  if (!isRecord(options)) invalid('Expected a JSON options object', `${path}/options`);
  try {
    assertJson(options);
  } catch {
    invalid('Expected a JSON options object', `${path}/options`);
  }

  let factory: unknown;
  try {
    factory = (await jiti.import<{ default?: unknown }>(use)).default;
  } catch {
    invalid('Could not load the descriptor module', path);
  }
  if (typeof factory !== 'function') invalid('Expected a default factory export', path);

  try {
    return await factory(options);
  } catch {
    invalid('The descriptor factory failed', path);
  }
}

function isStoragePlugin(value: unknown): value is StoragePlugin {
  return isRecord(value) && typeof value.id === 'string' && typeof value.open === 'function';
}

function isPlugin(value: unknown): value is AnyPlugin {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.version === 'string' &&
    typeof value.dataVersion === 'number' &&
    Number.isSafeInteger(value.dataVersion)
  );
}

async function loadDefinition<T>(
  value: unknown,
  jiti: ConfigLoader,
  json: boolean,
  path: string,
  matches: (definition: unknown) => definition is T,
): Promise<T> {
  const definition = json ? await resolveDescriptor(value, jiti, path) : value;
  try {
    if (matches(definition)) return definition;
  } catch {
    invalid('Could not read the definition', path);
  }
  invalid('Invalid definition', path);
}

export async function loadConfig({
  path,
  cwd = process.cwd(),
}: { path?: string; cwd?: string } = {}): Promise<TrackerConfig> {
  const directory = resolve(cwd);
  const info = await stat(directory).catch(() => undefined);
  if (!info?.isDirectory()) invalid('Working directory must be an existing directory', '/cwd');

  const file = await findConfig(directory, path);
  const extension = extname(file);
  const json = extension === '.json';
  if (!json && extension !== '.js' && extension !== '.ts')
    invalid('Expected a JSON, JavaScript or TypeScript config file');

  const jiti = createConfigLoader(file);
  const { storage, plugins, workflow, clock, generateId } = await readConfig(file, jiti, json);
  if (plugins !== undefined && !Array.isArray(plugins))
    invalid('Expected an array of plugins', '/plugins');
  if (workflow !== undefined && !isRecord(workflow))
    invalid('Expected a workflow object', '/workflow');
  if (clock !== undefined && typeof clock !== 'function')
    invalid('Expected a clock function', '/clock');
  if (generateId !== undefined && typeof generateId !== 'function')
    invalid('Expected an ID generator function', '/generateId');

  const config: TrackerConfig = {
    storage: await loadDefinition(storage, jiti, json, '/storage', isStoragePlugin),
    baseDirectory: dirname(file),
  };
  if (plugins !== undefined) {
    const definitions: AnyPlugin[] = [];
    for (const [index, plugin] of plugins.entries()) {
      definitions.push(await loadDefinition(plugin, jiti, json, `/plugins/${index}`, isPlugin));
    }
    config.plugins = definitions;
  }
  if (workflow !== undefined) config.workflow = workflow as unknown as TrackerConfig['workflow'];
  if (clock !== undefined) config.clock = clock as TrackerConfig['clock'];
  if (generateId !== undefined) config.generateId = generateId as TrackerConfig['generateId'];
  return config;
}
