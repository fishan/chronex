// src/providers/ChronexFileExplorerProvider.ts
/*
 * Copyright (c) 2025 Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * * Free for personal, non-commercial use.
 * Commercial use requires a paid subscription.
 * See LICENSE file for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as micromatch from 'micromatch'; 
import { FileItem, ChronexItemType, SortMode, DndPayloadItem } from '../models/FileItem';
import { ChronicleService } from '../services/ChronicleService';
import { TrackService } from '../services/TrackService';
import { WorkshopProvider } from './WorkshopProvider';
import { DndService } from '../services/DndService';
import { IconService } from '../services/IconService';


interface LinkedFileData {
    links: string[]; 
}

interface ExplorerConfig {
    folderSortMode?: SortMode;
    fileSortMode?: SortMode;
    linkedFiles?: { [relativePath: string]: LinkedFileData };
    folderColor?: string; 
}

export class ChronexFileExplorerProvider implements vscode.TreeDataProvider<FileItem>, vscode.TreeDragAndDropController<FileItem>, vscode.FileDecorationProvider{
    private _onDidChangeTreeData: vscode.EventEmitter<FileItem | undefined | null | void> = new vscode.EventEmitter<FileItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<FileItem | undefined | null | void> = this._onDidChangeTreeData.event;
    
    private _onDidChangeFileDecorations: vscode.EventEmitter<vscode.Uri | vscode.Uri[]> = new vscode.EventEmitter<vscode.Uri | vscode.Uri[]>();
    readonly onDidChangeFileDecorations: vscode.Event<vscode.Uri | vscode.Uri[]> = this._onDidChangeFileDecorations.event;

    private _chronicleService: ChronicleService;
    private _trackService: TrackService;
    private _workshopProvider: WorkshopProvider;
    private dndService: DndService;

    private rootPath: string | null = null;
    private rootConfigPath: string | null = null;
    private configCache: Map<string, { config: any; mtimeMs: number }> = new Map();

    private clipboardState: { items: FileItem[], operation: 'copy' | 'cut' } | null = null;
    
    public readonly dropMimeTypes = ['application/vnd.code.tree.chronex'];
    public readonly dragMimeTypes = ['application/vnd.code.tree.chronex'];

    private outputChannel: vscode.OutputChannel;
    private treeView?: vscode.TreeView<FileItem>;
    private searchFilter: string = '';
    private isSearchActive: boolean = false;
    private searchResults: Map<string, FileItem[]> = new Map();
    private searchDebounceTimer?: NodeJS.Timeout;

    private log(message: string): void {
        const timestamp = new Date().toLocaleTimeString();
        this.outputChannel.appendLine(`[${timestamp}] ${message}`);
    }

    constructor(chronicleService: ChronicleService, trackService: TrackService, workshopProvider: WorkshopProvider) {
        this._chronicleService = chronicleService;
        this._trackService = trackService;
        this._workshopProvider = workshopProvider; 
        this.dndService = DndService.getInstance(); 

        this.outputChannel = vscode.window.createOutputChannel("Chronicle Explorer Logs");
        this.log("CExplorerProvider constructor called.");
        
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (workspaceFolders && workspaceFolders.length > 0) {
            this.rootPath = workspaceFolders[0].uri.fsPath;
            this.rootConfigPath = path.join(this.rootPath, '.chronex');
            this.log(`Workspace root detected: ${this.rootPath}`);
        } else {
            this.log("No workspace folder found.");
            this.rootPath = null;
            this.rootConfigPath = null;
        }
    }

    private normalizePath(p: string): string {
        return p.replace(/\\/g, '/');
    }

    public getRootPath(): string | null {
        return this.rootPath;
    }

    public async changeRootFolder(): Promise<void> {
        const uris = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select as Root Folder'
        });

        if (uris && uris.length > 0) {
            const newRootPath = uris[0].fsPath;
            this.rootPath = newRootPath;
            const workspaceFolders = vscode.workspace.workspaceFolders;
            if (workspaceFolders && workspaceFolders.length > 0) {
                this.rootConfigPath = path.join(workspaceFolders[0].uri.fsPath, '.chronex');
            } else {
                this.rootConfigPath = path.join(this.rootPath, '.chronex');
            }
            
            this.log(`Root folder changed to: ${this.rootPath}`);
            this.refresh();
        }
    }

    private getRelativePath(absolutePath: string): string {
        if (!this.rootPath) { throw new Error("Workspace root not defined."); }
        return path.relative(this.rootPath, absolutePath);
    }
    
    private getAbsolutePath(relativePath: string): string {
        if (!this.rootPath) { throw new Error("Workspace root not defined."); }
        return path.resolve(this.rootPath, relativePath);
    }
    
    private getConfig(filePath: string): any {
        let mtimeMs: number;
        try {
            mtimeMs = fs.statSync(filePath).mtimeMs;   // файла нет — тот же путь, что раньше давал {}
        } catch {
            this.configCache.delete(filePath);
            return {};
        }
        const cached = this.configCache.get(filePath);
        if (cached && cached.mtimeMs === mtimeMs) {
            return cached.config;
        }
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            const config = JSON.parse(content || '{}');
            this.configCache.set(filePath, { config, mtimeMs });
            return config;
        } catch (error) {
            console.error(`[Chronicle Explorer] Error parsing JSON in ${filePath}:`, error);
            this.configCache.delete(filePath);          // битый файл в кеш не кладём
            return {};
        }
    }

    private saveConfig(filePath: string, configData: any): void {
        const tmpPath = `${filePath}.tmp`;
        try {
            fs.writeFileSync(tmpPath, JSON.stringify(configData, null, 4));
            fs.renameSync(tmpPath, filePath);           // замена одним движением: сбой посреди записи не оставит обрезанный JSON
            const mtimeMs = fs.statSync(filePath).mtimeMs;
            this.configCache.set(filePath, { config: configData, mtimeMs });
            this.log(`Configuration saved to: ${filePath}`);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`ERROR saving config to ${filePath}: ${message}`);
            vscode.window.showErrorMessage(`Failed to save configuration to ${path.basename(filePath)}.`);
        }
    }

    public getAllVisibleUris(): vscode.Uri[] {
        if (!this.rootPath) {
            return [];
        }
        return Array.from(WorkshopProvider.workshopCache).map(p => vscode.Uri.file(p));
    }
    
    public refresh(): void {
        this.log("--- refresh() CALLED ---");
        this.configCache.clear();
        this.log("Cache cleared.");
        
        this.isSearchActive = false;
        this.searchFilter = '';
        this.searchResults.clear();

        this.log("Firing _onDidChangeTreeData to refresh tree structure...");
        this._onDidChangeTreeData.fire();
        
        this.log("Firing _onDidChangeFileDecorations with empty array to refresh ALL decorations...");
        this._onDidChangeFileDecorations.fire([]);
        this.log("--- refresh() FINISHED ---");
    }

    public async getAllDescendantUris(dirPath: string): Promise<vscode.Uri[]> {
        const allUris: vscode.Uri[] = [];
        try {
            const dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
            for (const dirent of dirents) {
                if (dirent.name === '.chronex' || dirent.name === '.chronicles' || dirent.name === '.git' || dirent.name === 'node_modules') {
                    continue;
                }
                const fullPath = path.join(dirPath, dirent.name);
                allUris.push(vscode.Uri.file(fullPath));
                if (dirent.isDirectory()) {
                    allUris.push(...(await this.getAllDescendantUris(fullPath)));
                }
            }
        } catch (error) {
            this.log(`Error reading directory for descendants: ${error}`);
        }
        return allUris;
    }


    public updateDecorationsForUris(uris: vscode.Uri[]): void {
        this.log(`--- CExplorer updateDecorationsForUris() CALLED for ${uris.length} items ---`);        
        this.configCache.clear();
        this.log(`CExplorer Cache cleared.`);        
        this._onDidChangeFileDecorations.fire(uris);
        this.log(`Fired _onDidChangeFileDecorations for ${uris.length} specific URIs.`);
    }



    private findDecorationData(uri: vscode.Uri): { color: string, inherit: boolean } | undefined {
        if (uri.scheme !== 'file') {return undefined;}

        let currentPath = uri.fsPath;
        const root = this.rootPath || '';

        while (currentPath.startsWith(root)) {
            const isDirectory = fs.existsSync(currentPath) && fs.statSync(currentPath).isDirectory();

            if (isDirectory) {
                const configPath = path.join(currentPath, '.chronex');
                if (fs.existsSync(configPath)) {
                    try {
                        const config = this.getConfig(configPath) as ExplorerConfig & { inheritColor?: boolean };
                        if (config.folderColor && currentPath === uri.fsPath) {
                            return { color: config.folderColor, inherit: !!config.inheritColor };
                        }
                        if (config.folderColor && config.inheritColor && currentPath !== uri.fsPath) {
                            return { color: config.folderColor, inherit: true };
                        }
                    } catch (e) { /* ignore */ }
                }
            }

            if (currentPath === root) {break;}
            currentPath = path.dirname(currentPath);
        }
        return undefined;
    }

    getTreeItem(element: FileItem): vscode.TreeItem {
        this.log(`getTreeItem called for: ${element.label}. Final contextValue: ${element.contextValue}`);
        return element;
    }

    private async getRootChildren(): Promise<FileItem[]> {
        if (!this.rootPath) {
            return [];
        }
        const items = await this.getFileSystemItems(this.rootPath, false);
        if (items.length > 0) {
            setTimeout(() => {
                this.updateDecorationsForUris(items.map(item => item.resourceUri));
            }, 150);
        }
        return items;
    }

    public async getChildren(element?: FileItem): Promise<FileItem[]> {
        if (this.isSearchActive) {
            const parentPath = element ? element.resourceUri.fsPath : (this.rootPath || '');
            return this.searchResults.get(parentPath) || [];
        }

        if (!element) {
            return this.getRootChildren();
        }

        if (element && element.contextValue === 'virtualLinkFolder') {
            const originalFilePath = element.id!.substring(6);
            const configDir = path.dirname(originalFilePath);
            const configPath = path.join(configDir, '.chronex');
            const config = this.getConfig(configPath) as ExplorerConfig;
            const originalFileBasename = path.basename(originalFilePath);

            const links = config.linkedFiles?.[originalFileBasename]?.links || [];
            
            return links.map(linkPath => {
                const absolutePath = path.resolve(path.dirname(originalFilePath), linkPath);
                
                try {
                    const stats = fs.statSync(absolutePath);
                    const itemType = stats.isDirectory() ? ChronexItemType.Folder : ChronexItemType.File;
                    const resolvedItem = new FileItem(
                        path.basename(absolutePath), 
                        itemType, 
                        vscode.Uri.file(absolutePath), 
                        `resolved-link-${absolutePath}`,
                        stats
                    );
                    resolvedItem.contextValue = 'resolvedLink';
                    return resolvedItem;

                } catch (e) {
                    const unresolvedItem = new FileItem(path.basename(linkPath), ChronexItemType.File, vscode.Uri.file(absolutePath));
                    unresolvedItem.contextValue = 'unresolvedLink';
                    unresolvedItem.iconPath = new vscode.ThemeIcon('file-symlink-file');
                    unresolvedItem.command = {
                        command: 'chronex.resolveAndOpenFile',
                        title: 'Resolve and Open File',
                        arguments: [originalFilePath, linkPath]
                    };
                    return unresolvedItem;
                }
            });
        }

        if (!this.rootPath) {
            return [];
        }

        if (!element) {
            const items = await this.getFileSystemItems(this.rootPath, false);
            if (items.length > 0) {
                setTimeout(() => {
                    this.updateDecorationsForUris(items.map(item => item.resourceUri));
                }, 150);
            }
            return items;
        }

        if (element.itemType === ChronexItemType.Folder) {
            const items = await this.getFileSystemItems(element.resourceUri.fsPath, false);
            if (items.length > 0) {
                setTimeout(() => {
                    this.updateDecorationsForUris(items.map(item => item.resourceUri));
                }, 150);
            }
            return items;
        }
        
        return [];
    }

    public provideFileDecoration(uri: vscode.Uri): vscode.ProviderResult<vscode.FileDecoration> {
        if (uri.scheme !== 'file') {
            return undefined;
        }

        const isInWorkshop = WorkshopProvider.workshopCache.has(uri.fsPath);
        const folderDecorationData = this.findDecorationData(uri);
        
        let color: vscode.ThemeColor | undefined;
        if (folderDecorationData && folderDecorationData.color) {
            try {
                const stats = fs.statSync(uri.fsPath);
                if (stats.isDirectory() || folderDecorationData.inherit) {
                    color = new vscode.ThemeColor(folderDecorationData.color);
                }
            } catch (e) { /* ignore */ }
        }

        if (isInWorkshop) {
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const tooltip = color ? (isRu ? 'В Мастерской и с цветовой меткой' : 'In Workshop & Colored') : (isRu ? 'В Мастерской' : 'In Workshop');
            return new vscode.FileDecoration('⭐', tooltip, color);
        }
        
        if (color) {
            return new vscode.FileDecoration(undefined, (vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Цветовая метка папки' : 'Colored Folder', color);
        }

        return undefined;
    }


    public async getFileSystemItems(dirPath: string, isWorkshopContext: boolean): Promise<FileItem[]> {
        const localConfigPath = path.join(dirPath, '.chronex');
        const localConfig = this.getConfig(localConfigPath) as ExplorerConfig;
        
        const folderSortMode = localConfig.folderSortMode || SortMode.name;
        const fileSortMode = localConfig.fileSortMode || SortMode.name;
        const linkedFilesConfig = localConfig.linkedFiles || {};

        const rootConfig = this.rootConfigPath ? this.getConfig(this.rootConfigPath) : {};
        const workshopConfig = rootConfig.workshop;

        const dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });

        let items: FileItem[] = []; 
        
        for (const dirent of dirents) {
            if (dirent.name === '.chronex' || dirent.name === '.chronicles') { continue; }
            const fullPath = path.resolve(dirPath, dirent.name);
            try {
                const stats = fs.statSync(fullPath);
                if (!stats.isDirectory() && linkedFilesConfig[dirent.name]) {
                    const fileItem = new FileItem(dirent.name, ChronexItemType.File, vscode.Uri.file(fullPath), undefined, stats, isWorkshopContext);
                    items.push(fileItem);
                    
                    const linkFolder = new FileItem(
                        `${dirent.name}.`,
                        ChronexItemType.Folder,
                        vscode.Uri.file(fullPath),
                        `links-${fullPath}`,
                        stats
                    );
                    linkFolder.contextValue = 'virtualLinkFolder';
                    linkFolder.parentId = fileItem.id; 
                    linkFolder.iconPath = new vscode.ThemeIcon('link');
                    items.push(linkFolder);
                } else {
                    const itemType = stats.isDirectory() ? ChronexItemType.Folder : ChronexItemType.File;
                    let tooltip: string | vscode.MarkdownString | undefined = undefined;
                    if (workshopConfig) {
                        const relativePath = this.getRelativePath(fullPath);
                        const groups = WorkshopProvider.findParentGroupsForPath(relativePath, workshopConfig, []);
                        if (groups.length > 0) {
                            const md = new vscode.MarkdownString();
                            md.supportThemeIcons = true;
                            md.appendMarkdown((vscode.env.language || '').toLowerCase().startsWith('ru') ? `**В Мастерской:**\n` : `**In Workshop:**\n`);
                            groups.forEach(groupName => {
                                md.appendMarkdown(`\n* $(folder-library) ${groupName}`);
                            });
                            tooltip = md;
                        }
                    }
                    items.push(new FileItem(dirent.name, itemType, vscode.Uri.file(fullPath), undefined, stats, isWorkshopContext, tooltip));
                }
            } catch (e) {
                // Ignore inaccessible files
            }
        }
        
        if (this.searchFilter) {
            const lowerCaseFilter = this.searchFilter.toLowerCase();
            items = items.filter(item => item.label.toLowerCase().includes(lowerCaseFilter));
        }

        const sortFn = (itemA: FileItem, itemB: FileItem, mode: SortMode) => {
            if (mode === SortMode.modified) {
                const statA = itemA.stats?.mtimeMs || 0;
                const statB = itemB.stats?.mtimeMs || 0;
                if(statA !== statB) {return statB - statA;}
            }
            return itemA.label.localeCompare(itemB.label, undefined, { numeric: true });
        };
        
        const normalFolders = items.filter(i => i.itemType === 'folder' && i.contextValue !== 'virtualLinkFolder');
        const filesAndLinks = items.filter(i => !(i.itemType === 'folder' && i.contextValue !== 'virtualLinkFolder'));

        normalFolders.sort((a, b) => sortFn(a, b, folderSortMode));
        filesAndLinks.sort((a, b) => sortFn(a, b, fileSortMode));
        
        return [...normalFolders, ...filesAndLinks];
    }

    public async newFile(item?: FileItem): Promise<void> {
        if (!this.rootPath) {
            vscode.window.showErrorMessage('Cannot create file, no workspace folder is open.');
            return;
        }
    
        let targetDir: string;
        if (item?.resourceUri) {
            const stats = await fs.promises.stat(item.resourceUri.fsPath);
            targetDir = stats.isDirectory() ? item.resourceUri.fsPath : path.dirname(item.resourceUri.fsPath);
        } else {
            targetDir = this.rootPath;
        }
    
        const fileName = await vscode.window.showInputBox({
            prompt: 'Enter new file name',
            validateInput: value => {
                if (!value) {
                    return 'File name cannot be empty.';
                }
                if (fs.existsSync(path.join(targetDir, value))) {
                    return `A file or folder with the name '${value}' already exists.`;
                }
                return null;
            }
        });
    
        if (!fileName) {
            return;
        }
    
        const newFilePath = path.join(targetDir, fileName);
        try {
            fs.writeFileSync(newFilePath, '');
            const newFileUri = vscode.Uri.file(newFilePath);
    
            const doc = await vscode.workspace.openTextDocument(newFileUri);
            await vscode.window.showTextDocument(doc);
    
            this.refresh();
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to create file: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    public async newFolder(item?: FileItem): Promise<void> {
        if (!this.rootPath) {
            vscode.window.showErrorMessage('Cannot create folder, no workspace folder is open.');
            return;
        }
    
        let targetDir: string;
        if (item?.resourceUri) {
            const stats = await fs.promises.stat(item.resourceUri.fsPath);
            targetDir = stats.isDirectory() ? item.resourceUri.fsPath : path.dirname(item.resourceUri.fsPath);
        } else {
            targetDir = this.rootPath;
        }
    
        const folderName = await vscode.window.showInputBox({
            prompt: 'Enter new folder name',
            validateInput: value => {
                if (!value) {
                    return 'Folder name cannot be empty.';
                }
                if (fs.existsSync(path.join(targetDir, value))) {
                    return `A file or folder with the name '${value}' already exists.`;
                }
                return null;
            }
        });
    
        if (!folderName) {
            return;
        }
    
        const newFolderPath = path.join(targetDir, folderName);
        try {
            fs.mkdirSync(newFolderPath);
            this.refresh();
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to create folder: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    public async delete(items: FileItem[]): Promise<void> {
        if (!items || items.length === 0) {
            return;
        }

        const activeTrackId = this._trackService.getActiveTrackId();
        const rootTrack = this._trackService.getRootTrack();
        const activeTrack = activeTrackId ? this._trackService.findTrackById(rootTrack, activeTrackId) : null;

        const trackedItems: FileItem[] = [];
        const untrackedItems: FileItem[] = [];

        if (activeTrack) {
            for (const item of items) {
                const relativePath = vscode.workspace.asRelativePath(item.resourceUri.fsPath, false);
                if (activeTrack.files.some(f => f.path === relativePath && f.status === 'present')) {
                    trackedItems.push(item);
                } else {
                    untrackedItems.push(item);
                }
            }
        } else {
            untrackedItems.push(...items);
        }

        const title = `Are you sure you want to delete ${items.length} item(s)?`;
        let detail = '';

        if (trackedItems.length > 0) {
            const fileLabels = trackedItems.map(f => `'${f.label}'`).join(', ');
            detail += `The deletion of ${trackedItems.length} tracked item(s) will be recorded in the history: ${fileLabels}.\n`;
        }
        if (untrackedItems.length > 0) {
            const fileLabels = untrackedItems.map(f => `'${f.label}'`).join(', ');
            detail += `\nWARNING: ${untrackedItems.length} item(s) have no history and will be deleted PERMANENTLY without a trace: ${fileLabels}.`;
        }

        const confirmation = await vscode.window.showWarningMessage(
            title,
            { modal: true, detail: detail.trim() },
            'Delete'
        );

        if (confirmation !== 'Delete') {
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Deleting items...",
            cancellable: false
        }, async (progress) => {
            for (const item of trackedItems) {
                progress.report({ message: `Recording and deleting ${item.label}` });
                try {
                    await this._chronicleService.handleFileDelete(item.resourceUri);
                    await vscode.workspace.fs.delete(item.resourceUri, { recursive: true, useTrash: true });
                } catch (error: any) {
                    vscode.window.showErrorMessage(`Failed to delete tracked item ${item.label}: ${error.message}`);
                }
            }
            for (const item of untrackedItems) {
                progress.report({ message: `Deleting permanently ${item.label}` });
                try {
                    await vscode.workspace.fs.delete(item.resourceUri, { recursive: true, useTrash: true });
                } catch (error: any) {
                    vscode.window.showErrorMessage(`Failed to delete untracked item ${item.label}: ${error.message}`);
                }
            }
        });

        this.refresh();
    }

    public async rename(item: FileItem): Promise<void> {
        if (!item || !item.resourceUri) {
            return;
        }
    
        if (item.itemType === ChronexItemType.Workbench) { 
            vscode.commands.executeCommand('chronex.renameWorkbench', item);
            return;
        }
    
        if (item.itemType !== ChronexItemType.File && item.itemType !== ChronexItemType.Folder) {
            vscode.window.showWarningMessage('This item cannot be renamed here.');
            return;
        }
    
        const oldName = item.label;
        const newName = await vscode.window.showInputBox({
            value: oldName,
            prompt: 'Enter the new name',
            validateInput: value => {
                if (!value || value === oldName) {
                    return 'Please enter a new name.';
                }
                if (fs.existsSync(path.join(path.dirname(item.resourceUri.fsPath), value))) {
                    return `A file or folder with the name '${value}' already exists.`;
                }
                return null;
            }
        });
    
        if (!newName || newName === oldName) {
            return;
        }
        
        const oldUri = item.resourceUri;
        const newUri = vscode.Uri.file(path.join(path.dirname(oldUri.fsPath), newName));
    
        try {
            await fs.promises.rename(oldUri.fsPath, newUri.fsPath);
            await this._chronicleService.handleFileRename(oldUri, newUri);
            this.refresh();
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to rename: ${error instanceof Error ? error.message : String(error)}`);
        }
    }  

    public copy(items: readonly FileItem[]): void {
        this.log("--- 'Copy' operation started ---");
        if (!items || items.length === 0) {
            this.log("WARNING: 'copy' called with no items. Aborting.");
            return;
        }
        this.log(`Received ${items.length} item(s) to copy.`);

        this.clipboardState = {
            items: [...items],
            operation: 'copy'
        };
        this.log("Clipboard state updated. Operation: 'copy'.");

        vscode.commands.executeCommand('setContext', 'chronex.canPaste', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);
        this.log("Context updated: canPaste=true, others=false.");

        vscode.window.setStatusBarMessage(`Copied ${items.length} item(s).`, 3000);
        this.log("--- 'Copy' operation finished ---");
    }

    public cut(items: readonly FileItem[]): void {
        this.log("--- 'Cut' operation started ---");
        if (!items || items.length === 0) {
            this.log("WARNING: 'cut' called with no items. Aborting.");
            return;
        }
        this.log(`Received ${items.length} item(s) to cut.`);

        this.clipboardState = {
            items: [...items],
            operation: 'cut'
        };
        this.log("Clipboard state updated. Operation: 'cut'.");

        vscode.commands.executeCommand('setContext', 'chronex.canPaste', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);
        this.log("Context updated: canPaste=true, others=false.");
        
        vscode.window.setStatusBarMessage(`Cut ${items.length} item(s).`, 3000);
        this.log("--- 'Cut' operation finished ---");
    }

    public handleDrag(source: readonly FileItem[], dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): void | Thenable<void> {
        this.dndService.startDrag(source);
        dataTransfer.set('application/vnd.code.tree.chronex', new vscode.DataTransferItem(source));
    }

    public async handleDrop(target: FileItem | undefined, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
        const sourceItems = this.dndService.getPayload();
        this.dndService.endDrag();

        if (!sourceItems) { return; }

        let destinationDir: string;
        if (target) {
            const targetStats = await vscode.workspace.fs.stat(target.resourceUri);
            destinationDir = targetStats.type === vscode.FileType.Directory
                ? target.resourceUri.fsPath
                : path.dirname(target.resourceUri.fsPath);
        } else {
            if (!this.rootPath) { return; }
            destinationDir = this.rootPath;
        }

        for (const sourceItem of sourceItems) {
            if (!sourceItem.resourceUri) { continue; }

            const sourcePath = sourceItem.resourceUri.fsPath;
            const targetPath = path.join(destinationDir, path.basename(sourcePath));

            if (sourcePath === targetPath) { continue; }

            try {
                await vscode.workspace.fs.rename(sourceItem.resourceUri, vscode.Uri.file(targetPath), { overwrite: false });
            } catch (error: any) {
                vscode.window.showErrorMessage(`Failed to move '${sourceItem.label}': ${error.message}`);
            }
        }

        this.refresh();
    }

    public clearClipboard(): void {
        this.clipboardState = null;
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);
    }

    private getUniquePath(destinationPath: string): string {
        if (!fs.existsSync(destinationPath)) {
            return destinationPath;
        }

        const dir = path.dirname(destinationPath);
        const ext = path.extname(destinationPath);
        const baseName = path.basename(destinationPath, ext);
        let counter = 1;

        let newPath = path.join(dir, `${baseName} (${counter})${ext}`);
        while (fs.existsSync(newPath)) {
            counter++;
            newPath = path.join(dir, `${baseName} (${counter})${ext}`);
        }
        return newPath;
    }

    public async paste(target?: FileItem): Promise<void> { 
        this.log(`--- 'Paste' operation started ---`);
        if (target) {
            this.log(`Target: '${target.label}'`);
        } else {
            this.log(`Target: root`);
        }

        if (!this.clipboardState) {
            this.log("ERROR: 'paste' called but clipboardState is null. Aborting.");
            return;
        }

        const { items: sourceItems, operation } = this.clipboardState;

        if (operation !== 'copy' && operation !== 'cut') {
            this.log("INFO: Generic 'paste' called with special clipboard content. Aborting.");
            vscode.window.showWarningMessage("The item in the clipboard requires a specific paste command (e.g., 'Paste in Workshop' or 'Paste Workbench').");
            return;
        }
        
        const isTargetAWorkbench = target?.itemType === ChronexItemType.Workbench;
        const isTargetAFileSystemFolder = target?.itemType === ChronexItemType.Folder && !target.isWorkshopItem;
        const isTargetWorkshopRoot = !target; 

        if (isTargetAFileSystemFolder) {
            await this.pasteToFilesystem(target, sourceItems, operation);
        } else if (isTargetAWorkbench || isTargetWorkshopRoot) {
            this._workshopProvider.pasteToWorkshop(target, sourceItems, operation);
        } else {
            vscode.window.showWarningMessage("You can only paste into a folder or a 'Workshop' group.");
        }

        this.clearClipboard();
        this.refresh();
        this._workshopProvider.refresh(); 

        if (target && (isTargetAWorkbench || isTargetWorkshopRoot)) {
            setTimeout(() => {
                this.treeView?.reveal(target, { select: false, focus: false, expand: true });
            }, 150);
        }
        this.log("--- 'Paste' operation finished ---");
    }



    private async pasteToFilesystem(target: FileItem, sources: readonly FileItem[], operation: 'copy' | 'cut'): Promise<void> {
        this.log(`[pasteToFilesystem] Target: ${target.resourceUri.fsPath}`);
        for (const source of sources) {
            if (source.itemType !== ChronexItemType.File && source.itemType !== ChronexItemType.Folder) {
                this.log(`[pasteToFilesystem] SKIPPING non-file/folder item: '${source.label}'`);
                continue;
            }
            
            let destPath = path.join(target.resourceUri.fsPath, source.label);
            
            if (fs.existsSync(destPath)) {
                const choice = await vscode.window.showWarningMessage(
                    `A file named '${source.label}' already exists in the destination folder.`,
                    { modal: true },
                    'Replace',
                    'Rename'
                );

                if (choice === 'Replace') {
                } else if (choice === 'Rename') {
                    destPath = this.getUniquePath(destPath);
                } else {
                    this.log(`[pasteToFilesystem] User cancelled paste for '${source.label}'.`);
                    continue;
                }
            }

            this.log(`[pasteToFilesystem] Operation: '${operation}', Source: '${source.label}', Destination: '${destPath}'`);
            
            try {
                if (operation === 'cut') {
                    if (fs.existsSync(source.resourceUri.fsPath)) {
                        fs.renameSync(source.resourceUri.fsPath, destPath);
                    }
                } else { 
                    this.copyRecursively(source.resourceUri.fsPath, destPath);
                }
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                this.log(`[pasteToFilesystem] ERROR: ${message}`);
                vscode.window.showErrorMessage(`Failed to paste '${source.label}': ${message}`);
            }
        }
    }

    private copyRecursively(src: string, dest: string): void {
        const stats = fs.statSync(src);
        const isDirectory = stats.isDirectory();

        if (isDirectory) {
            fs.mkdirSync(dest, { recursive: true });
            fs.readdirSync(src).forEach(child => {
                this.copyRecursively(path.join(src, child), path.join(dest, child));
            });
        } else {
            fs.copyFileSync(src, dest);
        }
    }

    public async copyPath(item: FileItem): Promise<void> {
        if (item && item.resourceUri) {
            await vscode.env.clipboard.writeText(item.resourceUri.fsPath);
            vscode.window.showInformationMessage('Path copied to clipboard.');
        }
    }
    
    public async copyRelativePath(item: FileItem): Promise<void> {
        if (item && item.resourceUri && this.rootPath) {
            const relativePath = path.relative(this.rootPath, item.resourceUri.fsPath);
            await vscode.env.clipboard.writeText(relativePath);
            vscode.window.showInformationMessage('Relative path copied to clipboard.');
        }
    }
    
    public async revealInOS(item: FileItem): Promise<void> {
        if (item && item.resourceUri) {
            try {
                await vscode.commands.executeCommand('revealFileInOS', item.resourceUri);
            } catch (error) {
                vscode.window.showErrorMessage(`Could not reveal file in OS explorer: ${error}`);
            }
        }
    }

    public openWith(item: FileItem): void {
        if (item?.resourceUri) {
            vscode.commands.executeCommand('vscode.openWith', item.resourceUri, '');
        }
    }
    
    public async openToSide(item: FileItem): Promise<void> {
        this.log(`'openToSide' called for: ${item?.label}`);
        if (item?.resourceUri instanceof vscode.Uri) {
            try {
                await vscode.commands.executeCommand('vscode.open', item.resourceUri, { viewColumn: vscode.ViewColumn.Beside });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.log(`ERROR in 'openToSide': ${message}`);
                vscode.window.showErrorMessage(`Failed to execute 'Open to Side': ${message}`);
            }
        } else {
            vscode.window.showErrorMessage("Cannot execute 'Open to Side': Invalid item selected.");
        }
    }

    public toggleFolderSort(item: FileItem): void {
        if (!item || item.itemType !== ChronexItemType.Folder) {
            vscode.window.showWarningMessage("Sort can only be toggled on a folder.");
            return;
        }
        
        const dirPath = item.resourceUri.fsPath;
        const configPath = path.join(dirPath, '.chronex');
        
        const config = this.getConfig(configPath);

        const currentSort = config.folderSortMode || SortMode.name;
        config.folderSortMode = currentSort === SortMode.name ? SortMode.modified : SortMode.name;
        
        this.saveConfig(configPath, config);
        this._onDidChangeTreeData.fire(); 
    }

    public toggleFileSort(item: FileItem): void {
        if (!item || item.itemType !== ChronexItemType.Folder) {
            vscode.window.showWarningMessage("Sort can only be toggled on a folder.");
            return;
        }

        const dirPath = item.resourceUri.fsPath;
        const configPath = path.join(dirPath, '.chronex');
        
        const config = this.getConfig(configPath);

        const currentSort = config.fileSortMode || SortMode.name;
        config.fileSortMode = currentSort === SortMode.name ? SortMode.modified : SortMode.name;

        this.saveConfig(configPath, config);
        this._onDidChangeTreeData.fire();
    }
    
    public setTreeView(treeView: vscode.TreeView<FileItem>): void {
        this.treeView = treeView;
    }

    public async revealInDefaultExplorer(item: FileItem): Promise<void> {
        if (item && item.resourceUri) {
            try {
                await vscode.commands.executeCommand('revealInExplorer', item.resourceUri);
            } catch (error) {
                vscode.window.showErrorMessage(`Could not reveal file in default explorer: ${error}`);
            }
        }
    }

    getParent(element: FileItem): vscode.ProviderResult<FileItem> {
        const parentPath = path.dirname(element.resourceUri.fsPath);

        if (parentPath === this.rootPath) {
            return undefined;
        }

        try {
            const stats = fs.statSync(parentPath);
            return new FileItem(
                path.basename(parentPath),
                ChronexItemType.Folder,
                vscode.Uri.file(parentPath),
                parentPath,
                stats,
                false
            );
        } catch (error) {
            return undefined;
        }
    }

    public revealInCExplorer(item: FileItem): void {
        if (!this.treeView || !item || !item.resourceUri) {
            vscode.window.showErrorMessage('Cannot reveal item: Invalid item provided.');
            return;
        }

        const canonicalItem = new FileItem(
            path.basename(item.resourceUri.fsPath),
            ChronexItemType.File,
            item.resourceUri,
            item.resourceUri.fsPath
        );

        const revealAction = () => {
            if (this.treeView) {
                this.treeView.reveal(canonicalItem, { select: true, focus: true, expand: true })
                    .then(undefined, (err: Error) => {
                        vscode.window.showErrorMessage(`Could not reveal item in Chronicle Explorer: ${err.message}. Please try again.`);
                    });
            }
        };

        if (this.isSearchActive) {
            this.refresh();
            setTimeout(revealAction, 300);
        } else {
            revealAction();
        }
    }

    private async performRecursiveSearch(): Promise<void> {
        this.searchResults.clear();
        if (!this.rootPath || !this.searchFilter) {
            return;
        }

        const workspaceConfig = vscode.workspace.getConfiguration('chronex', vscode.Uri.file(this.rootPath));
        const excludePatterns = workspaceConfig.get<string[]>('search.exclude') || [];
        const lowerCaseFilter = this.searchFilter.toLowerCase();
        
        const matches = new Set<string>();

        const recursiveWalk = async (dir: string) => {
            if (micromatch.isMatch(this.normalizePath(dir), excludePatterns, { dot: true })) {
                return;
            }

            const dirents = await fs.promises.readdir(dir, { withFileTypes: true });

            for (const dirent of dirents) {
                const fullPath = path.join(dir, dirent.name);

                if (micromatch.isMatch(this.normalizePath(fullPath), excludePatterns, { dot: true })) {
                    continue;
                }

                if (dirent.isDirectory()) {
                    await recursiveWalk(fullPath);
                }
                
                if (dirent.name.toLowerCase().includes(lowerCaseFilter)) {
                    matches.add(fullPath);
                    let parent = path.dirname(fullPath);
                    while (parent.startsWith(this.rootPath!)) {
                        matches.add(parent);
                        if (parent === this.rootPath) {break;}
                        parent = path.dirname(parent);
                    }
                }
            }
        };

        await recursiveWalk(this.rootPath);

        const allItems: { [path: string]: FileItem } = {};
        for (const itemPath of matches) {
            try {
                const stats = fs.statSync(itemPath);
                allItems[itemPath] = new FileItem(
                    path.basename(itemPath),
                    stats.isDirectory() ? ChronexItemType.Folder : ChronexItemType.File,
                    vscode.Uri.file(itemPath)
                );
            } catch (e) { /* ignore */ }
        }
        
        for (const itemPath of matches) {
            const parentPath = path.dirname(itemPath);
            if (matches.has(parentPath) || parentPath === this.rootPath) {
                if (!this.searchResults.has(parentPath)) {
                    this.searchResults.set(parentPath, []);
                }
                if(allItems[itemPath]) {
                    this.searchResults.get(parentPath)!.push(allItems[itemPath]);
                }
            }
        }
    }    

    public findInExplorer(): void {
        const inputBox = vscode.window.createInputBox();
        inputBox.placeholder = (vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Поиск по имени (Esc — сброс)' : 'Search by name (Esc for reset)';
        inputBox.value = this.searchFilter;

        inputBox.onDidChangeValue(text => {
            if (this.searchDebounceTimer) {
                clearTimeout(this.searchDebounceTimer);
            }

            if (!text) {
                this.refresh();
                return;
            }

            this.searchDebounceTimer = setTimeout(async () => {
                this.searchFilter = text;
                this.isSearchActive = true;
                
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Window,
                    title: (vscode.env.language || '').toLowerCase().startsWith('ru') ? "Проводник Chronex: Поиск..." : "Chronicle Explorer: Searching...",
                    cancellable: false
                }, async (progress) => {
                    await this.performRecursiveSearch();
                });
                
                this._onDidChangeTreeData.fire();
            }, 300);
        });

        inputBox.onDidHide(() => {
            if (this.searchDebounceTimer) {
                clearTimeout(this.searchDebounceTimer);
            }
            inputBox.dispose();
        });
        
        inputBox.show();
    }
    
    public async collectLinks(item: FileItem): Promise<void> {
        if (!item.resourceUri) { return; }

        const links = this.findFileLinks(item.resourceUri.fsPath);
        if (links.length === 0) {
            vscode.window.showInformationMessage("No local imports found to collect links.");
            return;
        }

        if (item.contextValue?.includes('file')) {
            const dirPath = path.dirname(item.resourceUri.fsPath);
            const configPath = path.join(dirPath, '.chronex');
            const config = this.getConfig(configPath) as ExplorerConfig; 

            if (!config.linkedFiles) {
                config.linkedFiles = {};
            }
            const fileRelativePath = path.basename(item.resourceUri.fsPath);
            config.linkedFiles[fileRelativePath] = { links };
            this.saveConfig(configPath, config);
        }
        
        this.refresh();
    }
    
    public async resolveAndOpenFile(originalFilePath: string, unresolvedLink: string): Promise<void> {
        const baseDir = path.dirname(originalFilePath);
        const targetPath = path.resolve(baseDir, unresolvedLink);
        const targetDir = path.dirname(targetPath);
        const targetBaseName = path.basename(targetPath);

        try {
            const dirents = await fs.promises.readdir(targetDir);
            let foundFile: string | null = null;

            for (const dirent of dirents) {
                if (path.parse(dirent).name === targetBaseName) {
                    foundFile = dirent;
                    break;
                }
            }

            if (foundFile) {
                const fullFoundPath = path.join(targetDir, foundFile);
                const newLinkPath = path.relative(baseDir, fullFoundPath).replace(/\\/g, '/');

                const configDir = path.dirname(originalFilePath);
                const configPath = path.join(configDir, '.chronex');
                const config = this.getConfig(configPath) as ExplorerConfig; 
                const originalFileBasename = path.basename(originalFilePath);
                
                const links = config.linkedFiles?.[originalFileBasename]?.links;
                if (links) {
                    const index = links.indexOf(unresolvedLink);
                    if (index > -1) {
                        links[index] = newLinkPath;
                        this.saveConfig(configPath, config);
                    }
                }
                
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fullFoundPath));
                this.refresh();

            } else {
                vscode.window.showErrorMessage(`Could not resolve file for: ${unresolvedLink}`);
            }

        } catch (error) {
            vscode.window.showErrorMessage(`Error resolving path: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    
    private async findItemById(id: string | undefined, element?: FileItem): Promise<FileItem | null> {
        if (!id) {
            return null;
        }

        const children = await this.getChildren(element);

        for (const child of children) {
            if (child.id === id) {
                return child;
            }
        }

        for (const child of children) {
            if (child.collapsibleState !== vscode.TreeItemCollapsibleState.None) {
                const found = await this.findItemById(id, child);
                if (found) {
                    return found;
                }
            }
        }

        return null;
    }
    
    public async removeLinks(item: FileItem): Promise<void> {
        if (!item.id?.startsWith('links-')) {return;}
        
        const parentId = item.parentId;
        const parentItem = await this.findItemById(parentId); 

        if (!parentItem) {
            return;
        }

        if(parentItem.itemType !== ChronexItemType.WorkshopLink) { 
            const originalFilePath = item.id.substring(6);
            const dirPath = path.dirname(originalFilePath);
            const configPath = path.join(dirPath, '.chronex');
            const config = this.getConfig(configPath) as ExplorerConfig;
            const fileRelativePath = path.basename(originalFilePath);
        
            if (config.linkedFiles?.[fileRelativePath]) {
                delete config.linkedFiles[fileRelativePath];
                this.saveConfig(configPath, config);
            }
        }

        this.refresh();
    }
    
    private findFileLinks(filePath: string): string[] {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            const fileDir = path.dirname(filePath);
            const foundLinks = new Set<string>();
            const importRegex = /(?:import|from|require|@import|#include)\s*(?:[^\s"']*\s*from\s*)?["'](\.{1,2}\/[^"']+)["']/g;
            
            let match;
            while ((match = importRegex.exec(content)) !== null) {
                const relativePath = match[1];
                const absolutePath = path.resolve(fileDir, relativePath);
                
                if (fs.existsSync(absolutePath) || fs.existsSync(absolutePath + '.js') || fs.existsSync(absolutePath + '.ts')) {
                    foundLinks.add(relativePath);
                }
            }
            return Array.from(foundLinks);

        } catch (error) {
            console.error(`[Chronicle Explorer] Error reading file for links: ${filePath}`, error);
            return [];
        }
    }


}