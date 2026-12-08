import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PersonaRepository } from '../../../src/core/database/repositories/persona-repository.js';
import { ScriptRepository } from '../../../src/core/database/repositories/script-repository.js';
import { createScriptStore } from '../../../src/scripts/index.js';
import { checkSpec } from '../../../src/scripts/spec-file.js';
import { createTestDb, uuid } from '../core/database/repositories/helpers.js';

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
    const spec = block(guide, 'md spec.md');
    expect(checkSpec(spec).isOk()).toBe(true);
    const saved = store.save({
      personaId,
      threadId: 't1',
      files: [
        { path: 'script.ts', content: block(guide, 'ts script.ts') },
        { path: 'manifest.json', content: block(guide, 'json manifest.json') },
        { path: 'tests.json', content: block(guide, 'json tests.json') },
        { path: 'spec.md', content: spec },
      ],
    });
    expect(saved.isOk()).toBe(true);
  });

  it('teaches the specification first: the file, the headings and the approval sentence', () => {
    const guide = read('templates/script-authoring.md');
    expect(guide).toContain('## Specification first');
    expect(guide.indexOf('## Specification first')).toBeLessThan(guide.indexOf('## Procedure'));
    expect(guide).toContain('`spec.md`: required');
    expect(guide).toContain('Use 4 to 20 text files');
    const spec = block(guide, 'md spec.md').split('\n');
    for (const heading of ['What', 'Where', 'When', 'Not', 'Steps']) {
      expect(spec.some((line) => line.startsWith(`${heading}:`))).toBe(true);
    }
    expect(guide).toContain('Do not write code before the user says yes to the specification.');
  });

  it('tells the agent to research tools and hand the build to the script-writer', () => {
    const guide = read('templates/script-authoring.md');
    expect(guide).toContain('researcher');
    expect(guide).toContain('script-writer');
    expect(guide).toContain('If a built-in spawn returns an error, do that step yourself.');
    expect(guide.length).toBeLessThanOrEqual(8000);
  });

  it('keeps the tool instruction files at most 400 characters', () => {
    for (const name of ['script.manage.md', 'script.run.md']) {
      expect(read(`templates/tool-instructions/${name}`).length).toBeLessThanOrEqual(400);
    }
  });

  it('tells the agent about the specification in the script.manage instruction', () => {
    expect(read('templates/tool-instructions/script.manage.md')).toContain('specification');
  });

  // The instruction is always in the prompt, the guide only after `guide`. A
  // rotated context loses the guide, so the headings must be in both.
  it('names the five spec headings in English and Dutch in the script.manage instruction', () => {
    const text = read('templates/tool-instructions/script.manage.md');
    for (const heading of ['What', 'Where', 'When', 'Not', 'Steps', 'Wat', 'Waar', 'Wanneer', 'Wat niet', 'Stappen']) {
      expect(text).toContain(heading);
    }
  });

  it('teaches one tools call for several schemas, checked fields and an unchanged spec', () => {
    const guide = read('templates/script-authoring.md');
    expect(guide).toContain('Add `query` to filter on words.');
    expect(guide).toContain('Add `names` (up to 10) for their input schemas in one call.');
    expect(guide).toContain("Promise no field you did not see in a tool's schema or output.");
    expect(guide).toContain('`spec.md` is what the user said yes to. Show any change first.');
  });
});
