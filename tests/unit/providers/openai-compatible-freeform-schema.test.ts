import { describe, expect, it } from 'vitest';
import { reopenFreeformObjects } from '../../../src/providers/openai-compatible/agent-cli/freeform-schema.js';

const closedEmpty = { type: 'object', required: [], additionalProperties: false };
const open = { type: 'object', required: [], additionalProperties: true };

function chatTool(parameters: unknown): unknown {
  return { type: 'function', function: { name: 't', parameters } };
}

function root(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', properties, additionalProperties: false };
}

describe('reopenFreeformObjects', () => {
  it('reopens empty objects in properties, unions and array items', () => {
    const tools = [
      chatTool(
        root({
          direct: { ...closedEmpty, properties: {} },
          nullable: { anyOf: [closedEmpty, { type: 'null' }] },
          list: { type: 'array', items: closedEmpty },
        }),
      ),
    ];

    expect(reopenFreeformObjects(tools)).toEqual([
      chatTool(
        root({
          direct: { ...open, properties: {} },
          nullable: { anyOf: [open, { type: 'null' }] },
          list: { type: 'array', items: open },
        }),
      ),
    ]);
  });

  it('keeps objects with declared properties and tools without parameters closed', () => {
    const tools = [
      chatTool(root({ nested: root({ id: { type: 'string' } }) })),
      chatTool(root({})),
      chatTool(undefined),
    ];

    expect(reopenFreeformObjects(tools)).toEqual(tools);
  });

  it('does not change the tools it receives', () => {
    const tools = [chatTool(root({ input: closedEmpty }))];
    const before = structuredClone(tools);

    reopenFreeformObjects(tools);

    expect(tools).toEqual(before);
  });
});
