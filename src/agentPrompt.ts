// src/agentPrompt.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';

/** Set per workspace once the prompt was copied or the user asked not to show the window again. */
const OFFER_DONE_KEY = 'chronex.agentPromptOfferDone';

/** Forward slashes work for Node on Windows and need no escaping in JSON or shells. Control characters are dropped. */
function toPromptPath(fsPath: string, platform: NodeJS.Platform): string {
    const clean = fsPath.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, '');
    return platform === 'win32' ? clean.replace(/\\/g, '/') : clean;
}

function shellQuote(text: string, platform: NodeJS.Platform): string {
    return platform === 'win32' ? `"${text}"` : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** " in Russian" for a localized editor. Empty for English or an unknown locale: the agent then picks the language itself. */
function replyLanguage(locale: string): string {
    if (!/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(locale) || /^(en|qps)\b/i.test(locale)) { return ''; }
    try {
        const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale);
        return name && name.toLowerCase() !== locale.toLowerCase() ? ` in ${name}` : '';
    } catch {
        return '';
    }
}

/** The prompt that lets any AI agent connect itself to the Chronex MCP server of one project. */
export function buildAgentPrompt(extensionPath: string, workspaceRoot: string, locale = 'en', platform: NodeJS.Platform = process.platform): string {
    const server = toPromptPath(path.join(extensionPath, 'out', 'mcp', 'server.js'), platform);
    const project = toPromptPath(workspaceRoot, platform);
    const config = JSON.stringify({ mcpServers: { chronex: { command: 'node', args: [server, '--workspace', project] } } }, null, 2);

    return `Connect yourself to the Chronex MCP server for THIS project and keep using it in every session.
Chronex is an IDE extension (VS Code, Cursor, Windsurf, Antigravity): a local time machine for files,
a code index and private notes.

Project: ${project}
Server:  ${server}

1. Check that the server file exists. If it does not, the extension was updated: look for
   fishan.chronex-<version>/out/mcp/server.js in the extensions folder of every installed editor
   (~/.vscode, ~/.cursor, ~/.windsurf, ~/.antigravity and so on) and take the newest version
   (0.1.10 is newer than 0.1.9). If there is none, stop and tell me.

2. Connect the server for this project only, not globally:
   - Claude Code: claude mcp add -s local chronex "--" node ${shellQuote(server, platform)} --workspace ${shellQuote(project, platform)}
     If the claude command is not available, use .mcp.json in the project root instead.
   - Antigravity: .agents/mcp_config.json in the project root.
   - Cursor: .cursor/mcp.json in the project root.
   - VS Code Copilot: .vscode/mcp.json in the project root, with the root key "servers" instead of "mcpServers".
   - Any other agent: your project-level MCP settings. Check the file and its root key in your own documentation.
   Configuration for the JSON files:
\`\`\`json
${config}
\`\`\`
   If chronex is already set up for this project, correct that entry instead of adding a second one.
   Keep all other servers and global settings as they are.
   If you created an MCP config file inside the project, it contains local paths: do not commit it.
   If the project is in a git repository, add the path of that one file, from the repository root, to the file
   that "git rev-parse --git-path info/exclude" prints, if it is not listed there yet. Without git skip this and do not create .git yourself.

3. So that you do not forget about Chronex, add the block below to the project instruction file
   you read in every session (CLAUDE.md for Claude Code, usually AGENTS.md or a rules folder for others).
   Leave the rest of the file unchanged. If the block is already there, update it.

\`\`\`markdown
## Chronex
- At the start of work call chronex_status and check that workspaceRoot is this project.
- Find functions, classes and callers with chronex_find_entity and chronex_find_callers instead of reading large files whole.
- See what changed recently with chronex_get_recent_episodes and chronex_get_entity_history.
- Before a risky edit of several files call chronex_create_checkpoint; for a large experiment use chronex_create_track.
- Leave explanations of code lines for the user with chronex_margin_note_add, not as temporary code comments.
- If the chronex_* tools are missing, tell the user. The usual cause is an extension update that changed the path
  to server.js: find the newest fishan.chronex-<version> folder and offer to correct the path.
\`\`\`

4. Call chronex_status and verify that workspaceRoot is ${project}
   (slash direction and letter case of a Windows path do not matter).
   - If you do not see the chronex_* tools yet, ask me to restart you or open a new chat, and check there.
   - If it is a parent folder of the project, tracking is not started here: ask me to press
     Start Chronicle Tracking in the Chronicle panel.
   - If it is another project, a different chronex entry is used, usually a global one. Do not work with it
     and do not change it: tell me where that entry is.
   - If it says "No .chronicles directory found", ask me to press Start Chronicle Tracking in the Chronicle panel.
     Do not create the .chronicles folder yourself.

Finish with a short summary${replyLanguage(locale)}: the Chronex version, the files you changed and what chronex_status returned.
`;
}

export async function copyAgentPrompt(context: vscode.ExtensionContext, clipboard: vscode.Clipboard = vscode.env.clipboard): Promise<void> {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
        vscode.window.showWarningMessage(vscode.l10n.t('Open a project folder first: the prompt is made for a specific project.'));
        return;
    }
    await clipboard.writeText(buildAgentPrompt(context.extensionPath, workspaceRoot, vscode.env.language));
    await context.workspaceState.update(OFFER_DONE_KEY, true);
    vscode.window.showInformationMessage(vscode.l10n.t('Prompt copied. Paste it into the chat of your AI agent opened in this project.'));
}

/**
 * Tells that tracking has started and offers to connect an AI agent. A window is shown when the user pressed Start,
 * until the prompt is copied or the window is turned off for the project; otherwise it is a notification.
 */
export async function offerAgentPrompt(context: vscode.ExtensionContext, startedByUser: boolean, clipboard?: vscode.Clipboard): Promise<void> {
    const copy = vscode.l10n.t('Copy Prompt for AI Agent');
    const started = vscode.l10n.t('Chronicle tracking started.');

    if (!startedByUser || context.workspaceState.get<boolean>(OFFER_DONE_KEY, false)) {
        if (await vscode.window.showInformationMessage(started, copy) === copy) {
            await copyAgentPrompt(context, clipboard);
        }
        return;
    }

    const dontShowAgain = vscode.l10n.t("Don't Show Again");
    const choice = await vscode.window.showInformationMessage(
        `${started} ${vscode.l10n.t('Connect your AI agent?')}`,
        {
            modal: true,
            detail: vscode.l10n.t('Copy the prompt and paste it into the chat of Claude Code, Antigravity, Cursor or another agent opened in this project. The agent will connect to Chronex itself and remember to use it.\n\nYou can copy the prompt later with the plug button in the Chronicle panel.')
        },
        copy,
        dontShowAgain
    );
    if (choice === copy) {
        await copyAgentPrompt(context, clipboard);
    } else if (choice === dontShowAgain) {
        await context.workspaceState.update(OFFER_DONE_KEY, true);
    }
}
