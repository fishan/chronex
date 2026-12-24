// src/providers/NotesFileSystemProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { resolveSafeSubpath } from '../utils';

export class NotesFileSystemProvider implements vscode.FileSystemProvider {
    
    private _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this._onDidChangeFile.event;
    private _notesEditorProvider?: any;

    constructor(private getWorkspaceRoot: () => string | null) {}

    public setNotesEditorProvider(provider: any): void {
        this._notesEditorProvider = provider;
    }

    private _getNoteFileUri(uri: vscode.Uri): vscode.Uri | null {
        const workspaceRoot = this.getWorkspaceRoot();
        if (!workspaceRoot) { return null; }
        const noteId = uri.authority;
        if (!noteId || /[\/\\]|\.\./.test(noteId)) { return null; }
        const notesDir = resolveSafeSubpath(workspaceRoot, '.workshop', 'notes');
        const noteFilePath = notesDir ? resolveSafeSubpath(notesDir, `${noteId}.md`) : null;
        if (!noteFilePath) { return null; }
        return vscode.Uri.file(noteFilePath);
    }
    
    watch(uri: vscode.Uri, options: { recursive: boolean; excludes: string[]; }): vscode.Disposable {
        return new vscode.Disposable(() => {});
    }
    
    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const fileUri = this._getNoteFileUri(uri);
        if (!fileUri) { throw vscode.FileSystemError.FileNotFound(uri); }
        return await vscode.workspace.fs.stat(fileUri);
    }

    async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        const fileUri = this._getNoteFileUri(uri);
        if (!fileUri) { throw vscode.FileSystemError.FileNotFound(uri); }
        return await vscode.workspace.fs.readFile(fileUri);
    }

    async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean; }): Promise<void> {
        const fileUri = this._getNoteFileUri(uri);
        if (!fileUri) { throw vscode.FileSystemError.Unavailable("Workspace not found"); }

        await vscode.workspace.fs.writeFile(fileUri, content);
    }

    readDirectory(uri: vscode.Uri): [string, vscode.FileType][] { return []; }
    createDirectory(uri: vscode.Uri): void { throw vscode.FileSystemError.NoPermissions("Not supported"); }
    rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean; }): void { throw vscode.FileSystemError.NoPermissions("Not supported"); }
    delete(uri: vscode.Uri, options: { recursive: boolean; }): void { throw vscode.FileSystemError.NoPermissions("Not supported"); }
}