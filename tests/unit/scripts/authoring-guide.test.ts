import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonaRepository } from '../../../src/core/database/repositories/persona-repository.js';
import { ScriptRepository } from '../../../src/core/database/repositories/script-repository.js';
import { createScriptStore } from '../../../src/scripts/index.js';
import { createTestDb, uuid } from '../core/database/repositories/helpers.js';

const SPEC = [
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

const read = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8');

function block(guide: string, info: string): string {
  const start = guide.indexOf('```' + info + '\n');
  expect(start).toBeGreaterThanOrEqual(0);
  const from = start + info.length + 4;
  return guide.slice(from, guide.indexOf('\n```', from) + 1);
}

describe('script authoring guide', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'script-guide-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is at most 8000 characters and its example saves', () => {
    const guide = read('templates/script-authoring.md');
    expect(guide.length).toBeLessThanOrEqual(8000);

    const db = createTestDb();
    const personaId = uuid();
    new PersonaRepository(db)
      .insert({
        id: personaId,
        name: `p-${personaId}`,
        model: 'm',
        system_prompt_file: null,
        skills: '[]',
        capabilities: '{}',
        mounts: '[]',
        max_concurrent: null,
      })
      ._unsafeUnwrap();
    const store = createScriptStore({ root, repo: new ScriptRepository(db) });
    const saved = store.save({
      personaId,
      threadId: 't1',
      files: [
        { path: 'script.ts', content: block(guide, 'ts script.ts') },
        { path: 'manifest.json', content: block(guide, 'json manifest.json') },
        { path: 'tests.json', content: block(guide, 'json tests.json') },
        { path: 'spec.md', content: SPEC },
      ],
    });
    expect(saved.isOk()).toBe(true);
  });

  it('keeps the tool instruction files at most 400 characters', () => {
    for (const name of ['script.manage.md', 'script.run.md']) {
      expect(read(`templates/tool-instructions/${name}`).length).toBeLessThanOrEqual(400);
    }
  });
});
