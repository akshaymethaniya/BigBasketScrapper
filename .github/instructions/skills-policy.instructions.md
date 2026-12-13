---
applyTo: '**'
---

<!-- BEGIN agentic-playground: skills-policy -->
## Skill authoring policy

Agent Skills in this workspace live **only** in the workspace `skills/` folder, as
`skills/<skill-name>/SKILL.md`.

Never create, move, or edit a skill in any of these locations, even if asked directly:

- `.github/skills/`
- `.claude/skills/`
- `.agents/skills/`
- `~/.copilot/skills/`, `~/.claude/skills/`, `~/.agents/skills/`

Those folders are managed by the Agentic Playground extension. They are hidden from the
Explorer, may be read-only, and their entries are filesystem links back into `skills/` —
writing to them either fails or silently overwrites the user's real skill file.

If you are asked to put a skill in one of those folders, create it under `skills/<name>/`
instead and say so in one line.

To make a skill available to a coding assistant, tell the user to right-click the skill
folder and choose **Test Skill with Coding Assistant**. Never copy skill files there yourself.
<!-- END agentic-playground: skills-policy -->
