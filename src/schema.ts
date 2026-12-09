import { Ajv, type ValidateFunction } from 'ajv';
import type { JsonValue, Schema } from './types.js';
import { fail } from './errors.js';
const validators = new Map<string, ValidateFunction>();
function compile(definition: Schema) {
  const key = canonical(definition);
  let validator = validators.get(key);
  if (!validator) {
    validator = new Ajv({
      strict: false,
      allErrors: true,
      validateFormats: false,
      ownProperties: true,
    }).compile(definition);
    validators.set(key, validator);
  }
  return validator;
}
export function schema<T = unknown>(definition: Schema<T>): Schema<T> {
  return definition;
}
export function assertJson(value: unknown): asserts value is JsonValue {
  const seen = new Set<object>();
  function visit(v: unknown, path: string): void {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number' && Number.isFinite(v)) return;
    if (
      typeof v !== 'object' ||
      v === null ||
      (!Array.isArray(v) &&
        Object.getPrototypeOf(v) !== Object.prototype &&
        Object.getPrototypeOf(v) !== null)
    )
      fail('ValidationError', 'Expected a JSON-compatible value', { path });
    if (seen.has(v)) fail('ValidationError', 'Cyclic JSON value', { path });
    seen.add(v);
    if (Object.getOwnPropertySymbols(v).length)
      fail('ValidationError', 'Symbol keys are not JSON', { path });
    if (Array.isArray(v)) {
      if (Object.keys(v).some((key) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= v.length))
        fail('ValidationError', 'Extra array properties are not JSON', { path });
      for (let i = 0; i < v.length; i++) visit(v[i], `${path}/${i}`);
    } else {
      for (const [k, child] of Object.entries(v)) visit(child, `${path}/${k}`);
    }
    seen.delete(v);
  }
  visit(value, '');
}
export function validate<T>(
  definition: Schema<T>,
  value: unknown,
  source = 'core',
): asserts value is T {
  assertJson(value);
  let validator;
  try {
    validator = compile(definition);
  } catch {
    fail('InvalidConfig', 'Invalid JSON Schema', { source });
  }
  if (!validator(value))
    fail('ValidationError', 'Value does not match schema', {
      source,
      errors: (validator.errors ?? []).map((e) => ({
        path: e.instancePath,
        keyword: e.keyword,
        message: e.message ?? 'Invalid value',
      })),
    });
}
export function checkSchema(definition: Schema, source: string): void {
  assertJson(definition);
  try {
    compile(definition);
  } catch {
    fail('InvalidConfig', 'Invalid JSON Schema', { source });
  }
}
export function clone<T>(value: T): T {
  return structuredClone(value);
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export function defaults(definition: Schema, value: unknown): any {
  if (value === undefined && Object.hasOwn(definition, 'default'))
    value = clone(definition.default);
  if (
    definition.type === 'object' &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const result = clone(value) as Record<string, unknown>;
    for (const [key, sub] of Object.entries(
      (definition.properties ?? {}) as Record<string, Schema>,
    )) {
      const current = Object.hasOwn(result, key) ? result[key] : undefined;
      const next = defaults(sub, current);
      if (next !== undefined)
        Object.defineProperty(result, key, {
          value: next,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    return result;
  }
  return value;
}
export function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
