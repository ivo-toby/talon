import { describe, it, expect, vi } from 'vitest';
import { InboundCommandChain, parseStopCommand } from '../../../src/pipeline/inbound-commands.js';

describe('parseStopCommand', () => {
  it.each([
    ['/stop', 'stop'],
    ['/STOP', 'stop'],
    ['  /cancel  ', 'cancel'],
    ['/stop@my_bot', 'stop'],
  ])('%j is %s', (input, expected) => {
    expect(parseStopCommand(input)).toBe(expected);
  });

  it.each(['stop', '/stop now', '/stopping', 'please /stop', '/stop@', ''])(
    '%j is not a command',
    (input) => {
      expect(parseStopCommand(input)).toBeNull();
    },
  );
});

describe('InboundCommandChain', () => {
  it('stops at the first handler that handles the event', async () => {
    const first = { handle: vi.fn().mockResolvedValue('pass') };
    const second = { handle: vi.fn().mockResolvedValue('handled') };
    const third = { handle: vi.fn().mockResolvedValue('handled') };
    const chain = new InboundCommandChain([first, second, third]);
    const context = { event: {} as never, channelId: 'c', threadId: null };
    expect(await chain.handle(context)).toBe('handled');
    expect(third.handle).not.toHaveBeenCalled();
    expect(await new InboundCommandChain([first]).handle(context)).toBe('pass');
  });
});
