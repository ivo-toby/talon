import { describe, expect, it } from 'vitest';
import { checkSpec, splitSpec } from '../../../src/scripts/spec-file.js';

const EXAMPLE = [
  'Wat: meldt mails die actie van mij vragen (antwoorden, betalen, beslissen, bevestigen).',
  'Waar: Gmail en ivo@toby.nu (inbox). Melding in deze chat.',
  'Wanneer: elke ochtend om 8:00, en als ik erom vraag.',
  'Wat niet: geen spam, geen kpnmail, markeert niets als gelezen, beantwoordt niets.',
  'Stappen:',
  '1. Haal de mails van de laatste 24 uur op.',
  '2. Laat het beslismodel per mail oordelen: vraagt dit actie?',
  '3. Toon twijfelgevallen apart.',
  '4. Niets gevonden? Dan stuur ik niets.',
].join('\n');

const ENGLISH = [
  'What: mails that ask me for an action.',
  'Where: Gmail inbox.',
  'When: every morning at 8:00.',
  'Not: no spam, changes no mail.',
  'Steps:',
  '1. Read the last 24 hours.',
].join('\n');

describe('checkSpec', () => {
  it('accepts the example of the design', () => {
    expect(checkSpec(EXAMPLE).isOk()).toBe(true);
  });

  it('names the heading that is missing', () => {
    const without = EXAMPLE.split('\n')
      .filter((line) => !line.startsWith('Wat niet:'))
      .join('\n');
    expect(checkSpec(without)._unsafeUnwrapErr()).toBe('the heading Wat niet is missing');
  });

  it('does not count Wat niet as the heading Wat', () => {
    const onlyNot = EXAMPLE.split('\n')
      .filter((line) => !line.startsWith('Wat:'))
      .join('\n');
    expect(checkSpec(onlyNot)._unsafeUnwrapErr()).toBe('the heading Wat is missing');
  });

  it('accepts the English headings', () => {
    expect(checkSpec(ENGLISH).isOk()).toBe(true);
  });

  it('accepts headings in any case and with a leading hash', () => {
    const text = EXAMPLE.replace('Wat:', 'wat:')
      .replace('Stappen:', '## STAPPEN:')
      .replace('Wat niet:', 'WAT NIET:');
    expect(checkSpec(text).isOk()).toBe(true);
  });

  it('fails on text over 2,000 characters and accepts exactly 2,000', () => {
    const padded = (length: number): string =>
      EXAMPLE + '\n' + 'x'.repeat(length - EXAMPLE.length - 1);
    expect(checkSpec(padded(2000)).isOk()).toBe(true);
    expect(checkSpec(padded(2001)).isErr()).toBe(true);
  });

  it('fails on empty and whitespace-only text', () => {
    expect(checkSpec('').isErr()).toBe(true);
    expect(checkSpec('  \n\t \n').isErr()).toBe(true);
  });
});

describe('splitSpec', () => {
  it('puts the text after the colon on the heading line as the first line', () => {
    const parts = splitSpec(EXAMPLE);
    expect(parts.get('what')).toEqual([
      'meldt mails die actie van mij vragen (antwoorden, betalen, beslissen, bevestigen).',
    ]);
    expect(parts.get('not')).toEqual([
      'geen spam, geen kpnmail, markeert niets als gelezen, beantwoordt niets.',
    ]);
  });

  it('keeps the lines under a heading in order', () => {
    expect(splitSpec(EXAMPLE).get('steps')).toEqual([
      '1. Haal de mails van de laatste 24 uur op.',
      '2. Laat het beslismodel per mail oordelen: vraagt dit actie?',
      '3. Toon twijfelgevallen apart.',
      '4. Niets gevonden? Dan stuur ik niets.',
    ]);
  });

  it('drops the lines before the first heading', () => {
    const parts = splitSpec(`Intro that is not a heading.\n${EXAMPLE}`);
    expect(parts.get('what')?.join('\n')).not.toContain('Intro');
  });
});
