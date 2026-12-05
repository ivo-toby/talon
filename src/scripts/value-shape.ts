/**
 * The shape of a JSON value: its types and object keys, never its values.
 *
 * A dry run hides the results of read calls from the agent. When a script
 * misreads a tool result, the agent then cannot see why. The shape shows the
 * form of the result, for example `{result: string}` for an MCP tool that
 * returns structured content, without the data in it.
 */

const MAX_DEPTH = 3;
const MAX_KEYS = 20;
const MAX_KEY_CHARS = 40;
const MAX_SHAPE_CHARS = 500;

function shapeOf(value: unknown, depth: number): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array(0)';
    if (depth >= MAX_DEPTH) return `array(${value.length})`;
    return `array(${value.length}) of ${shapeOf(value[0], depth + 1)}`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    if (depth >= MAX_DEPTH) return 'object';
    const parts = keys.slice(0, MAX_KEYS).map((key) => {
      const label = key.length > MAX_KEY_CHARS ? `${key.slice(0, MAX_KEY_CHARS)}…` : key;
      return `${label}: ${shapeOf((value as Record<string, unknown>)[key], depth + 1)}`;
    });
    if (keys.length > MAX_KEYS) parts.push(`… ${keys.length - MAX_KEYS} more`);
    return `{${parts.join(', ')}}`;
  }
  return typeof value;
}

export function describeShape(value: unknown): string {
  const shape = shapeOf(value, 0);
  return shape.length <= MAX_SHAPE_CHARS ? shape : `${shape.slice(0, MAX_SHAPE_CHARS)}…`;
}
