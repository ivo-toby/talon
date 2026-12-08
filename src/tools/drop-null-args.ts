/**
 * Drops optional host-tool arguments whose value is null.
 *
 * Some providers (the openai-compatible path in particular) fill every
 * optional field of a tool call with null instead of leaving it out. A handler
 * that checks `args.x !== undefined` or `hasOwnProperty('x')` then treats the
 * field as given: `script_run` refused `input: null` for a script without an
 * input schema, and `schedule_manage` refused a script schedule because of
 * `prompt: null`.
 *
 * A top-level argument is dropped only when its value is null, the schema does
 * not list it as required, and its property schema declares a `type` that does
 * not include "null". A property without a declared type (any JSON value) keeps
 * an explicit null.
 */

interface ToolInputSchema {
  properties?: Record<string, unknown>;
  required?: readonly string[];
}

function allowsNull(propertySchema: unknown): boolean {
  if (typeof propertySchema !== 'object' || propertySchema === null) return true;
  const type = (propertySchema as { type?: unknown }).type;
  if (type === undefined) return true;
  if (type === 'null') return true;
  return Array.isArray(type) && type.includes('null');
}

export function dropNullOptionalArgs(
  schema: ToolInputSchema | undefined,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!args || !schema?.properties) return args;
  const required = new Set(schema.required ?? []);
  let result: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (value !== null || required.has(key)) continue;
    if (!Object.hasOwn(schema.properties, key) || allowsNull(schema.properties[key])) continue;
    result ??= { ...args };
    delete result[key];
  }
  return result ?? args;
}
