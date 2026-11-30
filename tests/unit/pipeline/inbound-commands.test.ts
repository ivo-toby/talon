import { describe, it, expect, vi } from 'vitest';
import { InboundCommandChain, parseStopCommand } from '../../../src/pipeline/inbound-commands.js';

describe('parseStopCommand', () => {
  it.each([
    ['/stop', 'stop'],
    ['/STOP', 'stop'],
    ['  /cancel  ', 'cancel'],
    ['/stop@my_bot', 'stop'],
    // Slack and Discord pass the bot mention through unchanged.
    ['<@U0123ABC> /stop', 'stop'],
    ['<@!123456789> /cancel', 'cancel'],
    ['@talon_bot /stop', 'stop'],
    ['<@U1>, /stop', 'stop'],
    ['<@U0123ABC|talon> /stop', 'stop'],
  ])('%j is %s', (input, expected) => {
    expect(parseStopCommand(input)).toBe(expected);
  });

  it.each(['stop', '/stop now', '/stopping', 'please /stop', '/stop@', '', '<@U1> please /stop', '<@U1>'])(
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
