// src/services/MarginNotesService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { normalizePath, resolveSafeWorkspacePath, writeFileAtomic, withChroniclesLock } from '../utils';

export interface StoredMarginNote {
    id: string;
    filePath: string; // workspace-relative POSIX path
    line: number;     // 0-based line index
    anchorText: string;
    body: string;
    createdAt: number;
    updatedAt: number;
}

interface MarginNotesStore {
    version: 1;
    notes: StoredMarginNote[];
}

class MarginComment implements vscode.Comment {
    public mode: vscode.CommentMode = vscode.CommentMode.Preview;
    public author: vscode.CommentAuthorInformation;
    public label?: string;
    public contextValue = 'chronexMarginNote';
    public savedBody: string;

    constructor(
        public readonly noteId: string,
        public body: string | vscode.MarkdownString,
        public readonly createdAt: number,
        public updatedAt: number
    ) {
        this.savedBody = typeof body === 'string' ? body : body.value;
        this.author = {
            name: vscode.l10n.t('Margin Note')
        };
        this.label = new Date(updatedAt).toLocaleString();
    }
}

export class MarginNotesService implements vscode.Disposable {
    private readonly controller: vscode.CommentController;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly threadsByNoteId = new Map<string, vscode.CommentThread>();
    private readonly storePath: string;
    private notes: StoredMarginNote[] = [];
    private saveTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly workspaceRoot: string
    ) {
        this.storePath = path.join(workspaceRoot, '.workshop', 'margin-notes.json');

        this.controller = vscode.comments.createCommentController(
            'chronex-margin-notes',
            vscode.l10n.t('Chronex Margin Notes')
        );
        this.controller.options = {
            placeHolder: vscode.l10n.t('Write a private margin note (stored in .workshop, never in Git)...'),
            prompt: vscode.l10n.t('Add Margin Note')
        };

        // Allow adding a margin note on any line of any workspace file
        this.controller.commentingRangeProvider = {
            provideCommentingRanges: (document: vscode.TextDocument) => {
                if (document.uri.scheme !== 'file') { return []; }
                if (!this.isInsideWorkspace(document.uri.fsPath)) { return []; }
                const lineCount = Math.max(1, document.lineCount);
                return [new vscode.Range(0, 0, lineCount - 1, 0)];
            }
        };

        this.disposables.push(this.controller);
        this.loadFromDisk();

        // Hydrate threads for already open documents
        for (const doc of vscode.workspace.textDocuments) {
            this.syncThreadsForDocument(doc);
        }

        // Hydrate threads when a document is opened
        this.disposables.push(
            vscode.workspace.onDidOpenTextDocument(doc => {
                this.syncThreadsForDocument(doc);
            })
        );

        // Keep line anchors accurate as the user edits the file (no drift!)
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument(event => {
                this.handleDocumentChange(event);
            })
        );

        // Re-anchor when a file is renamed inside the workspace
        this.disposables.push(
            vscode.workspace.onDidRenameFiles(event => {
                let changed = false;
                for (const file of event.files) {
                    const oldRel = this.toRelativePath(file.oldUri.fsPath);
                    const newRel = this.toRelativePath(file.newUri.fsPath);
                    if (!oldRel || !newRel) { continue; }
                    for (const note of this.notes) {
                        if (note.filePath === oldRel) {
                            note.filePath = newRel;
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    this.saveToDiskNow();
                }
            })
        );
    }

    public registerCommands(): vscode.Disposable[] {
        return [
            vscode.commands.registerCommand('chronex.marginNotes.create', (reply: vscode.CommentReply) => {
                this.createFromReply(reply);
            }),
            vscode.commands.registerCommand('chronex.marginNotes.deleteNote', (comment: MarginComment) => {
                this.deleteNoteById(comment.noteId);
            }),
            vscode.commands.registerCommand('chronex.marginNotes.editNote', (comment: MarginComment) => {
                const thread = this.threadsByNoteId.get(comment.noteId);
                if (!thread) { return; }
                comment.mode = vscode.CommentMode.Editing;
                thread.comments = [...thread.comments];
            }),
            vscode.commands.registerCommand('chronex.marginNotes.cancelEdit', (comment: MarginComment) => {
                const thread = this.threadsByNoteId.get(comment.noteId);
                if (!thread) { return; }
                comment.body = new vscode.MarkdownString(comment.savedBody);
                comment.mode = vscode.CommentMode.Preview;
                thread.comments = [...thread.comments];
            }),
            vscode.commands.registerCommand('chronex.marginNotes.saveEdit', (comment: MarginComment) => {
                this.saveEditedComment(comment);
            }),
            vscode.commands.registerCommand('chronex.marginNotes.addAtCursor', async (uri?: vscode.Uri) => {
                await this.addNoteInteractive(uri);
            }),
            vscode.commands.registerCommand('chronex.marginNotes.listAll', async () => {
                await this.showAllNotesQuickPick();
            })
        ];
    }

    public createFromReply(reply: vscode.CommentReply): void {
        const thread = reply.thread;
        const text = (reply.text || '').trim();
        if (!text) {
            thread.dispose();
            return;
        }

        const relPath = this.toRelativePath(thread.uri.fsPath);
        if (!relPath) {
            thread.dispose();
            return;
        }

        const line = thread.range ? thread.range.start.line : 0;
        const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === thread.uri.toString());
        const anchorText = doc && line < doc.lineCount ? doc.lineAt(line).text.trim() : '';

        // If this thread already belongs to an existing note, append to its body
        const existingEntry = Array.from(this.threadsByNoteId.entries()).find(([, t]) => t === thread);
        if (existingEntry) {
            const [noteId] = existingEntry;
            const stored = this.notes.find(n => n.id === noteId);
            if (stored) {
                stored.body = `${stored.body}\n\n${text}`;
                stored.updatedAt = Date.now();
                const updatedComment = new MarginComment(stored.id, new vscode.MarkdownString(stored.body), stored.createdAt, stored.updatedAt);
                thread.comments = [updatedComment];
                this.saveToDiskNow();
                return;
            }
        }

        const now = Date.now();
        const note: StoredMarginNote = {
            id: `mn-${now}-${Math.random().toString(36).slice(2, 7)}`,
            filePath: relPath,
            line,
            anchorText,
            body: text,
            createdAt: now,
            updatedAt: now
        };

        this.notes.push(note);
        this.configureThread(thread, note);
        this.threadsByNoteId.set(note.id, thread);
        this.saveToDiskNow();
    }

    private saveEditedComment(comment: MarginComment): void {
        const thread = this.threadsByNoteId.get(comment.noteId);
        const stored = this.notes.find(n => n.id === comment.noteId);
        if (!thread || !stored) { return; }

        const newText = (typeof comment.body === 'string' ? comment.body : comment.body.value).trim();
        if (!newText) {
            this.deleteNoteById(comment.noteId);
            return;
        }

        stored.body = newText;
        stored.updatedAt = Date.now();
        comment.savedBody = newText;
        comment.body = new vscode.MarkdownString(newText);
        comment.label = new Date(stored.updatedAt).toLocaleString();
        comment.mode = vscode.CommentMode.Preview;
        thread.comments = [...thread.comments];
        this.saveToDiskNow();
    }

    public deleteNoteById(noteId: string): void {
        const idx = this.notes.findIndex(n => n.id === noteId);
        if (idx >= 0) {
            this.notes.splice(idx, 1);
            this.saveToDiskNow();
        }
        const thread = this.threadsByNoteId.get(noteId);
        if (thread) {
            thread.dispose();
            this.threadsByNoteId.delete(noteId);
        }
    }

    /** Programmatic API for MCP bridge: adds a margin note (1-based line) and renders it live if the file is open. */
    public addNoteProgrammatic(params: { filePath: string; line: number; body: string; anchorText?: string }): StoredMarginNote & { lineNumber: number } {
        const rawPath = (params.filePath || '').trim();
        const body = (params.body || '').trim();
        if (!rawPath) { throw new Error('filePath is required.'); }
        if (!body) { throw new Error('body is required.'); }

        const safe = resolveSafeWorkspacePath(this.workspaceRoot, rawPath);
        if (!safe) {
            throw new Error(`File path must be inside the workspace (and not escape via symlink): ${rawPath}`);
        }
        const { absPath, relPath } = safe;

        const zeroBasedLine = Math.max(0, Math.floor((Number(params.line) || 1) - 1));
        let anchorText = (params.anchorText || '').trim();

        const openDoc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath) === path.resolve(absPath));
        let finalLine = zeroBasedLine;
        if (openDoc) {
            finalLine = Math.min(zeroBasedLine, Math.max(0, openDoc.lineCount - 1));
            if (!anchorText) {
                anchorText = openDoc.lineAt(finalLine).text.trim();
            }
        } else if (!anchorText && fs.existsSync(absPath)) {
            try {
                const lines = fs.readFileSync(absPath, 'utf-8').split(/\r?\n/);
                if (lines.length > 0) {
                    finalLine = Math.min(zeroBasedLine, lines.length - 1);
                    anchorText = (lines[finalLine] || '').trim();
                }
            } catch { /* ignore read error */ }
        }

        const now = Date.now();
        const note: StoredMarginNote = {
            id: `mn-${now}-${Math.random().toString(36).slice(2, 7)}`,
            filePath: relPath,
            line: finalLine,
            anchorText,
            body,
            createdAt: now,
            updatedAt: now
        };

        this.notes.push(note);
        this.saveToDiskNow();

        if (openDoc) {
            const thread = this.controller.createCommentThread(
                openDoc.uri,
                new vscode.Range(finalLine, 0, finalLine, 0),
                []
            );
            this.configureThread(thread, note);
            thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
            this.threadsByNoteId.set(note.id, thread);
        }

        return { ...note, lineNumber: note.line + 1 };
    }

    public listNotesProgrammatic(filePath?: string): Array<StoredMarginNote & { lineNumber: number }> {
        let filterRel: string | null = null;
        if (filePath && filePath.trim()) {
            const abs = path.isAbsolute(filePath) ? filePath : path.join(this.workspaceRoot, filePath);
            filterRel = this.toRelativePath(abs) || normalizePath(filePath.trim());
        }
        return this.notes
            .filter(n => !filterRel || n.filePath === filterRel)
            .slice()
            .sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line)
            .map(n => ({ ...n, lineNumber: n.line + 1 }));
    }

    public deleteNoteProgrammatic(noteId: string): { deleted: boolean; noteId: string } {
        const id = (noteId || '').trim();
        if (!id) { throw new Error('noteId is required.'); }
        const exists = this.notes.some(n => n.id === id);
        if (!exists) {
            return { deleted: false, noteId: id };
        }
        this.deleteNoteById(id);
        return { deleted: true, noteId: id };
    }

    public async addNoteInteractive(targetUri?: vscode.Uri): Promise<void> {
        let editor = vscode.window.activeTextEditor;
        if (targetUri && (!editor || editor.document.uri.fsPath !== targetUri.fsPath)) {
            const doc = await vscode.workspace.openTextDocument(targetUri);
            editor = await vscode.window.showTextDocument(doc);
        }
        if (!editor || editor.document.uri.scheme !== 'file') {
            vscode.window.showInformationMessage(vscode.l10n.t('Open a workspace file to add a margin note.'));
            return;
        }
        const relPath = this.toRelativePath(editor.document.uri.fsPath);
        if (!relPath) {
            vscode.window.showInformationMessage(vscode.l10n.t('Open a workspace file to add a margin note.'));
            return;
        }

        const line = editor.selection.active.line;
        const text = await vscode.window.showInputBox({
            title: vscode.l10n.t('Add Margin Note (Line {0})', line + 1),
            prompt: vscode.l10n.t('Stored locally in .workshop/margin-notes.json — never modifies source files or Git.'),
            placeHolder: vscode.l10n.t('Enter your note...'),
            ignoreFocusOut: true
        });
        if (!text || !text.trim()) { return; }

        const now = Date.now();
        const anchorText = line < editor.document.lineCount ? editor.document.lineAt(line).text.trim() : '';
        const note: StoredMarginNote = {
            id: `mn-${now}-${Math.random().toString(36).slice(2, 7)}`,
            filePath: relPath,
            line,
            anchorText,
            body: text.trim(),
            createdAt: now,
            updatedAt: now
        };
        this.notes.push(note);
        this.saveToDiskNow();

        const thread = this.controller.createCommentThread(
            editor.document.uri,
            new vscode.Range(line, 0, line, 0),
            []
        );
        this.configureThread(thread, note);
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.threadsByNoteId.set(note.id, thread);
    }

    public async showAllNotesQuickPick(): Promise<void> {
        if (this.notes.length === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('No margin notes yet. Click the + icon in the editor gutter to add one.'));
            return;
        }

        const items = this.notes
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(note => ({
                label: `$(comment) ${note.filePath}:${note.line + 1}`,
                description: note.body.replace(/\s+/g, ' ').slice(0, 80),
                detail: note.anchorText ? `↳ ${note.anchorText.slice(0, 100)}` : undefined,
                note
            }));

        const picked = await vscode.window.showQuickPick(items, {
            title: vscode.l10n.t('Chronex Margin Notes ({0})', this.notes.length),
            placeHolder: vscode.l10n.t('Select a margin note to jump to its line')
        });
        if (!picked) { return; }

        const absPath = path.join(this.workspaceRoot, picked.note.filePath);
        if (!fs.existsSync(absPath)) {
            vscode.window.showWarningMessage(vscode.l10n.t('File not found: {0}', picked.note.filePath));
            return;
        }

        const doc = await vscode.workspace.openTextDocument(absPath);
        const editor = await vscode.window.showTextDocument(doc);
        this.syncThreadsForDocument(doc);

        const targetLine = Math.min(picked.note.line, Math.max(0, doc.lineCount - 1));
        const pos = new vscode.Position(targetLine, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);

        const thread = this.threadsByNoteId.get(picked.note.id);
        if (thread) {
            thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        }
    }

    private configureThread(thread: vscode.CommentThread, note: StoredMarginNote): void {
        const comment = new MarginComment(
            note.id,
            new vscode.MarkdownString(note.body),
            note.createdAt,
            note.updatedAt
        );
        thread.comments = [comment];
        thread.label = vscode.l10n.t('Chronex Margin Note');
        thread.canReply = true;
        thread.contextValue = 'chronexMarginThread';
    }

    private syncThreadsForDocument(doc: vscode.TextDocument): void {
        if (doc.uri.scheme !== 'file') { return; }
        const relPath = this.toRelativePath(doc.uri.fsPath);
        if (!relPath) { return; }

        const fileNotes = this.notes.filter(n => n.filePath === relPath);
        let dirty = false;

        for (const note of fileNotes) {
            const resolvedLine = this.reconcileAnchorLine(doc, note);
            if (resolvedLine !== note.line) {
                note.line = resolvedLine;
                dirty = true;
            }

            const existing = this.threadsByNoteId.get(note.id);
            if (existing) {
                existing.range = new vscode.Range(note.line, 0, note.line, 0);
                continue;
            }

            const thread = this.controller.createCommentThread(
                doc.uri,
                new vscode.Range(note.line, 0, note.line, 0),
                []
            );
            this.configureThread(thread, note);
            thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
            this.threadsByNoteId.set(note.id, thread);
        }

        if (dirty) {
            this.scheduleSave();
        }
    }

    /**
     * If a file was edited externally (e.g., by an AI agent), find the closest line matching anchorText.
     */
    private reconcileAnchorLine(doc: vscode.TextDocument, note: StoredMarginNote): number {
        const maxLine = Math.max(0, doc.lineCount - 1);
        const clamped = Math.min(Math.max(0, note.line), maxLine);
        if (!note.anchorText) {
            return clamped;
        }
        if (doc.lineAt(clamped).text.trim() === note.anchorText) {
            return clamped;
        }

        // Search outward within +/- 80 lines for the exact anchor line
        const maxRadius = Math.min(80, doc.lineCount);
        for (let offset = 1; offset <= maxRadius; offset++) {
            const up = clamped - offset;
            if (up >= 0 && doc.lineAt(up).text.trim() === note.anchorText) {
                return up;
            }
            const down = clamped + offset;
            if (down <= maxLine && doc.lineAt(down).text.trim() === note.anchorText) {
                return down;
            }
        }
        return clamped;
    }

    /**
     * Keeps margin note line numbers synchronized in real time when lines are inserted or deleted above them.
     */
    private handleDocumentChange(event: vscode.TextDocumentChangeEvent): void {
        if (event.document.uri.scheme !== 'file' || event.contentChanges.length === 0) {
            return;
        }
        const relPath = this.toRelativePath(event.document.uri.fsPath);
        if (!relPath) { return; }

        const fileNotes = this.notes.filter(n => n.filePath === relPath);
        if (fileNotes.length === 0) { return; }

        let changed = false;
        for (const change of event.contentChanges) {
            const startLine = change.range.start.line;
            const endLine = change.range.end.line;
            const removedLines = endLine - startLine;
            const addedLines = (change.text.match(/\n/g) || []).length;
            const delta = addedLines - removedLines;

            if (delta !== 0) {
                for (const note of fileNotes) {
                    if (note.line > endLine || (note.line === startLine && change.range.start.character === 0 && delta > 0)) {
                        note.line = Math.max(0, note.line + delta);
                        changed = true;
                    } else if (note.line > startLine && note.line <= endLine) {
                        note.line = startLine;
                        changed = true;
                    }
                }
            }
        }

        if (changed) {
            const maxLine = Math.max(0, event.document.lineCount - 1);
            for (const note of fileNotes) {
                note.line = Math.min(Math.max(0, note.line), maxLine);
                note.anchorText = event.document.lineAt(note.line).text.trim();
                const thread = this.threadsByNoteId.get(note.id);
                if (thread) {
                    thread.range = new vscode.Range(note.line, 0, note.line, 0);
                }
            }
            this.scheduleSave();
        }
    }

    private isInsideWorkspace(fsPath: string): boolean {
        const rel = path.relative(this.workspaceRoot, fsPath);
        return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    }

    private toRelativePath(fsPath: string): string | null {
        if (!this.isInsideWorkspace(fsPath)) { return null; }
        return normalizePath(path.relative(this.workspaceRoot, fsPath));
    }

    private loadFromDisk(): void {
        try {
            if (!fs.existsSync(this.storePath)) {
                this.notes = [];
                return;
            }
            const raw = fs.readFileSync(this.storePath, 'utf-8');
            const parsed = JSON.parse(raw) as MarginNotesStore;
            this.notes = Array.isArray(parsed?.notes) ? parsed.notes : [];
        } catch (err) {
            console.error('[Chronex MarginNotes] Failed to load margin-notes.json:', err);
            this.notes = [];
        }
    }

    private scheduleSave(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.saveToDiskNow();
        }, 400);
    }

    private saveToDiskNow(): void {
        try {
            const safeStore = resolveSafeWorkspacePath(this.workspaceRoot, '.workshop/margin-notes.json');
            if (!safeStore) {
                console.error('[Chronex MarginNotes] Store path escapes workspace root.');
                return;
            }
            const dir = path.dirname(safeStore.absPath);
            withChroniclesLock(dir, () => {
                const store: MarginNotesStore = { version: 1, notes: this.notes };
                writeFileAtomic(safeStore.absPath, JSON.stringify(store, null, 2), 'utf8');
            });
        } catch (err) {
            console.error('[Chronex MarginNotes] Failed to save margin-notes.json:', err);
        }
    }

    public dispose(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveToDiskNow();
        }
        for (const thread of this.threadsByNoteId.values()) {
            thread.dispose();
        }
        this.threadsByNoteId.clear();
        for (const d of this.disposables) {
            d.dispose();
        }
    }
}
