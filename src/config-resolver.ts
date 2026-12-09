import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { fail } from './errors.js';

export const configResolverFile = fileURLToPath(import.meta.url);

const packageFile = new URL('../package.json', import.meta.url);
let ownExports: ReadonlyMap<string, string> | undefined;

export type ModuleCondition = 'import' | 'require';

function nodeConditions(): string[] {
  // Node consumes NODE_OPTIONS before command-line flags and accumulates conditions from both.
  const environment =
    (process.env.NODE_OPTIONS ?? '').match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const args = [
    ...environment.map((option) =>
      option.replace(/"((?:[^"\\]|\\.)*)"/g, (_, value: string) => value.replace(/\\(.)/g, '$1')),
    ),
    ...process.execArgv,
  ];
  const conditions = ['node'];
  if (!args.includes('--no-addons')) conditions.push('node-addons');
  if (process.features.require_module) conditions.push('module-sync');
  for (const [index, arg] of args.entries()) {
    const condition =
      arg === '--conditions' || arg === '-C'
        ? args[index + 1]
        : arg.startsWith('--conditions=')
          ? arg.slice('--conditions='.length)
          : undefined;
    if (condition) conditions.push(condition);
  }
  return conditions;
}

const activeConditions = nodeConditions();

function readOwnExports(): ReadonlyMap<string, string> {
  const targets = new Map<string, string>();
  const usingSource = extname(configResolverFile) === '.ts';
  try {
    const manifest: {
      name: string;
      exports: Record<string, string | { import?: string }>;
    } = JSON.parse(readFileSync(packageFile, 'utf8'));
    for (const [subpath, entry] of Object.entries(manifest.exports)) {
      const target = typeof entry === 'string' ? entry : entry.import;
      if (!target || subpath.includes('*')) continue;
      const specifier = subpath === '.' ? manifest.name : manifest.name + subpath.slice(1);
      const relative = usingSource ? target.replace(/^\.\/dist\/(.+)\.js$/, './src/$1.ts') : target;
      targets.set(specifier, fileURLToPath(new URL(relative, packageFile)));
    }
  } catch {
    fail('InvalidConfig', 'Could not resolve the issue tracker package exports', { path: '' });
  }
  return targets;
}

function ownExportResolution(
  specifier: string,
  importer: string,
  condition: ModuleCondition,
): { target: string; fallback: boolean } | undefined {
  const fallback = (ownExports ??= readOwnExports()).get(specifier);
  if (!fallback) return undefined;
  const resolver = createJiti(importer, { fsCache: false });
  const local = resolver.esmResolve(specifier, {
    conditions: [...activeConditions, condition],
    try: true,
  });
  return local ? { target: local, fallback: false } : { target: fallback, fallback: true };
}

export function sourceMentionsTracker(source: string): boolean {
  for (const specifier of (ownExports ??= readOwnExports()).keys()) {
    if (source.includes(specifier)) return true;
  }
  return false;
}

export function needsConfigFallback(
  specifier: unknown,
  importer: string,
  condition: ModuleCondition,
): boolean {
  return (
    typeof specifier === 'string' &&
    ownExportResolution(specifier, importer, condition)?.fallback === true
  );
}

export function resolveConfigModule<T>(
  specifier: T,
  importer: string,
  condition: ModuleCondition = 'import',
): T | string {
  if (typeof specifier !== 'string') return specifier;
  return ownExportResolution(specifier, importer, condition)?.target ?? specifier;
}
