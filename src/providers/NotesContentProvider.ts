// src/providers/NotesContentProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { resolveSafeSubpath } from '../utils';

export class NotesContentProvider implements vscode.TextDocumentContentProvider {
    
    private _onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this._onDidChangeEmitter.event;

    constructor(private getWorkspaceRoot: () => string | null) {}

    async provideTextDocumentContent(uri: vscode.Uri, token: vscode.CancellationToken): Promise<string> {
        // console.log('--- NotesContentProvider: provideTextDocumentContent CALLED ---');
        // console.log('1. Received URI:', uri.toString());
        // console.log('   - Scheme:', uri.scheme);
        // console.log('   - Authority (ID):', uri.authority);
        // console.log('   - Path (Label):', uri.path);

        const workspaceRoot = this.getWorkspaceRoot();
        if (!workspaceRoot) {
            console.error('2. ERROR: Workspace root is null or undefined.');
            return "// Workspace not found";
        }
        // console.log('2. Workspace root found:', workspaceRoot);

        const noteId = uri.authority;
        if (!noteId || /[\/\\]|\.\./.test(noteId)) {
            console.error('3. ERROR: Invalid noteId in uri.authority:', noteId);
            return `// Invalid note URI: ${uri.toString()}.`;
        }
        
        const notesDir = resolveSafeSubpath(workspaceRoot, '.workshop', 'notes');
        const noteFilePath = notesDir ? resolveSafeSubpath(notesDir, `${noteId}.md`) : null;
        if (!noteFilePath) {
            console.error('4. ERROR: Note path escapes .workshop/notes:', noteId);
            return `// Error: Refused to read note outside .workshop/notes.`;
        }

        try {
            const contentBytes = await vscode.workspace.fs.readFile(vscode.Uri.file(noteFilePath));
            const content = Buffer.from(contentBytes).toString('utf-8');
            // console.log('5. SUCCESS: File read successfully.');
            return content;
        } catch (error) {
            console.error('5. ERROR: Failed to read file at path:', noteFilePath);
            console.error('   - Underlying error:', error);
            return `// Error: Could not read note file.\n// Path: ${noteFilePath}\n// ${error}`;
        }
    }

    public notifyFileChanged(uri: vscode.Uri) {
        this._onDidChangeEmitter.fire(uri);
    }
}