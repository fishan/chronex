// test/suite/harness.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TrackService } from '../../services/TrackService';
import { HistoryService } from '../../services/HistoryService';
import { ChronicleService } from '../../services/ChronicleService';
import { IndexingService } from '../../services/IndexingService';
import { ParserService } from '../../services/ParserService';
import { WorkshopProvider } from '../../providers/WorkshopProvider';
import { ChronexFileExplorerProvider } from '../../providers/ChronexFileExplorerProvider';

export class TestHarness {
    public workspaceRoot!: string;
    private services!: {
        trackService: TrackService;
        historyService: HistoryService;
        chronicleService: ChronicleService;
        indexingService: IndexingService;
        workshopProvider: WorkshopProvider;
        chronexFileExplorerProvider: ChronexFileExplorerProvider;
    };
    private mockContext!: vscode.ExtensionContext; 

    public async setup(): Promise<void> {
        const startTime = Date.now();
        const timeout = 30000;

        while (Date.now() - startTime < timeout) {
            if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
                this.workspaceRoot = vscode.workspace.workspaceFolders[0].uri.fsPath;
                await this.cleanup(); 
                this.initializeServices();
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        throw new Error("Тестовая рабочая область не была открыта за отведенное время.");
    }

    public async cleanup(): Promise<void> {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        
        if (this.services && this.services.chronicleService) {
            try {
                await this.services.chronicleService.stopTracking(); 
            } catch (e) {
                console.error("[TestHarness] Error during chronicleService.stopTracking() in cleanup:", e);
            }
        }

        if (this.mockContext) {
            this.mockContext.subscriptions.forEach(sub => {
                try {
                    sub.dispose();
                } catch (e) {
                    console.error("[TestHarness] Error disposing subscription in cleanup:", e);
                }
            });
            this.mockContext.subscriptions.length = 0;
        }

        if (!this.workspaceRoot) {
            return;
        }

        const items = fs.readdirSync(this.workspaceRoot);
        for (const item of items) {
            if (item === '.gitkeep') { continue; }
            if (item === '.vscode') {
                // Reset settings.json through VS Code's filesystem API so ConfigurationService's
                // cached etag stays in sync across suites (raw fs.rmSync causes "File Modified Since").
                const settingsFile = path.join(this.workspaceRoot, '.vscode', 'settings.json');
                if (fs.existsSync(settingsFile)) {
                    try {
                        await vscode.workspace.fs.writeFile(vscode.Uri.file(settingsFile), Buffer.from('{}\n', 'utf8'));
                    } catch { /* ignore */ }
                }
                continue;
            }
            fs.rmSync(path.join(this.workspaceRoot, item), { recursive: true, force: true });
        }
    }

    public getService<T extends keyof typeof this.services>(name: T): (typeof this.services)[T] {
        return this.services[name];
    }
    
    public async writeFile(relativePath: string, content: string): Promise<void> {
        const fullPath = path.join(this.workspaceRoot, relativePath);
        const fileUri = vscode.Uri.file(fullPath);
        let document: vscode.TextDocument;
        let isNewFile = false;
 
        try {
            await vscode.workspace.fs.stat(fileUri);
        } catch {
            isNewFile = true;
            await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
            await vscode.workspace.fs.writeFile(fileUri, new Uint8Array());
            console.log(`[TestHarness] Created new empty file: ${relativePath}`);
            await this.services.chronicleService.handleFileCreate(fileUri);

        }

        document = await vscode.workspace.openTextDocument(fileUri);
        
        await vscode.window.showTextDocument(document); 

        // VS Code may still hold the text of a same-named file from the previous suite and reload it from disk
        // a moment later. An edit computed from that stale text is dropped or garbled, so wait for the reload first.
        const onDisk = (await fs.promises.readFile(fullPath, 'utf8')).replace(/^\uFEFF/, '');
        for (let i = 0; i < 100 && document.getText() !== onDisk; i++) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        for (let attempt = 0; attempt < 5 && document.getText() !== content; attempt++) {
            const edit = new vscode.WorkspaceEdit();
            const fullRange = new vscode.Range(
                document.positionAt(0),
                document.positionAt(document.getText().length)
            );
            edit.replace(fileUri, fullRange, content);
            if (!await vscode.workspace.applyEdit(edit)) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }

        let isSaved = await document.save();
        if (!isSaved) {
            await vscode.commands.executeCommand('workbench.action.files.revert');
            const retryEdit = new vscode.WorkspaceEdit();
            const currentRange = new vscode.Range(
                document.positionAt(0),
                document.positionAt(document.getText().length)
            );
            retryEdit.replace(fileUri, currentRange, content);
            await vscode.workspace.applyEdit(retryEdit);
            isSaved = await document.save();
        }
        if (!isSaved) {
            throw new Error(`Test failed: Could not save document ${relativePath}`);
        }
        const normalizeEol = (text: string) => text.replace(/\r\n/g, '\n');
        if (normalizeEol(document.getText()) !== normalizeEol(content)) {
            throw new Error(`Test failed: ${relativePath} does not contain the written text`);
        }
        
        const activeTrackId = this.services.trackService.getActiveTrackId();
        if (activeTrackId) {
            await this.services.chronicleService.flushPendingCommitsForTrack(activeTrackId);
        }
        
        await new Promise(resolve => setTimeout(resolve, 3000));
    }

    public async renameFile(oldRelativePath: string, newRelativePath: string): Promise<void> {
        const oldFullPath = path.join(this.workspaceRoot, oldRelativePath);
        const newFullPath = path.join(this.workspaceRoot, newRelativePath);
        const oldUri = vscode.Uri.file(oldFullPath);
        const newUri = vscode.Uri.file(newFullPath);

        try {
            await vscode.workspace.fs.rename(oldUri, newUri, { overwrite: true });

            await this.services.chronicleService.handleFileRename(oldUri, newUri);
        } catch (e) {
            console.error(`[TestHarness] Error during renameFile:`, e);
        }
        
        await this.services.chronicleService.waitForCommitCompletion();
        await new Promise(resolve => setTimeout(resolve, 500));
    }

    public async openFile(relativePath: string): Promise<vscode.TextEditor> {
        const fullPath = path.join(this.workspaceRoot, relativePath);
        const fileUri = vscode.Uri.file(fullPath);
        
        const document = await vscode.workspace.openTextDocument(fileUri);
        const editor = await vscode.window.showTextDocument(document);

        await this.services.chronicleService.handleEditorFocus(editor);
        
        await this.services.chronicleService.waitForCommitCompletion();
        await new Promise(resolve => setTimeout(resolve, 500));

        return editor;
    }



    public async deleteFile(relativePath: string): Promise<void> {
        const fullPath = path.join(this.workspaceRoot, relativePath);
        const fileUri = vscode.Uri.file(fullPath);

        try {
            await this.services.chronicleService.handleFileDelete(fileUri);

            await vscode.workspace.fs.delete(fileUri);
        } catch (e) {
            if (!(e instanceof vscode.FileSystemError && e.code === 'FileNotFound')) {
                console.error(`[TestHarness] Error during deleteFile:`, e);
            }
        }
        
        await new Promise(resolve => setTimeout(resolve, 500));
    }

    public async readFile(relativePath: string): Promise<string> {
        const fullPath = path.join(this.workspaceRoot, relativePath);
        const content = await vscode.workspace.fs.readFile(vscode.Uri.file(fullPath));
        return Buffer.from(content).toString('utf-8');
    }

    public async fileExists(relativePath: string): Promise<boolean> {
        const fullPath = path.join(this.workspaceRoot, relativePath);
        try {
            await vscode.workspace.fs.stat(vscode.Uri.file(fullPath));
            return true;
        } catch {
            return false;
        }
    }

    private initializeServices(): void {
        this.mockContext = this.createMockContext();         
        const historyService = new HistoryService();
        const trackService = new TrackService(historyService);
        const parserService = new ParserService(this.workspaceRoot);
        const indexingService = new IndexingService(historyService, parserService);
        const chronicleService = new ChronicleService(this.mockContext, historyService, trackService, indexingService, parserService);        
        const workshopProvider = new WorkshopProvider();
        const chronexFileExplorerProvider = new ChronexFileExplorerProvider(chronicleService, trackService, workshopProvider);
        workshopProvider.setChronexExplorerProvider(chronexFileExplorerProvider);

        historyService.setDependencies(chronicleService, trackService, indexingService, parserService);
        (trackService as any).chronicleService = chronicleService;

        this.services = {
            trackService,
            historyService,
            chronicleService,
            indexingService,
            workshopProvider,
            chronexFileExplorerProvider
        };
    }

    private createMockContext(): vscode.ExtensionContext {
        const mockMemento: vscode.Memento = {
            keys: () => [],
            get: (key: any, defaultValue?: any) => defaultValue,
            update: (key: string, value: any) => Promise.resolve(),
        };

        const mockSecretStorage = {
            keys: async () => [] as string[],
            get: async (key: string) => undefined,
            store: async (key: string, value: string) => {},
            delete: async (key: string) => {},
            onDidChange: new vscode.EventEmitter<vscode.SecretStorageChangeEvent>().event,
        } as unknown as vscode.SecretStorage;

        return {
            extensionUri: vscode.Uri.file(this.workspaceRoot),
            subscriptions: [],
            workspaceState: mockMemento,
            globalState: { ...mockMemento, setKeysForSync: () => {} },
            secrets: mockSecretStorage,
            extensionPath: this.workspaceRoot,
            asAbsolutePath: (relativePath: string) => path.join(this.workspaceRoot, relativePath),
            storageUri: vscode.Uri.file(path.join(this.workspaceRoot, 'storage')),
            storagePath: path.join(this.workspaceRoot, 'storage_path'),
            globalStorageUri: vscode.Uri.file(path.join(this.workspaceRoot, 'global_storage')),
            globalStoragePath: path.join(this.workspaceRoot, 'global_storage_path'),
            logUri: vscode.Uri.file(path.join(this.workspaceRoot, 'logs')),
            logPath: path.join(this.workspaceRoot, 'log_path'),
            environmentVariableCollection: {} as any,
            extensionMode: vscode.ExtensionMode.Test,
            extension: {} as any,
            languageModelAccessInformation: {} as any,
        };
    }
}