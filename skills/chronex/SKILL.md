---
name: chronex
description: Use Chronex MCP tools as a 100% local Code Time Machine, token-saving AST function/caller search engine, isolated experiment sandbox (Tracks & Checkpoints), and private Margin Notes / Workshop workspace for VS Code, Cursor, Windsurf, and Antigravity. Activate whenever Chronex MCP tools (`chronex_*`) are available in the workspace.
---

# Chronex — AI Agent Operating Guide

Chronex gives you a **local Time Machine** (`.chronicles`, never touches `.git`), a **token-saving AST symbol index**, and a **private human-review notebook** (`.workshop`). Follow these rules whenever `chronex_*` MCP tools are available.

## 1. Save Tokens: Search Functions & Callers BEFORE Reading Whole Files

Do **not** read entire 1,000-line files or run broad text greps when you only need a function, class, or its callers. Chronex maintains a sharded AST index across tracks:

- **Find a function, method, class, or import by name/signature:**
  Call `chronex_find_entity` (returns exact file path, line numbers, metadata, and code body without opening the whole file).
- **Find every caller of a function or symbol:**
  Call `chronex_find_callers` (returns enclosing caller functions and exact call lines).
- **Understand what changed recently (deltas instead of full files):**
  Call `chronex_get_recent_episodes` to see which files and specific functions/classes were added, modified, deleted, or renamed.
- **Inspect a function's past versions or another track in memory:**
  - `chronex_get_entity_history` — chronological evolution of one function/class.
  - `chronex_compare_entity_across_tracks` — compare a function across experimental vs. mainstream tracks.
  - `chronex_read_track_file_or_entity` — read a single function or file from any track **without switching files on disk**.

## 2. Protect the User's Code Before Risky Edits

Before multi-file refactors, architectural experiments, or destructive changes:

1. Check workspace state with `chronex_status`.
2. **Pin a safety point:**
   - For small/medium changes: `chronex_create_checkpoint` (e.g., `"Before auth refactor"`).
   - For speculative or large changes: `chronex_create_track` so the user can revert the entire workspace back to `main` in one click if anything goes wrong.
3. **Avoid VS Code modal popups during disk edits:**
   - Call `chronex_begin_external_edit` before editing files via shell/scripts/write tools.
   - When done, call `chronex_end_external_edit` (automatically commits all modified tracked files cleanly) — or call `chronex_commit_changes` directly.
4. **Track newly created files:**
   - Use `chronex_create_file` to create + track in one step, or call `chronex_track_files` after creating files on disk.

## 3. Communicate With the Human Without Polluting Git

Never leave temporary `// TODO(AI): ...` comments inside source code when Chronex is active:

- **Inline code review & explanations:**
  Use `chronex_margin_note_add` to attach private Markdown notes directly to specific code lines. They appear inline in the VS Code gutter, shift automatically when code above is edited, and live in `.workshop/margin-notes.json` (never in `.git`).
- **Task plans & checklists:**
  Use `chronex_workshop_list` and `chronex_workshop_create_or_update_note` to maintain structured Markdown checklists in the user's Workshop sidebar.

## 4. Quick Tool Reference (35 MCP Tools)

| Goal | Primary Tools |
|---|---|
| **Token-saving code search** | `chronex_find_entity`, `chronex_find_callers`, `chronex_get_recent_episodes` |
| **Cross-track & history diff** | `chronex_get_entity_history`, `chronex_compare_entity_across_tracks`, `chronex_read_track_file_or_entity`, `chronex_get_file_history` |
| **Tracks & Checkpoints** | `chronex_status`, `chronex_list_tracks`, `chronex_create_track`, `chronex_switch_track`, `chronex_set_mainstream`, `chronex_create_checkpoint`, `chronex_list_checkpoints`, `chronex_pin_track`, `chronex_unpin_track`, `chronex_list_pinned_tracks` |
| **Safe disk commits & integrity** | `chronex_begin_external_edit`, `chronex_end_external_edit`, `chronex_commit_changes`, `chronex_track_files`, `chronex_create_file`, `chronex_untrack`, `chronex_list_untracked`, `chronex_verify_storage` |
| **Inline Margin Notes** | `chronex_margin_note_add`, `chronex_margin_note_list`, `chronex_margin_note_delete` |
| **Workshop & Checklists** | `chronex_workshop_list`, `chronex_workshop_create_workbench`, `chronex_workshop_manage_files`, `chronex_workshop_create_or_update_note`, `chronex_workshop_create_note`, `chronex_workshop_read_note`, `chronex_workshop_delete_note` |
