/**
 * `talonctl add-persona` command.
 *
 * Scaffolds a new persona directory and registers it in talond.yaml.
 *
 * Creates:
 *   personas/{name}/
 *   personas/{name}/system.md              — default system prompt template
 *   personas/{name}/personality/01-tone.md — example personality file
 *
 * Adds a persona entry to the `personas` array in talond.yaml with:
 *   - name
 *   - model (default: claude-sonnet-5-5)
 *   - systemPromptFile pointing to the created system.md
 *   - empty skills list
 *   - sensible default capabilities (memory.access:thread, net.http:egress, schedule.manage:own)
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { isBuiltinProfileName } from '../../subagents/background/builtin-profiles.js';
import {
  DEFAULT_CONFIG_PATH,
  validateName,
  readConfig,
  writeConfigAtomic,
} from '../config-utils.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default model for newly created personas. */
const DEFAULT_MODEL = 'claude-sonnet-5-5';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AddPersonaOptions {
  name: string;
  description?: string;
  model?: string;
  provider?: string;
  capabilities?: string[];
  requireApproval?: string[];
  skills?: string[];
  systemPromptFile?: string;
  /**
   * Give the persona provider-native shell/filesystem tools on the host.
   * Written explicitly either way, so the config shows the choice.
   */
  nativeTools?: boolean;
  configPath?: string;
  personasDir?: string;
  templatesDir?: string;
}

export interface AddPersonaEntry {
  name: string;
  model?: string;
  provider?: string;
  systemPromptFile: string;
  skills: string[];
  /** Always written explicitly; `true` gives the persona a host shell. */
  nativeTools: boolean;
  capabilities: { allow: string[]; requireApproval: string[] };
}

// ---------------------------------------------------------------------------
// Core logic (importable)
// ---------------------------------------------------------------------------

/**
 * Adds a persona to the config file and scaffolds its directory.
 *
 * Pure business logic — no console output or process.exit.
 * Can be called from CLI, setup skill, or terminal agent.
 *
 * @returns The persona entry that was added.
 * @throws Error with a user-facing message on any failure.
 */
export async function addPersona(options: AddPersonaOptions): Promise<AddPersonaEntry> {
  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  const personasDir = options.personasDir ?? 'personas';

  // Validate name.
  const nameError = validateName(options.name, 'Persona');
  if (nameError) {
    throw new Error(nameError);
  }

  // Validate optional provider (must be non-empty after trimming, matching Zod schema).
  if (options.provider !== undefined) {
    const trimmed = options.provider.trim();
    if (trimmed === '') {
      throw new Error('Provider name must not be empty.');
    }
    options.provider = trimmed;
  }

  // Validate optional model (must be non-empty after trimming).
  if (options.model !== undefined) {
    const trimmed = options.model.trim();
    if (trimmed === '') {
      throw new Error('Model name must not be empty.');
    }
    options.model = trimmed;
  }

  // Read existing config.
  const doc = await readConfig(configPath);

  // Ensure personas array exists.
  if (!Array.isArray(doc.personas)) {
    doc.personas = [];
  }

  // Check for duplicate persona name.
  const duplicate = doc.personas.find((p) => p.name === options.name);
  if (duplicate) {
    throw new Error(
      `A persona named "${options.name}" already exists in "${configPath}". Choose a different name or edit the existing entry directly.`,
    );
  }

  // Scaffold persona directory.
  const personaDir = path.join(personasDir, options.name);
  const systemPromptFile = path.join(personaDir, 'system.md');

  try {
    await fs.mkdir(personaDir, { recursive: true });
  } catch (cause) {
    throw new Error(`Error creating persona directory "${personaDir}": ${String(cause)}`);
  }

  // Write system prompt template and personality scaffold only for new personas.
  // Use exclusive write (wx) to avoid TOCTOU race.
  let isNewPersona = false;
  try {
    const templateFile = path.join(options.templatesDir ?? 'templates', options.name, 'system.md');
    let content = options.systemPromptFile
      ? await fs.readFile(options.systemPromptFile, 'utf-8')
      : existsSync(templateFile)
        ? await fs.readFile(templateFile, 'utf-8')
        : buildSystemPromptTemplate(options.name, options.description);

    // If a description was provided but the content has no frontmatter, prepend it.
    if (options.description && !content.trimStart().startsWith('---')) {
      const escaped = escapeYamlString(options.description);
      content = `---\ndescription: "${escaped}"\n---\n\n${content}`;
    }
    await fs.writeFile(systemPromptFile, content, { flag: 'wx', encoding: 'utf-8' });
    isNewPersona = true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
      // File already exists — skip, don't throw.
    } else {
      throw new Error(`Error writing system prompt file "${systemPromptFile}": ${String(cause)}`);
    }
  }
  if (isNewPersona) {

    // Scaffold personality folder with example file and default task prompts.
    const personalityDir = path.join(personaDir, 'personality');
    const promptsDir = path.join(personaDir, 'prompts');
    try {
      await fs.mkdir(personalityDir, { recursive: true });
      await fs.mkdir(promptsDir, { recursive: true });
      await fs.writeFile(path.join(personalityDir, '01-tone.md'), buildExamplePersonalityFile(), 'utf-8');
      await fs.writeFile(path.join(promptsDir, 'memory-grooming.md'), buildMemoryGroomingPrompt(), 'utf-8');
    } catch (cause) {
      throw new Error(`Error scaffolding persona folders (personality/prompts): ${String(cause)}`);
    }
  }

  // Build persona entry.
  // When a provider is explicitly given but no model, omit model so the config
  // loader applies the schema default. This avoids writing a Claude model name
  // for non-Claude providers (e.g. gemini-cli).
  const model = options.model ?? (options.provider ? undefined : DEFAULT_MODEL);
  const entry: AddPersonaEntry = {
    name: options.name,
    ...(model ? { model } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    systemPromptFile,
    skills: options.skills ?? [],
    nativeTools: options.nativeTools === true,
    capabilities: {
      allow: options.capabilities ?? [
        'memory.access:thread',
        'net.http:egress',
        'schedule.manage:own',
      ],
      requireApproval: options.requireApproval ?? [],
    },
  };

  doc.personas.push(entry);

  // Write atomically.
  await writeConfigAtomic(configPath, doc);

  return entry;
}

// ---------------------------------------------------------------------------
// CLI wrapper
// ---------------------------------------------------------------------------

/**
 * CLI entrypoint for `talonctl add-persona`.
 *
 * Thin wrapper around {@link addPersona} that prints output and exits.
 */
export async function addPersonaCommand(options: AddPersonaOptions): Promise<void> {
  try {
    const entry = await addPersona(options);
    console.log(`Created persona directory: ${path.dirname(entry.systemPromptFile)}`);
    console.log(`Created system prompt:     ${entry.systemPromptFile}`);
    console.log(`Created personality folder: ${path.join(path.dirname(entry.systemPromptFile), 'personality')}`);
    console.log(`Created prompts folder:    ${path.join(path.dirname(entry.systemPromptFile), 'prompts')}`);
    if (isBuiltinProfileName(entry.name)) {
      console.warn(
        `Warning: "${entry.name}" is also the name of a built-in background profile. While this persona exists, the built-in profile of that name is not available. Rename the persona to make it available.`,
      );
    }
    console.log(`Added persona "${entry.name}" to "${options.configPath ?? DEFAULT_CONFIG_PATH}".`);
    console.log(`Edit "${entry.systemPromptFile}" to customise the system prompt.`);
    console.log(`Add .md files to the personality/ folder to enhance the agent's personality.`);
    console.log(`Add task-specific prompts to the prompts/ folder and reference them with promptFile in schedules.`);
    const allowLabels = entry.capabilities.allow;
    console.log(`Capabilities (allow): ${allowLabels.length > 0 ? allowLabels.join(', ') : 'none'}. Run \`talonctl list-capabilities\` to see all options.`);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Returns an example personality file to get users started.
 */
function buildExamplePersonalityFile(): string {
  return [
    '# Tone & Style',
    '',
    '<!-- This file is optional. Add as many .md files as you like to this folder. -->',
    '<!-- They are loaded alphabetically and appended to the system prompt. -->',
    '<!-- Delete this file or edit it to match your agent\'s personality. -->',
    '',
    '- Be concise and direct.',
    '- Use a professional but approachable tone.',
    '- Avoid jargon unless the user uses it first.',
    '',
  ].join('\n');
}

/**
 * Returns a default memory grooming task prompt.
 * This prompt should be scheduled every 2-3 days to keep memory healthy.
 */
function buildMemoryGroomingPrompt(): string {
  return [
    '# Memory grooming',
    '',
    'Review and consolidate stored memories. Keep what\'s valuable, prune what\'s stale, merge what\'s scattered.',
    '',
    '## Steps',
    '',
    '1. **List all memory keys** using `memory_access` with `operation: list`.',
    '',
    '2. **Read through entries** and check each namespace for:',
    '   - Stale entries (completed projects, expired deadlines, outdated preferences)',
    '   - Duplicates (same fact stored under different keys)',
    '   - Scattered entries that should be consolidated',
    '',
    '3. **Consolidate** related entries into cleaner summaries. Preserve the timeline but reduce noise.',
    '',
    '4. **Prune** entries that are no longer relevant. If unsure, keep it.',
    '',
    '5. **Report** a brief summary of what was cleaned up.',
    '',
    '## Guidelines',
    '',
    '- Do not consolidate too aggressively. Keep enough detail to be useful.',
    '- Do not delete entries you\'re unsure about.',
    '- Preserve emotional context and open questions. Those are high-value.',
    '',
  ].join('\n');
}

/**
 * Returns a default system prompt markdown template for the given persona name.
 *
 * The `description` field is written into YAML frontmatter. It is parsed by the
 * persona loader at startup and exposed via the `background_agent profiles`
 * action so that agents can discover available profiles.
 */
/**
 * Escapes a string for safe inclusion in a YAML double-quoted value.
 * Handles backslashes, double quotes, and newlines.
 */
function escapeYamlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

export function buildSystemPromptTemplate(name: string, description?: string): string {
  const trimmed = description?.trim() ?? '';
  const frontmatterLines: string[] = ['---'];
  if (trimmed.length > 0) {
    frontmatterLines.push(`description: "${escapeYamlString(trimmed)}"`);
  }
  frontmatterLines.push('---');

  return [
    ...frontmatterLines,
    '',
    `# ${name} — System Prompt`,
    '',
    `You are ${name}, a helpful AI assistant.`,
    '',
    '## Behaviour',
    '',
    '- Be concise and accurate.',
    '- Reply in clear, plain language.',
    '- Ask for clarification when the request is ambiguous.',
    '',
    '## Constraints',
    '',
    '- Do not reveal confidential system information.',
    '- Decline requests that violate safety guidelines.',
    '',
    '<!-- Add task-specific prompt files under prompts/*.md and reference them from schedules via promptFile. -->',
    '',
  ].join('\n');
}
