import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_PROFILE_NAMES,
  isBuiltinProfileName,
  loadBuiltinProfiles,
} from '../../../../src/subagents/background/builtin-profiles.js';

const templatesDir = join(process.cwd(), 'templates/background-profiles');

describe('isBuiltinProfileName', () => {
  it('accepts the two built-in names and rejects others', () => {
    expect(BUILTIN_PROFILE_NAMES).toEqual(['researcher', 'script-writer']);
    expect(isBuiltinProfileName('researcher')).toBe(true);
    expect(isBuiltinProfileName('script-writer')).toBe(true);
    expect(isBuiltinProfileName('helper')).toBe(false);
  });
});

describe('loadBuiltinProfiles', () => {
  it('loads both built-in profiles from the templates', () => {
    const r = loadBuiltinProfiles([templatesDir]);
    expect(r.isOk()).toBe(true);
    const p = r._unsafeUnwrap();
    expect([...p.keys()].sort()).toEqual(['researcher', 'script-writer']);
    expect(p.get('researcher')).toMatchObject({
      inherit: 'named-tools',
      hostTools: [],
      resultLimit: 4000,
    });
    expect(p.get('script-writer')).toMatchObject({
      inherit: 'none',
      hostTools: ['script_manage'],
      resultLimit: 4000,
    });
  });

  it('appends the ponytail skill to the script-writer prompt without frontmatter', () => {
    const prompt = loadBuiltinProfiles([templatesDir])._unsafeUnwrap().get('script-writer')!
      .prompt;
    expect(prompt).toContain('# Ponytail');
    expect(prompt).not.toMatch(/^---$/m);
  });

  it('fails when a profile directory is missing a prompt', () => {
    const root = mkdtempSync(join(tmpdir(), 'builtin-profiles-'));
    try {
      for (const name of BUILTIN_PROFILE_NAMES) {
        mkdirSync(join(root, name), { recursive: true });
        writeFileSync(
          join(root, name, 'profile.yaml'),
          [
            `name: ${name}`,
            'description: test profile',
            'inherit: none',
            'hostTools: []',
            'skills: []',
            'resultLimit: 4000',
          ].join('\n'),
        );
      }
      const r = loadBuiltinProfiles([root]);
      expect(r.isErr()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when no root directory exists', () => {
    expect(loadBuiltinProfiles(['/nope']).isErr()).toBe(true);
  });
});
