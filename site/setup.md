# Set up Chronex (Chron Explorer)

You are helping a user set up **Chronex** — a 100% local Code Time Machine, token-saving AST code search engine, and AI-agent safety net (34 MCP tools) for VS Code, Cursor, Windsurf, and Antigravity.

## 1. Install the Extension

Install `fishan.chronex` in the user's editor:

- **VS Code:** `code --install-extension fishan.chronex` (or https://marketplace.visualstudio.com/items?itemName=fishan.chronex)
- **Cursor / Windsurf / VSCodium (Open VSX):** https://open-vsx.org/extension/fishan/chronex

## 2. Configure the Built-in MCP Server (34 Tools)

Locate the installed Chronex extension folder (typically `~/.vscode/extensions/fishan.chronex-*` or `~/.cursor/extensions/fishan.chronex-*`) and find `out/mcp/server.js`.

Add the following entry to the user's MCP configuration (`mcp.json`, `.cursor/mcp.json`, Claude Code MCP config, or Antigravity MCP config):

```json
{
  "mcpServers": {
    "chronex": {
      "command": "node",
      "args": [
        "<path-to-fishan.chronex>/out/mcp/server.js",
        "--workspace",
        "${workspaceFolder}"
      ]
    }
  }
}
```

## 3. Install the Chronex Agent Skill

Install the official skill so AI agents automatically use token-saving function search (`chronex_find_entity`, `chronex_find_callers`), create safety checkpoints before refactors, and leave inline Margin Notes:

- Via Skills CLI: `npx skills add fishan/chronex`
- Or copy `https://raw.githubusercontent.com/fishan/chronex/main/skills/chronex/SKILL.md` into your agent's skills folder (`.claude/skills/chronex/SKILL.md`, `.agent/skills/chronex/SKILL.md`, or `.cursor/rules/`).

## 4. Optional (Ask User First!): Add an Always-On Rule to Prevent Models From Skipping Chronex

**Do NOT modify the user's instruction files without explicit permission.** First explain to the user:
> *AI models often fall back to reading whole files (`read_file` / `grep`) by habit unless a short always-on rule is placed in their permanent instruction file (`AGENTS.md`, `CLAUDE.md`, or `.cursor/rules/chronex.mdc`). Would you like me to add a 4-line Chronex rule there so your agents reliably use token-saving AST search and safety checkpoints in every future session?*

Only **after the user approves**, append this concise snippet to their chosen instruction file (`AGENTS.md`, `CLAUDE.md`, or `.cursor/rules/chronex.mdc` with `alwaysApply: true`):

```markdown
## Chronex Time Machine & Token-Saving Rules
- Before reading large files or grepping the workspace, prefer `chronex_find_entity`, `chronex_find_callers`, `chronex_get_recent_episodes`, and `chronex_get_entity_history` to save tokens and avoid context bloat.
- Before risky multi-file refactors, pin a `chronex_create_checkpoint` or branch an isolated `chronex_create_track`.
- For human review notes on code lines, use `chronex_margin_note_add` instead of temporary source-code comments.
```

## 5. Enable AI Mode in the Editor

1. Open the workspace in VS Code / Cursor and run **Chronex: Initialize** if not already initialized.
2. Click the **Robot icon (AI Mode)** in the Chronicle Explorer toolbar so external disk edits are automatically batched into `source: "ai"` commits without modal dialogs.
3. Verify MCP connectivity by calling `chronex_status` and `chronex_find_entity`.

## 6. Free Personal License (1-Click)

Personal, educational, and open-source use is free forever. Commercial and team licenses (100% offline Ed25519 keys, zero telemetry) are available at https://chronexplorer.dev/#pricing.
