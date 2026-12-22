/**
 * Undoes one part of Mastra's OpenAI schema rewrite.
 *
 * Mastra sets `additionalProperties: false` on every object schema it sends to
 * a provider with "openai" in its id. For a free-form object parameter (no
 * declared properties, such as `subagent_invoke.input`) that permits only
 * `{}`, so a model that follows the schema cannot pass any value. The MCP
 * server still validates the real input.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isClosedEmptyObject(schema: Record<string, unknown>): boolean {
  return (
    schema.type === 'object' &&
    schema.additionalProperties === false &&
    (!isRecord(schema.properties) || Object.keys(schema.properties).length === 0)
  );
}

function reopen(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(reopen);
  if (!isRecord(node)) return node;
  const children = reopenChildren(node);
  return isClosedEmptyObject(node) ? { ...children, additionalProperties: true } : children;
}

function reopenChildren(node: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, reopen(value)]));
}

/** The root stays as it is: a tool without parameters takes no arguments. */
export function reopenFreeformObjects(tools: readonly unknown[]): unknown[] {
  return tools.map((tool) => {
    if (!isRecord(tool) || !isRecord(tool.function) || !isRecord(tool.function.parameters)) {
      return tool;
    }
    return {
      ...tool,
      function: { ...tool.function, parameters: reopenChildren(tool.function.parameters) },
    };
  });
}
