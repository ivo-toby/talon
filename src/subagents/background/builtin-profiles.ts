import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { err, ok, type Result } from 'neverthrow';
import { z } from 'zod';

export const BUILTIN_PROFILE_NAMES = ['researcher', 'script-writer'] as const;
export type BuiltinProfileName = (typeof BUILTIN_PROFILE_NAMES)[number];

export interface BuiltinProfile {
  name: BuiltinProfileName;
  description: string;
  inherit: 'named-tools' | 'none';
  hostTools: string[];
  resultLimit: number;
  prompt: string;
}

const ProfileFileSchema = z.object({
  name: z.enum(BUILTIN_PROFILE_NAMES),
  description: z.string().min(1),
  inherit: z.enum(['named-tools', 'none']),
  hostTools: z.array(z.string().min(1)),
  skills: z.array(z.string().min(1)),
  resultLimit: z.number().int().positive(),
});

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

export function isBuiltinProfileName(name: string): name is BuiltinProfileName {
  return (BUILTIN_PROFILE_NAMES as readonly string[]).includes(name);
}

function readText(path: string): Result<string, Error> {
  try {
    return ok(readFileSync(path, 'utf-8'));
  } catch (cause) {
    return err(new Error(`Cannot read ${path}`, { cause }));
  }
}

function loadProfile(root: string, name: BuiltinProfileName): Result<BuiltinProfile, Error> {
  const dir = join(root, name);

  const rawYaml = readText(join(dir, 'profile.yaml'));
  if (rawYaml.isErr()) return err(rawYaml.error);

  let document: unknown;
  try {
    document = yaml.load(rawYaml.value);
  } catch (cause) {
    return err(new Error(`Invalid profile.yaml in ${dir}`, { cause }));
  }
  const parsed = ProfileFileSchema.safeParse(document);
  if (!parsed.success) {
    return err(new Error(`Invalid profile.yaml in ${dir}: ${parsed.error.message}`));
  }
  if (parsed.data.name !== name) {
    return err(new Error(`${dir}/profile.yaml names "${parsed.data.name}", expected "${name}"`));
  }

  const promptText = readText(join(dir, 'prompt.md'));
  if (promptText.isErr()) return err(promptText.error);

  const parts = [promptText.value.trim()];
  for (const skill of parsed.data.skills) {
    const skillText = readText(join(dir, 'skills', skill, 'SKILL.md'));
    if (skillText.isErr()) return err(skillText.error);
    parts.push(skillText.value.replace(FRONTMATTER, '').trim());
  }

  return ok({
    name,
    description: parsed.data.description,
    inherit: parsed.data.inherit,
    hostTools: parsed.data.hostTools,
    resultLimit: parsed.data.resultLimit,
    prompt: parts.join('\n\n'),
  });
}

/**
 * Loads the built-in background profiles. The first candidate directory that
 * exists is used, the same lookup order as the daemon's tool instructions.
 */
export function loadBuiltinProfiles(
  rootDirs: readonly string[],
): Result<ReadonlyMap<BuiltinProfileName, BuiltinProfile>, Error> {
  const root = rootDirs.find((dir) => existsSync(dir));
  if (root === undefined) {
    return err(
      new Error(`No built-in profile directory found; tried: ${rootDirs.join(', ') || '(none)'}`),
    );
  }

  const profiles = new Map<BuiltinProfileName, BuiltinProfile>();
  for (const name of BUILTIN_PROFILE_NAMES) {
    const profile = loadProfile(root, name);
    if (profile.isErr()) return err(profile.error);
    profiles.set(name, profile.value);
  }
  return ok(profiles);
}
