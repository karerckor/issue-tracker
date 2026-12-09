import type { JsonValue } from './types.js';

const plainKey = /^[A-Za-z_][A-Za-z0-9_.\-/$]*$/;
const reserved = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i;
// Characters YAML treats as line breaks or non-printable, which JSON leaves raw.
const unsafe = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

function quote(text: string): string {
  return JSON.stringify(text).replace(
    unsafe,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function key(name: string): string {
  return plainKey.test(name) && !reserved.test(name) ? name : quote(name);
}

function scalar(value: JsonValue): string | undefined {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'string') return quote(value);
  if (Array.isArray(value) && !value.length) return '[]';
  if (!Array.isArray(value) && !Object.keys(value).length) return '{}';
  return undefined;
}

function emit(value: JsonValue, indent: string, lines: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      const simple = scalar(item);
      if (simple !== undefined) lines.push(`${indent}- ${simple}`);
      else {
        // Nested collections start on the dash line to keep the output compact.
        const nested: string[] = [];
        emit(item, indent + '  ', nested);
        lines.push(`${indent}- ${nested[0]!.slice(indent.length + 2)}`, ...nested.slice(1));
      }
    }
    return;
  }
  for (const [name, item] of Object.entries(value as Record<string, JsonValue>)) {
    const simple = scalar(item);
    if (simple !== undefined) lines.push(`${indent}${key(name)}: ${simple}`);
    else {
      lines.push(`${indent}${key(name)}:`);
      emit(item, indent + '  ', lines);
    }
  }
}

/** Serializes a JSON value as block-style YAML 1.2. Strings are always double-quoted. */
export function toYaml(value: JsonValue): string {
  const simple = scalar(value);
  if (simple !== undefined) return simple + '\n';
  const lines: string[] = [];
  emit(value, '', lines);
  return lines.join('\n') + '\n';
}
