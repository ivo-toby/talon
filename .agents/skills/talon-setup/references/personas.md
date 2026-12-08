# Persona configuration

Read this file for step 5 of the setup flow, or when the user adds a persona.

Ask: **"Let's create a persona. What should this agent be called?"**

1. Accept a name (suggest "assistant")
2. Run: `npx talonctl add-persona --name <name>`
3. Ask these questions one at a time:
   - **"What should {name} do?"** (purpose)
   - **"What tone?"** (professional/casual/technical/friendly)
   - **"Any specific constraints?"** (optional)
4. Generate a system prompt from the answers
5. Show it to the user for review
6. Write the approved prompt to `personas/{name}/system.md`, starting with YAML
   frontmatter containing a one-line `description:` (what tasks to delegate to
   this persona); other personas use it to choose `persona_send` targets
7. Ask which channels to bind:
   - Run: `npx talonctl list-channels` to show options
   - For each selected: `npx talonctl bind --persona <name> --channel <channel>`

Ask: **"Add another persona?"** Loop until done.

## Where prompt content belongs

Use this rule when you write a prompt for a persona. Apply it from top to
bottom and stop at the first row that fits.

| Content | Place |
|---|---|
| Identity, tone, user preferences, privacy and safety rules | `system.md` or a personality file |
| Knowledge or a procedure that only some tasks need | Skill of the same persona |
| Work that needs a different model, different capabilities or mounts, or that runs in parallel or in the background | Separate persona |
| One step with fixed input and fixed output | Sub-agent |

`system.md` and the personality files go into the prompt on each run. A skill
adds only its name and description until the agent loads it. A separate persona
costs a handoff, and it sees only the `message` of the `persona_send` call.

If the setup has two or more personas, tell the user about the
`/optimize-personas` skill. It audits a setup that has real usage and proposes
moves between personality files, skills, and personas. Do not run it during a
first setup.
