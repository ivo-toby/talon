import { describe, expect, it } from 'vitest';
import {
  formatPinnedBlock,
  inputNames,
  searchSummaries,
  type ScriptSummary,
} from '../../../src/scripts/catalog.js';

const agenda: ScriptSummary = {
  name: 'agenda-vandaag',
  description:
    'Haalt de Google-agenda-afspraken van een dag op. Gebruik bij vragen over de agenda.',
  inputs: ['date', 'send'],
  pinned: true,
};
const mail: ScriptSummary = {
  name: 'mail-intake',
  description: 'Sorts new mail and reports the important ones.',
  pinned: false,
};

describe('searchSummaries', () => {
  it('ranks by the number of matching query words, as word prefixes', () => {
    expect(searchSummaries([mail, agenda], 'agenda morgen').map((s) => s.name)).toEqual([
      'agenda-vandaag',
    ]);
    expect(searchSummaries([mail, agenda], 'MAIL important').map((s) => s.name)).toEqual([
      'mail-intake',
    ]);
    expect(searchSummaries([mail, agenda], 'afspr')[0]!.name).toBe('agenda-vandaag');
  });

  it('returns every script by name for an empty query', () => {
    expect(searchSummaries([mail, agenda], undefined).map((s) => s.name)).toEqual([
      'agenda-vandaag',
      'mail-intake',
    ]);
    expect(searchSummaries([mail, agenda], '  ').length).toBe(2);
  });
});

describe('formatPinnedBlock', () => {
  it('lists only pinned scripts, with their input', () => {
    const block = formatPinnedBlock([mail, agenda]);
    expect(block).toContain('`agenda-vandaag` (input: date, send)');
    expect(block).not.toContain('mail-intake');
    expect(block).toContain('call `script_run`');
  });

  it('is empty without pinned scripts and cuts long descriptions to one line', () => {
    expect(formatPinnedBlock([mail])).toBe('');
    const long = { ...agenda, description: `line one\nline two ${'x'.repeat(300)}` };
    const line = formatPinnedBlock([long]).split('\n').at(-1)!;
    expect(line.endsWith('…')).toBe(true);
    expect(line).not.toContain('\nline');
  });

  it('shows at most ten pinned scripts', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...agenda,
      name: `s-${String(i).padStart(2, '0')}`,
    }));
    const block = formatPinnedBlock(many);
    expect(block.split('\n').filter((l) => l.startsWith('- ')).length).toBe(10);
  });
});

describe('inputNames', () => {
  it('reads the property names of an input schema', () => {
    expect(inputNames(undefined)).toBeUndefined();
    expect(inputNames({ type: 'object' })).toEqual([]);
    expect(inputNames({ type: 'object', properties: { date: {} } })).toEqual(['date']);
  });
});
