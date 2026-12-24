// src/providers/NotesEditorViewProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';

export class NotesEditorViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'chronex.notesEditor';
    private _view?: vscode.WebviewView;
    private _currentNoteUri?: vscode.Uri;
    private _isSaving = false;
    private _noteToRender?: { uri: vscode.Uri, title: string };
    private _disposables: vscode.Disposable[] = [];
    private _isDisposed = false;

    constructor(
        private readonly _extensionUri: vscode.Uri,
    ) { }

    public resolveWebviewView(webviewView: vscode.WebviewView, context: vscode.WebviewViewResolveContext, _token: vscode.CancellationToken) {
        this._view = webviewView;
        this._isDisposed = false;
        
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'monaco-editor')]
        };

        const messageDisposable = webviewView.webview.onDidReceiveMessage(async message => {
            if (message.command === 'contentChanged' && this._currentNoteUri && !this._isDisposed) {
                this._isSaving = true;
                try {
                    await vscode.workspace.fs.writeFile(this._currentNoteUri, Buffer.from(message.content, 'utf8'));
                } catch (error) {
                    console.error('Error saving note:', error);
                } finally {
                    this._isSaving = false;
                }
            }
        });
        this._disposables.push(messageDisposable);
        
        const docChangeDisposable = vscode.workspace.onDidChangeTextDocument(e => {
            if (this._currentNoteUri && 
                e.document.uri.toString() === this._currentNoteUri.toString() && 
                !this._isSaving && 
                !this._isDisposed && 
                this._view) {
                this._view.webview.postMessage({
                    command: 'updateContent',
                    content: e.document.getText()
                });
            }
        });
        this._disposables.push(docChangeDisposable);

        const disposeHandler = webviewView.onDidDispose(() => {
            this._isDisposed = true;
            this._currentNoteUri = undefined;
            this._noteToRender = undefined;
            
            this._disposables.forEach(d => d.dispose());
            this._disposables = [];
            
            this._view = undefined;
            
            vscode.commands.executeCommand('setContext', 'chronex.notesEditor.isVisible', false);
        });
        this._disposables.push(disposeHandler);

        if (this._noteToRender) {
            this.render(this._noteToRender.uri, this._noteToRender.title);
        } else {
            webviewView.webview.html = this.getPlaceholderHtml();
        }
    }

    public loadNote(noteFileUri: vscode.Uri, noteTitle: string) {
        this._noteToRender = { uri: noteFileUri, title: noteTitle };
        this._currentNoteUri = noteFileUri;
        if (this._view && !this._isDisposed) {
            this.render(noteFileUri, noteTitle);
        }
    }

    private async render(noteUri: vscode.Uri, noteTitle: string) {
        if (!this._view || this._isDisposed) {
            return;
        }

        try {
            this._view.title = noteTitle;
            this._currentNoteUri = noteUri;

            const contentBytes = await vscode.workspace.fs.readFile(noteUri);
            const content = Buffer.from(contentBytes).toString('utf-8');
            
            if (this._view && !this._isDisposed) {
                this._view.webview.html = this.getEditorHtml(content);
            }
        } catch (e) {
            if (this._view && !this._isDisposed) {
                this._view.webview.html = this.getPlaceholderHtml("Error loading note.");
            }
        }
    }

    public addChecklistItem() {
        if (this._view) {
            this._view.webview.postMessage({ command: 'addChecklistItem' });
        }
    }

    public toggleCheckbox() {
        if (this._view) {
            this._view.webview.postMessage({ command: 'toggleCheckbox' });
        }
    }
        
    private getPlaceholderHtml(message: string = 'Select a note to view its content.'): string {
        return `<!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <style>
                body { 
                    font-family: var(--vscode-font-family); 
                    color: var(--vscode-foreground);
                    padding: 20px;
                    text-align: center;
                }
            </style>
        </head>
        <body>
            <p>${message}</p>
        </body>
        </html>`;
    }

    private getEditorHtml(content: string): string {
    if (!this._view || this._isDisposed) {
        return "";
    }

    const webview = this._view.webview;
    const nonce = getNonce();
    const cspSource = webview.cspSource;

    const monacoRootPath = vscode.Uri.joinPath(this._extensionUri, 'monaco-editor', 'min');
    const monacoLoaderUri = webview.asWebviewUri(vscode.Uri.joinPath(monacoRootPath, 'vs', 'loader.js'));
    const monacoBaseUriStr = webview.asWebviewUri(vscode.Uri.joinPath(monacoRootPath, 'vs')).toString();
    
    const escapedContent = JSON.stringify(content)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

    return `<!DOCTYPE html>
        <html lang="en" style="height: 100%;">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta http-equiv="Content-Security-Policy" content="
                default-src 'none'; 
                style-src 'unsafe-inline' ${cspSource}; 
                script-src 'nonce-${nonce}' ${cspSource}; 
                font-src ${cspSource}; 
                worker-src 'self' data: blob: ${cspSource};
                child-src ${cspSource} blob:;
            ">
            <title>Note Editor</title>
            <style> 
                body, html { 
                    margin: 0; 
                    padding: 0; 
                    height: 100%; 
                    overflow: hidden; 
                }
                .chronex-note-checkbox-checked {
                    color: #3fb950 !important; /* Зеленый */
                }
                .chronex-note-checkbox-unchecked {
                    color: #FF7B72 !important; /* Розовый/красный */
                }
                .chronex-note-tag {
                    color: #79c0ff !important;
                    font-weight: bold;
                }
                .chronex-note-bold {
                    font-weight: bold;
                }
                .chronex-note-italic {
                    font-style: italic;
                }
            </style>
        </head>
        <body style="height: 100%;">
            <div id="editor-container" style="width: 100%; height: 100%;"></div>
            <script nonce="${nonce}" src="${monacoLoaderUri}"></script>
            <script nonce="${nonce}">
                const vscode = acquireVsCodeApi();
                
                self.MonacoEnvironment = {
                    getWorkerUrl: function (moduleId, label) {
                        return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(\`
                            self.onmessage = function() {};
                        \`);
                    }
                };

                require.config({ 
                    paths: { 'vs': \`${monacoBaseUriStr}\` }
                });
                
                require(['vs/editor/editor.main'], function() {
                    let editor;
                    let debounceTimer;
                    let isUpdatingFromExternal = false;
                    let oldDecorations = [];

                    const editorContainer = document.getElementById('editor-container');
                    
                    const baseTheme = document.body.classList.contains('vscode-dark') ? 'vs-dark' : 'vs';
                    const computedStyle = getComputedStyle(document.body);
                    const editorBackground = computedStyle.getPropertyValue('--vscode-editor-background');
                    const editorForeground = computedStyle.getPropertyValue('--vscode-editor-foreground');
                    
                    const tokenColors = {
                        comment: computedStyle.getPropertyValue('--vscode-editor-token-comment') || '#6A9955',
                        string: computedStyle.getPropertyValue('--vscode-editor-token-string') || '#ce9178',
                        keyword: computedStyle.getPropertyValue('--vscode-editor-token-keyword') || '#569cd6',
                        number: computedStyle.getPropertyValue('--vscode-editor-token-number') || '#b5cea8',
                        variable: computedStyle.getPropertyValue('--vscode-editor-token-variable') || '#9CDCFE',
                        function: computedStyle.getPropertyValue('--vscode-editor-token-function') || '#DCDCAA',
                    };

                    monaco.editor.defineTheme('vscode-active-theme', {
                        base: baseTheme,
                        inherit: true,
                        rules: [
                            { token: 'comment', foreground: tokenColors.comment.trim() },
                            { token: 'string', foreground: tokenColors.string.trim() },
                            { token: 'keyword', foreground: tokenColors.keyword.trim() },
                            { token: 'number', foreground: tokenColors.number.trim() },
                            { token: 'variable', foreground: tokenColors.variable.trim() },
                            { token: 'function', foreground: tokenColors.function.trim() },
                        ],
                        colors: {
                            'editor.background': editorBackground,
                            'editor.foreground': editorForeground,
                            'editorCursor.foreground': editorForeground,
                            'editor.stickyScroll.background': editorBackground,
                            'editor.stickyScroll.border': '#666666',
                            'editor.stickyScroll.shadow': '#00000000',
                            'sash.border': '#666666'
                        }
                    });
                    
                    editor = monaco.editor.create(editorContainer, {
                        value: ${escapedContent},
                        language: 'markdown',
                        theme: 'vscode-active-theme',
                        automaticLayout: true,
                        wordWrap: 'on',
                        minimap: { enabled: false },
                        lineNumbers: 'off'
                    });
                    
                    const updateDecorations = () => {
                        const model = editor.getModel();
                        if (!model) return;

                        const text = model.getValue();
                        const newDecorations = [];

                        const checkedRegex = /-\\s*\\[x\\]/g;
                        const uncheckedRegex = /-\\s*\\[\\s\\]/g;
                        const tagRegex = /#[\\w-]+/g;
                        const boldRegex = /\\*\\*(.*?)\\*\\*/g;
                        const italicRegex = /(?<!\\*)\\*(?!\\*)(.*?)(?<!\\*)\\*(?!\\*)/g;

                        let match;

                        while (match = checkedRegex.exec(text)) {
                            const startPos = model.getPositionAt(match.index);
                            const endPos = model.getPositionAt(match.index + match[0].length);
                            newDecorations.push({
                                range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
                                options: { inlineClassName: 'chronex-note-checkbox-checked' }
                            });
                        }
                        
                        while (match = uncheckedRegex.exec(text)) {
                            const startPos = model.getPositionAt(match.index);
                            const endPos = model.getPositionAt(match.index + match[0].length);
                            newDecorations.push({
                                range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
                                options: { inlineClassName: 'chronex-note-checkbox-unchecked' }
                            });
                        }
                        
                        while (match = tagRegex.exec(text)) {
                            const startPos = model.getPositionAt(match.index);
                            const endPos = model.getPositionAt(match.index + match[0].length);
                            newDecorations.push({
                                range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
                                options: { inlineClassName: 'chronex-note-tag' }
                            });
                        }

                        while (match = boldRegex.exec(text)) {
                            const startPos = model.getPositionAt(match.index);
                            const endPos = model.getPositionAt(match.index + match[0].length);
                            newDecorations.push({
                                range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
                                options: { inlineClassName: 'chronex-note-bold' }
                            });
                        }

                        while (match = italicRegex.exec(text)) {
                            const startPos = model.getPositionAt(match.index);
                            const endPos = model.getPositionAt(match.index + match[0].length);
                            newDecorations.push({
                                range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
                                options: { inlineClassName: 'chronex-note-italic' }
                            });
                        }
                        oldDecorations = editor.deltaDecorations(oldDecorations, newDecorations);
                    };

                    editor.onDidChangeModelContent(() => {
                        updateDecorations(); 
                        if (isUpdatingFromExternal) {
                            return; 
                        }
                        clearTimeout(debounceTimer);
                        debounceTimer = setTimeout(() => {
                            vscode.postMessage({ 
                                command: 'contentChanged', 
                                content: editor.getValue() 
                            });
                        }, 500);
                    });

                    updateDecorations();

                    window.addEventListener('message', event => {
                        const message = event.data;
                        switch (message.command) {
                            case 'updateContent':
                                if (editor.getValue() !== message.content) {
                                    isUpdatingFromExternal = true;
                                    editor.setValue(message.content);
                                    isUpdatingFromExternal = false;
                                }
                                break;
                            case 'addChecklistItem':
                                if (editor) {
                                    const position = editor.getPosition();
                                    const prefix = (position.column > 1) ? '\\n' : '';
                                    editor.executeEdits('api', [{
                                        range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
                                        text: prefix + '- [ ] '
                                    }]);
                                }
                                break;
                            case 'toggleCheckbox':
                                if (editor) {
                                    const position = editor.getPosition();
                                    const model = editor.getModel();
                                    if (position && model) {
                                        const lineContent = model.getLineContent(position.lineNumber);
                                        const uncheckedRegex = /^(\\s*-\\s*\\[) (\\s*\\])/;
                                        const checkedRegex = /^(\\s*-\\s*\\[)x(\\])/;

                                        const matchUnchecked = lineContent.match(uncheckedRegex);
                                        const matchChecked = lineContent.match(checkedRegex);

                                        if (matchUnchecked) {
                                            const range = new monaco.Range(position.lineNumber, matchUnchecked[1].length + 1, position.lineNumber, matchUnchecked[1].length + 2);
                                            editor.executeEdits('api', [{ range: range, text: 'x' }]);
                                        } else if (matchChecked) {
                                            const range = new monaco.Range(position.lineNumber, matchChecked[1].length + 1, position.lineNumber, matchChecked[1].length + 2);
                                            editor.executeEdits('api', [{ range: range, text: ' ' }]);
                                        }
                                    }
                                }
                                break;
                        }
                    });
                });
            </script>
        </body>
        </html>`;
}

    public updateContent(content: string): void {
        if (this._view && !this._isDisposed) {
            this._view.webview.postMessage({
                command: 'updateContent',
                content: content
            });
        }
    }

    public getCurrentNoteUri(): vscode.Uri | undefined {
        return this._currentNoteUri;
    }

    public dispose(): void {
        this._isDisposed = true;
        this._disposables.forEach(d => d.dispose());
        this._disposables = [];
        this._view = undefined;
        this._currentNoteUri = undefined;
        this._noteToRender = undefined;
    }
}

function getNonce() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}