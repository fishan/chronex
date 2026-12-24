// src/providers/WorkshopProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { FileItem, ChronexItemType, SortMode, DndPayloadItem, WorkshopNote } from '../models/FileItem';
import { ChronexFileExplorerProvider } from './ChronexFileExplorerProvider';
import { DndService } from '../services/DndService';
import { IconService } from '../services/IconService';
import { NotesEditorViewProvider } from './NotesEditorViewProvider';
import { TrackService } from '../services/TrackService';
import { resolveSafeWorkspacePath, resolveSafeWorkshopNotePath } from '../utils';

interface WorkshopLink {
    type: 'link';
    id: string;
    path: string;
    showLinks?: boolean;
}

export interface Workbench {
    type: 'workbench';
    id: string;
    name: string;
    createdAt?: number;
    description?: string;
    trackId?: string;
    trackName?: string;
    color?: string;
    inheritColor?: boolean;
    groups: Workbench[];
    content: (WorkshopLink | WorkshopNote)[];
}

interface WorkshopConfig {
    workshop: Workbench;
}


export class WorkshopProvider implements vscode.TreeDataProvider<FileItem> {
    private chronexExplorerProvider?: ChronexFileExplorerProvider;
    private trackService?: TrackService;
    private _onDidChangeTreeData: vscode.EventEmitter<FileItem | undefined | null | void> = new vscode.EventEmitter<FileItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<FileItem | undefined | null | void> = this._onDidChangeTreeData.event;
    private _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[]>();
    readonly onDidChangeFileDecorations: vscode.Event<vscode.Uri | vscode.Uri[]> = this._onDidChangeFileDecorations.event;
    
    private rootPath: string | null = null;
    public rootConfigPath: string | null = null;
    private configCache: Map<string, { config: any; mtimeMs: number }> = new Map();
    public static workshopCache: Set<string> = new Set();

    private clipboardState: { items: FileItem[], operation: 'copyGroup' | 'cutGroup' | 'copyWorkshopItem' | 'cutWorkshopItem' } | null = null;
    public readonly dropMimeTypes = ['application/vnd.code.tree.chronex'];
    public readonly dragMimeTypes = ['application/vnd.code.tree.chronex'];
    private outputChannel: vscode.OutputChannel;
    private treeView?: vscode.TreeView<FileItem>;
    private dndService: DndService;
    private searchFilter: string = '';
    private isSearchActive: boolean = false;
    private searchResults: Map<string, FileItem[]> = new Map();
    private searchDebounceTimer?: NodeJS.Timeout;

    private log(message: string): void {
        const timestamp = new Date().toLocaleTimeString();
        this.outputChannel.appendLine(`[${timestamp}] ${message}`);
    }

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel("Workshop Logs");
        this.log("WorkshopProvider constructor called.");
        this.dndService = DndService.getInstance();

        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (workspaceFolders && workspaceFolders.length > 0) {
            this.rootPath = workspaceFolders[0].uri.fsPath;
            this.rootConfigPath = path.join(this.rootPath, '.chronex');
            this.log(`Workspace root detected: ${this.rootPath}`);
            this.loadWorkshopCache();
        } else {
            this.log("No workspace folder found.");
            this.rootPath = null;
            this.rootConfigPath = null;
        }
    }

    public setTreeView(treeView: vscode.TreeView<FileItem>): void {
        this.treeView = treeView;
    }

    public setChronexExplorerProvider(provider: ChronexFileExplorerProvider): void {
        this.chronexExplorerProvider = provider;
    }

    public setTrackService(trackService: TrackService): void {
        this.trackService = trackService;
    }

    private generateUniqueId(): string {
        return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    }

    private loadWorkshopCache(): void {
        WorkshopProvider.workshopCache.clear();
        if (!this.rootConfigPath) { return; }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = config.workshop;
        if (!workshopRoot) { return; }

        const recursiveWalker = (node: Workbench) => {
            (node.content || []).forEach(item => {
                let itemPath: string | undefined;
                if (item.type === 'note') {
                    itemPath = (item as WorkshopNote).filePath;
                } else if (item.type === 'link') {
                    itemPath = (item as WorkshopLink).path;
                }
                if (!itemPath || typeof itemPath !== 'string' || !this.rootPath) { return; }
                const safe = item.type === 'note'
                    ? resolveSafeWorkshopNotePath(this.rootPath, itemPath)
                    : resolveSafeWorkspacePath(this.rootPath, itemPath);
                if (!safe) { return; }
                WorkshopProvider.workshopCache.add(safe.absPath);
            });
            (node.groups || []).forEach(recursiveWalker);
        };
        recursiveWalker(workshopRoot);
    }

    private getOrCreateWorkshopRoot(config: any, forWrite: boolean = false): Workbench | null { 
        if (config.workshop) { 
            return config.workshop;
        }    
        if (forWrite) {
            this.log("Workshop section not found. Creating it in the config object...");
            const newWorkshopRoot: Workbench = { 
                type: 'workbench',
                id: this.generateUniqueId(),
                name: 'Workshop', 
                groups: [],
                content: []
            };
            config.workshop = newWorkshopRoot;
            return newWorkshopRoot;
        }    
        return null;
    }

    public handleDrag(source: readonly FileItem[], dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): void | Thenable<void> {
        this.dndService.startDrag(source);
        dataTransfer.set('application/vnd.code.tree.chronex', new vscode.DataTransferItem(source));
    }

    public async handleDrop(target: FileItem | undefined, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
        const sourceItems = this.dndService.getPayload();
        this.dndService.endDrag();

        if (!sourceItems || !this.rootConfigPath) { return; }

        const config = this.getConfig(this.rootConfigPath);
        let workshopRoot = this.getOrCreateWorkshopRoot(config, true);
        if (!workshopRoot) { return; }

        const targetGroupNode = this.getTargetGroup(target, workshopRoot);
        if (!targetGroupNode) { return; }

        let modified = false;

        for (const sourceItem of sourceItems) {
            if (!sourceItem.id) {continue;}

            if (sourceItem.itemType === ChronexItemType.Workbench) {
                const { item: groupToMove, parent: oldParent } = this.findWorkbenchAndParent(sourceItem.id, workshopRoot) || {};
                if (groupToMove && oldParent && targetGroupNode.id !== groupToMove.id) {
                    oldParent.groups = oldParent.groups.filter(sg => sg.id !== groupToMove.id);
                    if (!targetGroupNode.groups) { targetGroupNode.groups = []; }
                    targetGroupNode.groups.push(groupToMove);
                    modified = true;
                }
            } 
            else if (sourceItem.itemType === ChronexItemType.WorkshopLink || sourceItem.itemType === ChronexItemType.Note) {
                const { item: itemToMove, parent: oldParent } = this.findContentItemAndParent(sourceItem.id, workshopRoot) || {};
                if (itemToMove && oldParent) {
                    const alreadyExists = (targetGroupNode.content || []).some(c => c.id === itemToMove.id);
                    if (!alreadyExists) {
                        oldParent.content = oldParent.content.filter(c => c.id !== itemToMove.id);
                        if (!targetGroupNode.content) { targetGroupNode.content = []; }
                        targetGroupNode.content.push(itemToMove);
                        modified = true;
                    }
                }
            } 
            else if (sourceItem.resourceUri && (sourceItem.itemType === ChronexItemType.File || sourceItem.itemType === ChronexItemType.Folder)) {
                if (!targetGroupNode.content) { targetGroupNode.content = []; }
                const relativePath = this.getRelativePath(sourceItem.resourceUri.fsPath);
                
                const newLink: WorkshopLink = {
                    type: 'link',
                    id: this.generateUniqueId(),
                    path: relativePath
                };
                targetGroupNode.content.push(newLink);
                modified = true;
            }
        }

        if (modified) {
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            if (this.chronexExplorerProvider) {
                this.chronexExplorerProvider.refresh();
            }
        }
    }

    private findContentItemAndParent(itemId: string, node: Workbench): { item: WorkshopLink | WorkshopNote; parent: Workbench } | null {
        for (const contentItem of (node.content || [])) {
            if (contentItem.id === itemId) {
                return { item: contentItem, parent: node };
            }
        }
        for (const subgroup of (node.groups || [])) {
            const found = this.findContentItemAndParent(itemId, subgroup);
            if (found) { return found; }
        }
        return null;
    }

    private ensureWorkshopStructure(config: any): Workbench {
        if (config.workshop && config.workshop.id && config.workshop.type === 'group') {
            return config.workshop;
        }
        
        config.workshop = {
            type: 'group',
            id: Date.now().toString(), 
            name: 'Workshop',
            groups: [],
            content: []
        };
        
        return config.workshop;
    }

    private getRelativePath(absolutePath: string): string {
        if (!this.rootPath) { throw new Error("Workspace root not defined."); }
        return path.relative(this.rootPath, absolutePath);
    }
    
    public getAbsolutePath(relativePath: string): string {
        if (!this.rootPath) { throw new Error("Workspace root not defined."); }
        return path.resolve(this.rootPath, relativePath);
    }
    
    public getConfig(filePath: string): any {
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
            console.error(`[WorkshopProvider] Error parsing JSON in ${filePath}:`, error);
            this.configCache.delete(filePath);          // битый файл в кеш не кладём
            return {};
        }
    }

    public saveConfig(filePath: string, configData: any): void {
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

    public getAllDescendantUrisForWorkbench(startNode: Workbench): vscode.Uri[] {
        const uris: vscode.Uri[] = [];
        
        const recursiveCollect = (node: Workbench) => {
            uris.push(vscode.Uri.from({ scheme: 'chronex-workshop', path: `/${node.id}` }));
            
            (node.content || []).forEach(item => {
                const itemPath = item.type === 'link' ? item.path : (item.type === 'note' ? (item as WorkshopNote).filePath : undefined);
                if (!itemPath || typeof itemPath !== 'string') { return; }
                uris.push(vscode.Uri.from({ 
                    scheme: 'chronex-workshop-link', 
                    authority: item.id, 
                    path: `/${path.basename(itemPath)}` 
                }));
            });

            (node.groups || []).forEach(recursiveCollect);
        };

        recursiveCollect(startNode);
        return uris;
    }

    public updateDecorationsForUris(uris: vscode.Uri[]): void {
        this.log(`--- updateDecorationsForUris() CALLED for ${uris.length} items ---`);
        this.configCache.clear();
        this.log(`Config cache cleared.`);        
        this._onDidChangeFileDecorations.fire(uris);
        this.log(`Fired _onDidChangeFileDecorations for ${uris.length} specific URIs.`);
    }

    public refresh(): void {
        this.configCache.clear();
        this.loadWorkshopCache();

        this.isSearchActive = false;
        this.searchFilter = '';
        this.searchResults.clear();
        if (this.searchDebounceTimer) {
            clearTimeout(this.searchDebounceTimer);
        }

        this._onDidChangeTreeData.fire();
        this._onDidChangeFileDecorations.fire([]); 
    }

    public clearClipboard(): void {
        this.clipboardState = null;
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);
    }
    
    public getAllVisibleUris(): vscode.Uri[] {
        if (!this.rootPath) {
            return [];
        }
        return Array.from(WorkshopProvider.workshopCache).map(p => vscode.Uri.file(p));
    }

    
    getTreeItem(element: FileItem): vscode.TreeItem {
        this.log(`getTreeItem called for: ${element.label}. Final contextValue: ${element.contextValue}`);
        return element;
    }

    public async getChildren(element?: FileItem): Promise<FileItem[]> {

        if (this.isSearchActive) {
            const config = this.getConfig(this.rootConfigPath!);
            const rootId = this.getOrCreateWorkshopRoot(config, false)?.id;
            const parentId = element ? element.id : rootId;
            if (!parentId) {return [];}
            return this.searchResults.get(parentId) || [];
        }

        if (!this.rootConfigPath) { return []; }

        let config = this.getConfig(this.rootConfigPath);
        let configModifiedByMigration = false;
        
        const migrateNode = (node: Workbench) => {
            if (node.content) {
                node.content.forEach(item => {
                    if (item.type === 'link' && !item.id) {
                        item.id = this.generateUniqueId();
                        configModifiedByMigration = true;
                    }
                });
            }
            (node.groups || []).forEach(migrateNode);
        };

        if (config.workshop) {
            migrateNode(config.workshop);
        }
        if (configModifiedByMigration) {
            this.saveConfig(this.rootConfigPath, config);
        }
        
        if (!element) {
            const workshopRoot = this.getOrCreateWorkshopRoot(config, false); 
            if (workshopRoot && workshopRoot.id) {
                return this.getWorkbenchChildren(workshopRoot.id);
            }
            return [];
        }
        
        if (element.itemType === ChronexItemType.WorkshopRoot || element.itemType === ChronexItemType.Workbench) {
            return this.getWorkbenchChildren(element.id);
        }

        if (element.itemType === ChronexItemType.WorkshopLink && element.stats?.isDirectory() && this.chronexExplorerProvider) {
            const linkData = this.findLinkById(element.id!);
            if (linkData && this.rootPath) {
                const safeDir = resolveSafeWorkspacePath(this.rootPath, linkData.path);
                if (safeDir) {
                    return this.chronexExplorerProvider.getFileSystemItems(safeDir.absPath, true);
                }
            }
        }
        return [];
    }

    private findParentOfContentItem(itemId: string, node: Workbench): Workbench | null {
        if ((node.content || []).some(c => c.id === itemId)) {
            return node;
        }
        for (const subgroup of (node.groups || [])) {
            const found = this.findParentOfContentItem(itemId, subgroup);
            if (found) { return found; }
        }
        return null;
    }

    private findWorkbenchAndParent(workbenchId: string, node: Workbench): { item: Workbench; parent: Workbench } | null {
        for (const subgroup of (node.groups || [])) {
            if (subgroup.id === workbenchId) {
                return { item: subgroup, parent: node };
            }
            const found = this.findWorkbenchAndParent(workbenchId, subgroup);
            if (found) { return found; }
        }
        return null;
    }

    
    public findNodeInWorkshop(id: string, node: Workbench): Workbench | null {
        if (node.id === id) {
            return node;
        }
        for (const group of (node.groups || [])) {
            const found = this.findNodeInWorkshop(id, group);
            if (found) {
                return found;
            }
        }
        return null;
    }

    private findParentWorkbenchForPath(relativePath: string, node: Workbench): Workbench | null {
        if ((node.content || []).some(item => {
            const itemPath = item.type === 'link' ? item.path : (item.type === 'note' ? (item as WorkshopNote).filePath : undefined);
            if (!itemPath || typeof itemPath !== 'string') { return false; }
            return this.normalizePath(itemPath) === this.normalizePath(relativePath);
        })) {
            return node; 
        }

        for (const subgroup of (node.groups || [])) {
            const found = this.findParentWorkbenchForPath(relativePath, subgroup);
            if (found) {
                return found; 
            }
        }

        return null;
    }

    private findParentOfWorkbench(workbenchId: string, node: Workbench): Workbench | null {
        for (const group of (node.groups || [])) {
            if (group.id === workbenchId) {
                return node;
            }
            const found = this.findParentOfWorkbench(workbenchId, group);
            if (found) {return found;}
        }
        return null;
    }

    public findInheritedColorForWorkshopFile(fileUri: vscode.Uri): { color: string, source: string } | undefined {
        if (!this.rootConfigPath || !this.rootPath) {return undefined;}
        const config = this.getConfig(this.rootConfigPath);
        if (!config.workshop) {return undefined;}

        const relativePath = path.relative(this.rootPath, fileUri.fsPath);

        const findColor = (node: Workbench): { color: string, source: string } | undefined => {
            for (const group of (node.groups || [])) {
                const found = findColor(group);
                if (found) {return found;}
            }

            if (node.color && node.inheritColor) {
                const hasFile = (node.content || []).some(item => {
                    const itemPath = item.type === 'link' ? item.path : (item.type === 'note' ? (item as WorkshopNote).filePath : undefined);
                    if (!itemPath || typeof itemPath !== 'string') { return false; }
                    return this.normalizePath(itemPath) === this.normalizePath(relativePath);
                });
                
                if (hasFile) {
                    return { color: node.color, source: node.name };
                }
            }
            return undefined;
        };

        return findColor(config.workshop);
    }

    public provideFileDecoration(uri: vscode.Uri): vscode.ProviderResult<vscode.FileDecoration> {
        if (!this.rootConfigPath) { return undefined; }
        const config = this.getConfig(this.rootConfigPath);
        if (!config.workshop) { return undefined; }

        if (uri.scheme === 'chronex-workshop') {
            const workbenchId = uri.path.substring(1);
            const workbenchNode = this.findNodeInWorkshop(workbenchId, config.workshop);
            if (workbenchNode && workbenchNode.color) {
                return { 
                    tooltip: `Colored Workbench: ${workbenchNode.name}`, 
                    color: new vscode.ThemeColor(workbenchNode.color) 
                };
            }
        }

        if (uri.scheme === 'chronex-workshop-link') {
            const itemId = uri.authority;
            const parent = this.findParentOfContentItem(itemId, config.workshop);
            if (parent && parent.color && parent.inheritColor) {
                return {
                    tooltip: `Color from Workbench: ${parent.name}`,
                    color: new vscode.ThemeColor(parent.color)
                };
            }
            return new vscode.FileDecoration('⭐', 'In Workshop');
        }

        return undefined;
    }

    public getAllDescendantsForWorkbench(startNode: Workbench): Workbench[] {
        let descendants: Workbench[] = [];
        (startNode.groups || []).forEach(group => {
            descendants.push(group);
            descendants.push(...this.getAllDescendantsForWorkbench(group));
        });
        return descendants;
    }
   

    private extractCreatedAt(id?: string, explicit?: number): number | undefined {
        if (typeof explicit === 'number' && explicit > 0) {
            return explicit;
        }
        if (!id) { return undefined; }
        const prefix = id.split('-')[0];
        const parsed = parseInt(prefix, 10);
        if (!isNaN(parsed) && parsed > 1000000000000 && parsed < 9999999999999) {
            return parsed;
        }
        return undefined;
    }

    private parseChecklistStats(markdownText: string): { total: number; checked: number; unchecked: number; items: Array<{ text: string; checked: boolean }> } {
        const lines = markdownText.split(/\r?\n/);
        const items: Array<{ text: string; checked: boolean }> = [];
        let checked = 0;
        let unchecked = 0;
        for (const line of lines) {
            const mChecked = line.match(/^\s*-\s*\[x\]\s*(.*)$/i);
            if (mChecked) {
                checked++;
                items.push({ text: mChecked[1].trim(), checked: true });
                continue;
            }
            const mUnchecked = line.match(/^\s*-\s*\[\s\]\s*(.*)$/);
            if (mUnchecked) {
                unchecked++;
                items.push({ text: mUnchecked[1].trim(), checked: false });
            }
        }
        return { total: checked + unchecked, checked, unchecked, items };
    }

    private buildWorkbenchDescription(group: Workbench): string {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const filesCount = (group.content || []).filter(c => c.type === 'link').length;
        const notesCount = (group.content || []).filter(c => c.type === 'note').length;
        const subGroupsCount = (group.groups || []).length;
        const parts: string[] = [];
        if (filesCount > 0) {
            parts.push(isRu ? `${filesCount} ф.` : `${filesCount} file${filesCount === 1 ? '' : 's'}`);
        }
        if (notesCount > 0) {
            parts.push(isRu ? `${notesCount} зам.` : `${notesCount} note${notesCount === 1 ? '' : 's'}`);
        }
        if (subGroupsCount > 0) {
            parts.push(isRu ? `${subGroupsCount} вл.` : `${subGroupsCount} sub`);
        }
        return parts.join(' · ');
    }

    private buildWorkbenchTooltip(group: Workbench): vscode.MarkdownString {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const md = new vscode.MarkdownString();
        md.supportThemeIcons = true;

        md.appendMarkdown(`$(tools) **${group.name}**\n\n`);
        if (group.description) {
            md.appendMarkdown(`*${group.description}*\n\n`);
        }

        const createdAt = this.extractCreatedAt(group.id, group.createdAt);
        if (createdAt) {
            md.appendMarkdown(isRu
                ? `📅 **Создан:** ${new Date(createdAt).toLocaleString()}\n\n`
                : `📅 **Created:** ${new Date(createdAt).toLocaleString()}\n\n`);
        }

        let trackLabel = group.trackName;
        if (!trackLabel && group.trackId && this.trackService) {
            trackLabel = this.trackService.findTrackById(this.trackService.getRootTrack(), group.trackId)?.name || group.trackId;
        }
        if (trackLabel) {
            md.appendMarkdown(isRu
                ? `$(git-branch) **Трек:** \`${trackLabel}\`\n\n`
                : `$(git-branch) **Track:** \`${trackLabel}\`\n\n`);
        }

        const links = (group.content || []).filter((c): c is WorkshopLink => c.type === 'link');
        const notes = (group.content || []).filter((c): c is WorkshopNote => c.type === 'note');
        const subGroups = group.groups || [];

        let latestMtime = 0;
        let totalCheckboxes = 0;
        let checkedCheckboxes = 0;

        for (const l of links) {
            try {
                const safeL = this.rootPath ? resolveSafeWorkspacePath(this.rootPath, l.path) : null;
                if (!safeL) { continue; }
                const st = fs.statSync(safeL.absPath);
                if (st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; }
            } catch {
                // ignore missing file
            }
        }

        for (const n of notes) {
            try {
                const safeN = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, n.filePath) : null;
                if (!safeN) { continue; }
                const st = fs.statSync(safeN.absPath);
                if (st.mtimeMs > latestMtime) { latestMtime = st.mtimeMs; }
                const txt = fs.readFileSync(safeN.absPath, 'utf8');
                const stats = this.parseChecklistStats(txt);
                totalCheckboxes += stats.total;
                checkedCheckboxes += stats.checked;
            } catch {
                // ignore missing note
            }
        }

        if (latestMtime > 0) {
            md.appendMarkdown(isRu
                ? `🕒 **Последнее изменение:** ${new Date(latestMtime).toLocaleString()}\n\n`
                : `🕒 **Last modified:** ${new Date(latestMtime).toLocaleString()}\n\n`);
        }

        md.appendMarkdown(isRu
            ? `📊 **Состав:** Файлов: **${links.length}** · Заметок: **${notes.length}** · Подверстаков: **${subGroups.length}**\n\n`
            : `📊 **Contents:** Files: **${links.length}** · Notes: **${notes.length}** · Sub-workbenches: **${subGroups.length}**\n\n`);

        if (totalCheckboxes > 0) {
            const pct = Math.round((checkedCheckboxes / totalCheckboxes) * 100);
            md.appendMarkdown(isRu
                ? `☑️ **Чеклист заметок:** выполнено **${checkedCheckboxes}** из **${totalCheckboxes}** (${pct}%)\n\n`
                : `☑️ **Notes checklist:** **${checkedCheckboxes}** of **${totalCheckboxes}** done (${pct}%)\n\n`);
        }

        const previewLines: string[] = [];
        for (const n of notes.slice(0, 4)) {
            previewLines.push(`- $(notebook) ${n.title}`);
        }
        for (const l of links.slice(0, 5)) {
            previewLines.push(`- $(file) \`${l.path.replace(/\\/g, '/')}\``);
        }
        if (previewLines.length > 0) {
            md.appendMarkdown(`---\n` + previewLines.join('\n'));
            const remaining = (notes.length + links.length) - previewLines.length;
            if (remaining > 0) {
                md.appendMarkdown(isRu ? `\n- *...и ещё ${remaining}*` : `\n- *...and ${remaining} more*`);
            }
        }

        return md;
    }

    private buildNoteTooltip(note: WorkshopNote, stats?: fs.Stats): vscode.MarkdownString {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const md = new vscode.MarkdownString('', true);
        md.supportThemeIcons = true;
        // Security: never trust untrusted Markdown note content in tooltips (blocks all command: URI bypasses)
        md.isTrusted = false;

        const safeNote = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, note.filePath) : null;
        const absPath = safeNote ? safeNote.absPath : null;
        const safeTitle = String(note.title || '').replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
        md.appendMarkdown(`$(notebook) **${safeTitle}**\n\n`);

        const createdAt = this.extractCreatedAt(note.id);
        if (createdAt) {
            md.appendMarkdown(isRu
                ? `📅 **Создана:** ${new Date(createdAt).toLocaleString()}\n\n`
                : `📅 **Created:** ${new Date(createdAt).toLocaleString()}\n\n`);
        }
        if (stats) {
            md.appendMarkdown(isRu
                ? `🕒 **Изменена:** ${new Date(stats.mtimeMs).toLocaleString()}\n\n`
                : `🕒 **Updated:** ${new Date(stats.mtimeMs).toLocaleString()}\n\n`);
        }

        try {
            if (absPath && fs.existsSync(absPath)) {
                const text = fs.readFileSync(absPath, 'utf8');
                const cl = this.parseChecklistStats(text);
                if (cl.total > 0) {
                    const pct = Math.round((cl.checked / cl.total) * 100);
                    md.appendMarkdown(isRu
                        ? `☑️ **Задачи:** ${cl.checked} / ${cl.total} (${pct}%)\n\n`
                        : `☑️ **Checklist:** ${cl.checked} / ${cl.total} (${pct}%)\n\n`);
                }
                const lines = text.split(/\r?\n/);
                const maxLines = 100;
                const previewLines = lines.slice(0, maxLines);
                // Strip any command: URI links from untrusted note markdown before rendering in a tooltip
                let previewBody = previewLines.join('\n').replace(/\]\(\s*command:/gi, '](blocked-command:');
                if (lines.length > maxLines) {
                    const remaining = lines.length - maxLines;
                    previewBody += isRu
                        ? `\n\n*...и ещё ${remaining} строк*`
                        : `\n\n*...and ${remaining} more lines*`;
                }
                if (previewBody.trim().length > 0) {
                    md.appendMarkdown(`---\n\n${previewBody}\n\n`);
                }
                md.appendMarkdown(`---\n💡 *${isRu ? 'Колёсико мыши — прокрутка' : 'Mouse wheel — scroll'}*`);
            }
        } catch {
            // ignore preview error
        }

        return md;
    }

    private buildLinkTooltip(link: WorkshopLink, stats?: fs.Stats): vscode.MarkdownString {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const md = new vscode.MarkdownString('', true);
        md.supportThemeIcons = true;
        md.isTrusted = false;
        const normPath = link.path.replace(/\\/g, '/');
        const safeBase = path.basename(link.path).replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
        md.appendMarkdown(`$(file) **${safeBase}**\n\n`);
        md.appendMarkdown(isRu
            ? `📂 **Путь в проекте:** \`${normPath}\`\n\n`
            : `📂 **Project path:** \`${normPath}\`\n\n`);
        if (stats) {
            const sizeKb = (stats.size / 1024).toFixed(1);
            md.appendMarkdown(isRu
                ? `🕒 **Изменён:** ${new Date(stats.mtimeMs).toLocaleString()} · **Размер:** ${sizeKb} КБ`
                : `🕒 **Modified:** ${new Date(stats.mtimeMs).toLocaleString()} · **Size:** ${sizeKb} KB`);
        } else {
            md.appendMarkdown(isRu
                ? `⚠️ *Файл отсутствует в текущем треке или на диске*`
                : `⚠️ *File is not present in the current track or on disk*`);
        }
        return md;
    }

    public getWorkbenchChildren(groupId: string | undefined): FileItem[] {
        if (!this.rootConfigPath || !groupId) { return []; }
        
        const config = this.getConfig(this.rootConfigPath);
        if (!config.workshop) { return []; }
        const parentNode = this.findNodeInWorkshop(groupId, config.workshop);
        if (!parentNode) { return []; }

        const groups = (parentNode.groups || []).map(group => {
            const wbItem = new FileItem(
                group.name, ChronexItemType.Workbench,
                vscode.Uri.from({ scheme: 'chronex-workshop', path: `/${group.id}` }),
                group.id, undefined, true,
                this.buildWorkbenchTooltip(group)
            );
            wbItem.description = this.buildWorkbenchDescription(group);
            return wbItem;
        });

        const contentItems = (parentNode.content || []).map(item => {
            if ((item as any).type === 'track-link') {
                const trackItem = item as any;
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const label = trackItem.aliasName || trackItem.trackName || trackItem.trackId;
                const virtualUri = vscode.Uri.from({
                    scheme: 'chronex-chronicle',
                    authority: trackItem.trackId,
                    path: `/${trackItem.trackName || trackItem.trackId}`
                });
                const treeItem = new FileItem(label, ChronexItemType.WorkshopLink, virtualUri, trackItem.id, undefined, true);
                treeItem.description = isRu ? '[Трек]' : '[Track]';
                treeItem.iconPath = new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.blue'));
                treeItem.contextValue = 'workshop-track-link';
                treeItem.tooltip = isRu
                    ? `Трек: ${trackItem.trackName || trackItem.trackId}\nID: ${trackItem.trackId}`
                    : `Track: ${trackItem.trackName || trackItem.trackId}\nID: ${trackItem.trackId}`;
                treeItem.command = {
                    command: 'chronex.track.switchTrack',
                    title: isRu ? 'Переключиться на трек' : 'Switch Track',
                    arguments: [trackItem.trackId]
                };
                return treeItem;
            }

            const itemPath = item.type === 'link' ? item.path : (item as WorkshopNote).filePath;
            const safeItem = this.rootPath ? resolveSafeWorkspacePath(this.rootPath, itemPath) : null;
            const realAbsolutePath = safeItem ? safeItem.absPath : null;
            const basename = path.basename(itemPath || item.id);
            
            const virtualUri = vscode.Uri.from({
                scheme: 'chronex-workshop-link',
                authority: item.id, 
                path: `/${basename}`
            });

            const itemType = item.type === 'link' ? ChronexItemType.WorkshopLink : ChronexItemType.Note;
            const label = item.type === 'link' ? basename : (item as WorkshopNote).title;
            
            try {
                if (!realAbsolutePath) {
                    throw new Error('Blocked workshop link outside workspace root or UNC network path.');
                }
                const stats = fs.statSync(realAbsolutePath);
                const tooltip = item.type === 'link'
                    ? this.buildLinkTooltip(item as WorkshopLink, stats)
                    : this.buildNoteTooltip(item as WorkshopNote, stats);
                const treeItem = new FileItem(label, itemType, virtualUri, item.id, stats, true, tooltip);
                if (itemType === ChronexItemType.Note) {
                    treeItem.command = { 
                        command: 'chronex.notes.openInWorkshopEditor', 
                        title: "Open in Side Editor", 
                        arguments: [{
                            id: item.id,
                            label: label,
                            itemType: ChronexItemType.Note
                        }] 
                    };
                } else {
                    treeItem.command = { 
                        command: 'chronex.workshop.openFile', 
                        title: "Open", 
                        arguments: [item.id] 
                    };
                }
                return treeItem;
            } catch (error) {
                const tooltip = item.type === 'link'
                    ? this.buildLinkTooltip(item as WorkshopLink, undefined)
                    : this.buildNoteTooltip(item as WorkshopNote, undefined);
                return new FileItem(`${label} [not found]`, itemType, virtualUri, item.id, undefined, true, tooltip);
            }
        });

        return [...groups, ...contentItems];
    }

    public findLinkById(linkId: string): { path: string } | null {
        if (!this.rootConfigPath) {return null;}
        const config = this.getConfig(this.rootConfigPath);
        if (!config.workshop) {return null;}

        const find = (node: Workbench): { path: string } | null => {
            for (const item of (node.content || [])) {
                if (item.id === linkId) {
                    return { path: item.type === 'link' ? item.path : (item as WorkshopNote).filePath };
                }
            }
            for (const group of (node.groups || [])) {
                const found = find(group);
                if (found) {return found;}
            }
            return null;
        };
        return find(config.workshop);
    }

    private findAllOccurrencesByPath(relativePath: string, node: Workbench, occurrences: WorkshopLink[] = []): WorkshopLink[] {
        (node.content || []).forEach(item => {
            if (item.type === 'link' && item.path === relativePath) {
                occurrences.push(item);
            }
        });
        (node.groups || []).forEach(subgroup => this.findAllOccurrencesByPath(relativePath, subgroup, occurrences));
        return occurrences;
    }

    private removeItemsByPath(relativePath: string, node: Workbench): boolean {
        let wasModified = false;
        const initialContentLength = (node.content || []).length;
        
        node.content = (node.content || []).filter(item => {
            if (item.type === 'note') {return true;}
            return item.path !== relativePath;
        });

        if (node.content.length !== initialContentLength) {
            wasModified = true;
        }
        for (const subgroup of (node.groups || [])) {
            if (this.removeItemsByPath(relativePath, subgroup)) {
                wasModified = true;
            }
        }
        return wasModified;
    }

    public async createWorkbench(parentItem?: FileItem): Promise<void> { 
        const groupName = await vscode.window.showInputBox({ prompt: 'Enter new workbench name' });
        if (!groupName) {
            return;
        }

        if (!this.rootConfigPath) { return; }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true);
        if (!workshopRoot) {
            vscode.window.showErrorMessage("FATAL: Could not access the 'workshop' root object.");
            return;
        }

        let targetParentNode: Workbench | null = null;

        if (parentItem && parentItem.id) {
            let foundNode = this.findNodeInWorkshop(parentItem.id, workshopRoot);

            if (!foundNode && parentItem.id.startsWith('workbench-')) {
                const originalId = parentItem.id.substring('workbench-'.length);
                foundNode = this.findNodeInWorkshop(originalId, workshopRoot);
            }
            
            if (foundNode) {
                targetParentNode = foundNode;
            }
        }
        
        if (!targetParentNode) {
            targetParentNode = workshopRoot;
        }

        const activeTrackId = this.trackService?.getActiveTrackId() || undefined;
        const activeTrackName = activeTrackId && this.trackService
            ? this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId)?.name
            : undefined;

        const newGroup: Workbench = { 
            type: 'workbench',
            id: this.generateUniqueId(),
            name: groupName,
            createdAt: Date.now(),
            trackId: activeTrackId,
            trackName: activeTrackName,
            groups: [],
            content: []
        };

        if (!targetParentNode.groups) {
            targetParentNode.groups = [];
        }

        targetParentNode.groups.push(newGroup);

        this.saveConfig(this.rootConfigPath, config);
        this.refresh();

        const parentToReveal = parentItem || new FileItem("Workshop", ChronexItemType.WorkshopRoot, vscode.Uri.file(this.rootConfigPath!), workshopRoot.id); 
        if (this.treeView) {
            setTimeout(() => {
                this.treeView?.reveal(parentToReveal, { select: false, focus: false, expand: true });
            }, 150);
        }
    }

    public async renameWorkbench(item: FileItem): Promise<void> {
        if (!this.rootConfigPath || item.itemType !== ChronexItemType.Workbench || !item.id) {
            return;
        }
        const newName = await vscode.window.showInputBox({ value: item.label, prompt: 'Enter new workbench name' });
        if (!newName || newName === item.label) {
            return;
        }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = config.workshop; 
        if (!workshopRoot) {
            return;
        }
        
        const nodeToRename = this.findNodeInWorkshop(item.id, workshopRoot); 

        if (nodeToRename) {
            nodeToRename.name = newName;
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
        }
    }

    private findLinkAndParent(relativePath: string, node: Workbench): { link: WorkshopLink, parent: Workbench } | null {
        for (const item of (node.content || [])) {
            if (item.type === 'link' && item.path === relativePath) {
                return { link: item, parent: node };
            }
        }
        for (const subgroup of (node.groups || [])) {
            const found = this.findLinkAndParent(relativePath, subgroup);
            if (found) {
                return found;
            }
        }
        return null;
    }

    /**
     * Центральный метод для добавления/удаления URI из Workshop.
     * Принимает плоский список URI и обрабатывает каждый из них.
     * Если URI уже есть в Workshop, он будет удален. Если нет - добавлен в корень.
     * @param uris Массив URI файлов и папок для обработки.
     */
    public async addUrisToWorkshop(uris: readonly vscode.Uri[]): Promise<void> {
        this.log(`--- [addUrisToWorkshop] START --- Received ${uris.length} URIs to process.`);
        if (!this.rootConfigPath) {
            this.log("[addUrisToWorkshop] ABORT: rootConfigPath is not set.");
            return;
        }

        const config = this.getConfig(this.rootConfigPath);
        let configModified = false;

        for (const uri of uris) {
            const relativePath = this.getRelativePath(uri.fsPath);
            this.log(`[addUrisToWorkshop] Processing URI: ${uri.fsPath} (relative: ${relativePath})`);

            let workshopRoot = this.getOrCreateWorkshopRoot(config, false);
            const occurrences = workshopRoot ? this.findAllOccurrencesByPath(relativePath, workshopRoot) : [];
            this.log(`[addUrisToWorkshop] Found ${occurrences.length} occurrences for '${relativePath}' in Workshop.`);

            if (occurrences.length > 0 && workshopRoot) {
                this.log(`[addUrisToWorkshop] Item exists. Removing all occurrences of '${relativePath}'.`);
                if (this.removeItemsByPath(relativePath, workshopRoot)) {
                    configModified = true;
                    this.log(`[addUrisToWorkshop] Successfully marked for removal.`);
                }
            } else {
                this.log(`[addUrisToWorkshop] Item does not exist. Adding '${relativePath}' to Workshop root.`);
                workshopRoot = this.getOrCreateWorkshopRoot(config, true);
                if (!workshopRoot) {
                    this.log("[addUrisToWorkshop] CRITICAL: Failed to get or create workshop root for writing.");
                    continue; 
                }
                
                if (!workshopRoot.content) { workshopRoot.content = []; }

                const newLink: WorkshopLink = {
                    type: 'link',
                    id: this.generateUniqueId(),
                    path: relativePath
                };

                workshopRoot.content.push(newLink);
                configModified = true;
                this.log(`[addUrisToWorkshop] Successfully added new link: ${JSON.stringify(newLink)}`);
            }
        }
        
        if (configModified) {
            this.log("[addUrisToWorkshop] Config was modified. Saving and refreshing views...");
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            this.chronexExplorerProvider?.refresh();
        } else {
            this.log("[addUrisToWorkshop] No changes made to the config. Nothing to save.");
        }
        this.log("--- [addUrisToWorkshop] END ---");
    }



    /**
     * Обработчик для команды "Add to Workshop" из проводника Chronex.
     * Собирает URI выбранных элементов и, если выбрана папка, ее прямого содержимого.
     * @param items Элементы, выбранные в проводнике Chronex.
     */
    public async addToWorkshop(items: readonly FileItem[]): Promise<void> {
        this.log(`--- [addToWorkshop] START --- Received ${items.length} items from Chronex Explorer.`);
        const urisToProcess: vscode.Uri[] = [];
        const ignoredNames = new Set(['.git', '.vscode', '.chronicles', '.chronex', 'node_modules']);
        
        for (const item of items) {
            if (!item.resourceUri || ignoredNames.has(item.label)) {
                this.log(`[addToWorkshop] Skipping item: ${item.label}`);
                continue;
            }
            
            this.log(`[addToWorkshop] Adding item URI to list: ${item.resourceUri.fsPath}`);
            urisToProcess.push(item.resourceUri);
            
            if (item.itemType === ChronexItemType.Folder && this.chronexExplorerProvider) {
                this.log(`[addToWorkshop] Item '${item.label}' is a folder. Getting its children...`);
                try {
                    const children = await this.chronexExplorerProvider.getChildren(item);
                    this.log(`[addToWorkshop] Found ${children.length} children for folder '${item.label}'.`);
                    for (const child of children) {
                        if (child.resourceUri && !ignoredNames.has(child.label) && child.contextValue !== 'virtualLinkFolder') {
                            this.log(`[addToWorkshop] Adding child URI to list: ${child.resourceUri.fsPath}`);
                            urisToProcess.push(child.resourceUri);
                        }
                    }
                } catch(e) {
                    this.log(`[addToWorkshop] ERROR getting children for ${item.label}: ${e}`);
                }
            }
        }
        
        const uniqueUris = Array.from(new Set(urisToProcess.map(u => u.toString()))).map(s => vscode.Uri.parse(s));
        this.log(`[addToWorkshop] Total unique URIs to process: ${uniqueUris.length}. Handing off to addUrisToWorkshop.`);
        
        if (uniqueUris.length > 0) {
            await this.addUrisToWorkshop(uniqueUris);
        }
        this.log(`--- [addToWorkshop] END ---`);
    }
    
    public async removeFromWorkshop(item: FileItem): Promise<void> {
        if (!this.rootConfigPath || !item.id || (item.itemType !== ChronexItemType.WorkshopLink && item.itemType !== ChronexItemType.Note)) {
            return;
        }
        
        const confirm = await vscode.window.showWarningMessage(
            `Are you sure you want to remove '${item.label}' from the Workshop?`,
            { modal: true },
            'Remove'
        );

        if (confirm !== 'Remove') {
            return;
        }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = config.workshop;
        if (!workshopRoot) { return; }

        const sourceInfo = this.findContentItemAndParent(item.id, workshopRoot);
        
        if (sourceInfo) {
            sourceInfo.parent.content = sourceInfo.parent.content.filter(c => c.id !== item.id);
            
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            if (this.chronexExplorerProvider) {
                this.chronexExplorerProvider.refresh();
            }
        }
    }


    public async deleteWorkbench(item: FileItem): Promise<void> { 
        if (!this.rootConfigPath || item.itemType !== ChronexItemType.Workbench || !item.id) { 
            return;
        }
        
        const confirm = await vscode.window.showWarningMessage(`Are you sure you want to delete the workbench "${item.label}"?`, { modal: true }, 'Delete'); 
        if (confirm !== 'Delete') {
            return;
        }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = config.workshop; 
        if (!workshopRoot) {
            return;
        }

        const findParentAndDelete = (targetId: string, node: Workbench): boolean => { 
            if (!node.groups) {
                node.groups = [];
            }
            const index = node.groups.findIndex(sg => sg.id === targetId);
            if (index !== -1) {
                node.groups.splice(index, 1);
                return true;
            }
            for (const subgroup of node.groups) {
                if (findParentAndDelete(targetId, subgroup)) {
                    return true;
                }
            }
            return false;
        };

        if (findParentAndDelete(item.id, workshopRoot)) {
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
        }
    }

    public copyWorkbench(item: FileItem): void {
        if (item.itemType !== ChronexItemType.Workbench) { return; }
        this.clipboardState = { items: [item], operation: 'copyGroup' };

        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);

        vscode.window.setStatusBarMessage(`Workbench '${item.label}' copied.`, 3000);
    }

    public cutWorkbench(item: FileItem): void {
        this.clipboardState = { items: [item], operation: 'cutGroup' };

        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', false);

        vscode.window.setStatusBarMessage(`Workbench '${item.label}' cut.`, 3000);
    }

    public copyWorkshopItem(selection: FileItem | readonly FileItem[]): void {
        const items = Array.isArray(selection) ? selection : [selection];

        if (items.length === 0) {
            return;
        }
        if (!items.every(item => item.isWorkshopItem)) {
            vscode.window.showWarningMessage('This command only works with items from "Workshop".');
            return;
        }

        this.clipboardState = {
            items: [...items],
            operation: 'copyWorkshopItem'
        };
        
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);

        vscode.window.setStatusBarMessage(`Copied ${items.length} workshop item(s).`, 3000);
    }

    public cutWorkshopItem(selection: FileItem | readonly FileItem[]): void {
        const items = Array.isArray(selection) ? selection : [selection];

        if (items.length === 0) {
            return;
        }
        if (!items.every(item => item.isWorkshopItem)) {
            vscode.window.showWarningMessage('This command only works with items from "Workshop".');
            return;
        }
        
        const config = this.getConfig(this.rootConfigPath!);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (items.some(item => item.id === workshopRoot?.id)) {
            vscode.window.showWarningMessage('The root "Workshop" group cannot be cut.');
            return;
        }

        this.clipboardState = {
            items: [...items],
            operation: 'cutWorkshopItem'
        };

        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkshopItem', true);
        vscode.commands.executeCommand('setContext', 'chronex.canPaste', false);
        vscode.commands.executeCommand('setContext', 'chronex.canPasteWorkbench', false);
        
        vscode.window.setStatusBarMessage(`Cut ${items.length} workshop item(s).`, 3000);
    }



    public async pasteWorkbench(targetItem?: FileItem): Promise<void> {
        this.log("--- 'Paste Workbench' operation started ---"); 
    
        if (!this.clipboardState || (this.clipboardState.operation !== 'copyGroup' && this.clipboardState.operation !== 'cutGroup')) {
            this.log("ERROR: Paste workbench called, but clipboard state is invalid."); 
            vscode.window.showErrorMessage("Clipboard does not contain a workbench to paste.");
            return;
        }
        if (!this.rootConfigPath) { return; }
    
        const { items: sourceItems, operation } = this.clipboardState;
        const sourceItem = sourceItems[0];
        const sourceId = sourceItem.id!;
    
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true); 
        if (!workshopRoot) { return; }
    
        const targetGroupNode = this.getTargetGroup(targetItem, workshopRoot); 
        if (!targetGroupNode) {
            vscode.window.showWarningMessage("Workbenches can only be pasted into other workbenches or the Workshop root."); 
            this.log("ERROR: Invalid paste target.");
            return;
        }
        const targetId = targetGroupNode.id;
    
        const sourceGroupNode = this.findNodeInWorkshop(sourceId, workshopRoot); 
        if (!sourceGroupNode) {
            vscode.window.showErrorMessage("Could not find the source workbench to paste. It might have been deleted."); 
            this.log(`ERROR: Could not find source workbench with ID: ${sourceId}`); 
            this.clearClipboard();
            return;
        }
    
        if (sourceId === targetId) {
            vscode.window.showWarningMessage("Cannot paste a workbench into itself."); 
            this.log("ERROR: Attempted to paste workbench into itself."); 
            return;
        }
    
        const descendantCheck = this.findNodeInWorkshop(targetId, sourceGroupNode); 
        if (descendantCheck) {
            vscode.window.showWarningMessage("Cannot paste a workbench into one of its own subgroups."); 
            this.log("ERROR: Attempted to paste workbench into a descendant."); 
            return;
        }
    
        let configModified = false;
    
        if (operation === 'cutGroup') {
            const findParentAndDelete = (currentId: string, node: Workbench): boolean => { 
                const index = (node.groups || []).findIndex(sg => sg.id === currentId);
                if (index !== -1) {
                    node.groups.splice(index, 1);
                    return true;
                }
                for (const subgroup of (node.groups || [])) {
                    if (findParentAndDelete(currentId, subgroup)) {
                        return true;
                    }
                }
                return false;
            };
            if (findParentAndDelete(sourceId, workshopRoot)) {
                this.log(`Removed source workbench '${sourceGroupNode.name}' from its original location.`); 
                configModified = true;
            }
        }
    
        const groupToPaste = operation === 'copyGroup'
            ? this.regenerateGroupIds(JSON.parse(JSON.stringify(sourceGroupNode)))
            : sourceGroupNode;
    
        if (!targetGroupNode.groups) {
            targetGroupNode.groups = [];
        }
        targetGroupNode.groups.push(groupToPaste);
        this.log(`Pasted workbench '${groupToPaste.name}' into '${targetGroupNode.name}'.`); 
        configModified = true;
    
        if (configModified) {
            this.saveConfig(this.rootConfigPath, config);
        }
        
        this.clipboardState = null;
        vscode.commands.executeCommand('setContext', 'chronex.canPasteGroup', false);
        this.log("Clipboard state for group paste cleared.");
    
        this.refresh();
        this.log("--- 'Paste Workbench' operation finished ---");

        const targetToReveal = targetItem || new FileItem("Workshop", ChronexItemType.WorkshopRoot, vscode.Uri.file(this.rootConfigPath!), workshopRoot.id); 
        if (this.treeView) {
            setTimeout(() => {
                this.treeView?.reveal(targetToReveal, { select: false, focus: false, expand: true });
            }, 150);
        }
    }

    public async pasteWorkshopItem(targetItem?: FileItem): Promise<void> {
        if (!this.clipboardState || (this.clipboardState.operation !== 'copyWorkshopItem' && this.clipboardState.operation !== 'cutWorkshopItem')) {
            return;
        }
        if (!this.rootConfigPath) { return; }
    
        const { items: sourceItems, operation } = this.clipboardState;
    
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        const targetGroupNode = this.getTargetGroup(targetItem, workshopRoot)!;
        
        let configModified = false;
    
        for (const sourceItem of sourceItems) {
            if (!sourceItem.id) {continue;}

            const sourceInfo = this.findContentItemAndParent(sourceItem.id, workshopRoot);
            if (!sourceInfo) {continue;}

            let itemToPaste: WorkshopLink | WorkshopNote = sourceInfo.item;

            if (operation === 'cutWorkshopItem') {
                sourceInfo.parent.content = sourceInfo.parent.content.filter(c => c.id !== sourceItem.id);
            }
            else if (operation === 'copyWorkshopItem') {
                if(itemToPaste.type === 'note') {continue;}

                itemToPaste = JSON.parse(JSON.stringify(itemToPaste));
                itemToPaste.id = this.generateUniqueId();
            }

            if (!targetGroupNode.content) { targetGroupNode.content = []; }
            const alreadyExists = targetGroupNode.content.some(c => c.id === itemToPaste.id);
            if (!alreadyExists) {
                targetGroupNode.content.push(itemToPaste);
                configModified = true;
            }
        }
    
        if (configModified) {
            this.saveConfig(this.rootConfigPath, config);
        }
        
        this.clearClipboard();
        this.refresh();
        this.chronexExplorerProvider?.refresh();
    }

    public pasteToWorkshop(target: FileItem | undefined, sources: readonly FileItem[], operation: 'copy' | 'cut'): void {
        if (!this.rootConfigPath) { return; }
    
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        const targetGroup = this.getTargetGroup(target, workshopRoot)!;
        
        let configModified = false;
    
        for (const source of sources) {
            if (operation === 'cut' && source.isWorkshopItem && source.id) {
                const sourceInfo = this.findContentItemAndParent(source.id, workshopRoot);
                if(sourceInfo){
                    sourceInfo.parent.content = sourceInfo.parent.content.filter(c => c.id !== source.id);
                    if (!targetGroup.content) { targetGroup.content = []; }
                    targetGroup.content.push(sourceInfo.item);
                    configModified = true;
                }
            } 
            else if (source.resourceUri) {
                const relativePath = this.getRelativePath(source.resourceUri.fsPath);
                
                const alreadyExists = (targetGroup.content || []).some(c => c.type === 'link' && this.normalizePath(c.path) === this.normalizePath(relativePath));

                if (!alreadyExists) {
                    if (!targetGroup.content) { targetGroup.content = []; }
                    const newLink: WorkshopLink = {
                        type: 'link',
                        id: this.generateUniqueId(),
                        path: relativePath
                    };
                    targetGroup.content.push(newLink);
                    configModified = true;
                }
            }
        }
    
        if (configModified) {
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            this.chronexExplorerProvider?.refresh();
        }
    }

    private getTargetGroup(target: FileItem | undefined, root: Workbench): Workbench | null {
        if (!target) {
            return root;
        }
        if (target.itemType === ChronexItemType.WorkshopRoot) {
            return root;
        }
        if (target.itemType === ChronexItemType.Workbench && target.id) {
            return this.findNodeInWorkshop(target.id, root);
        }
        return null;
    }

    private findParentOf(item: FileItem, node: Workbench): Workbench | null {
        if ((node.content || []).some(c => {
            if (item.itemType === ChronexItemType.Note && c.type === 'note') {
                return c.id === item.id;
            }
            if (item.itemType === ChronexItemType.WorkshopLink && c.type === 'link' && item.resourceUri) {
                const realPath = item.resourceUri.path;
                const relativePath = this.getRelativePath(realPath);
                return this.normalizePath(c.path) === this.normalizePath(relativePath);
            }
            return false;
        })) {
            return node;
        }

        if ((node.groups || []).some(sg => sg.id === item.id && item.itemType === ChronexItemType.Workbench)) {
            return node;
        }

        for (const subgroup of (node.groups || [])) {
            const parent = this.findParentOf(item, subgroup);
            if (parent) {
                return parent;
            }
        }
        return null;
    }

    private regenerateGroupIds(group: Workbench): Workbench { 
        group.id = this.generateUniqueId();
        (group.groups || []).forEach(subgroup => this.regenerateGroupIds(subgroup));
        return group;
    }

    public static findParentGroupsForPath(relativePath: string, node: Workbench, foundGroups: string[] = []): string[] {
        const normalizedPath = path.normalize(relativePath).replace(/\\/g, '/');
        if (node.content && node.content.some(item => item.type === 'link' && path.normalize(item.path).replace(/\\/g, '/') === normalizedPath)) {
            foundGroups.push(node.name);
        }
        if (node.groups) {
            for (const subgroup of node.groups) {
                WorkshopProvider.findParentGroupsForPath(relativePath, subgroup, foundGroups);
            }
        }
        return foundGroups;
    }

    private normalizePath(p: string): string {
        return p.replace(/\\/g, '/');
    }

    getParent(element: FileItem): vscode.ProviderResult<FileItem> {
        if (!this.rootConfigPath) {return undefined;}
        
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = config.workshop;
        if (!workshopRoot) {return undefined;}

        const parentGroup = this.findParentOf(element, workshopRoot);

        if (parentGroup) {
            if (parentGroup.id === workshopRoot.id) {
                 return new FileItem(
                    workshopRoot.name || "Workshop",
                    ChronexItemType.WorkshopRoot,
                    vscode.Uri.file(this.rootConfigPath),
                    workshopRoot.id,
                    undefined,
                    true
                );
            }
            return new FileItem(
                parentGroup.name,
                ChronexItemType.Workbench,
                vscode.Uri.file(path.join(this.rootConfigPath, '#', parentGroup.id)),
                parentGroup.id,
                undefined,
                true
            );
        }
        return undefined;
    }
    
    public async collectLinks(item: FileItem): Promise<void> {
        if (!item.resourceUri || item.itemType !== ChronexItemType.WorkshopLink) { return; }

        // const links = this.findFileLinks(item.resourceUri.fsPath);
        // if (links.length === 0) {
        //     vscode.window.showInformationMessage("No local imports found to collect links.");
        //     return;
        // }

        const configPath = this.rootConfigPath!;
        const config = this.getConfig(configPath) as WorkshopConfig;
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true);
        if (!workshopRoot) {return;}
        
        const linkObject = this.findLinkObject(item.id!, workshopRoot);
        if(linkObject) {
            linkObject.showLinks = true;
            this.saveConfig(configPath, config);
        }
        
        this.refresh();
    }
    
    private findLinkObject(linkId: string, node: Workbench): WorkshopLink | null {
        const relativePath = linkId.split('-link-')[1];
        if (!relativePath) {return null;}

        for (const item of (node.content || [])) {
            if (item.type === 'link' && this.normalizePath(item.path) === this.normalizePath(relativePath)) {
                return item;
            }
        }
        for (const group of (node.groups || [])) {
            const found = this.findLinkObject(linkId, group);
            if (found) {return found;}
        }
        return null;
    }

    public async addNote(context?: FileItem): Promise<void> {
        if (!this.rootPath) { return; }

        const noteTitle = await vscode.window.showInputBox({
            prompt: "Enter a title for the new note",
            placeHolder: "My awesome note"
        });

        if (!noteTitle) { return; }

        const timestamp = Date.now();
        const safeNoteName = noteTitle.toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '');
        const noteId = `${timestamp}-${safeNoteName}`;
        const noteFileName = `${noteId}.md`;
        const notesDir = path.join(this.rootPath, '.workshop', 'notes');
        const noteFilePath = path.join(notesDir, noteFileName);

        await vscode.workspace.fs.createDirectory(vscode.Uri.file(notesDir));
        await vscode.workspace.fs.writeFile(vscode.Uri.file(noteFilePath), new Uint8Array());

        // конфиг читается после всех ожиданий: между getConfig и saveConfig не должно быть await,
        // иначе сверка по mtime перечитает файл и потеряет ещё не сохранённую запись заметки
        const config = this.getConfig(this.rootConfigPath!);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        let targetGroup = context && context.itemType === ChronexItemType.Workbench
            ? this.findNodeInWorkshop(context.id!, workshopRoot)
            : workshopRoot;

        if (!targetGroup) { targetGroup = workshopRoot; }

        const newNote: WorkshopNote = {
            type: 'note',
            id: noteId,
            title: noteTitle,
            filePath: this.getRelativePath(noteFilePath)
        };

        if (!targetGroup.content) { targetGroup.content = []; }
        targetGroup.content.push(newNote);

        this.saveConfig(this.rootConfigPath!, config);
        this.refresh();

        vscode.commands.executeCommand('chronex.notes.openInWorkshopEditor', { 
            id: newNote.id,
            label: newNote.title,
            itemType: ChronexItemType.Note
        });
    }

    public async deleteNote(noteItem: FileItem): Promise<void> {
        if (!this.rootConfigPath || !noteItem || noteItem.itemType !== ChronexItemType.Note || !noteItem.id) {
            return;
        }

        const confirm = await vscode.window.showWarningMessage(
            `Are you sure you want to permanently delete the note "${noteItem.label}"?`, 
            { modal: true }, 
            'Delete'
        );
        if (confirm !== 'Delete') { return; }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) { return; }

        const noteInfo = this.findContentItemAndParent(noteItem.id, workshopRoot);

        if (noteInfo && noteInfo.item.type === 'note') {
            const noteObject = noteInfo.item;
            const parentNode = noteInfo.parent;
            
            const safeDel = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, noteObject.filePath) : null;

            parentNode.content = parentNode.content.filter(c => c.id !== noteObject.id);
            this.saveConfig(this.rootConfigPath, config);
            
            if (safeDel) {
                try {
                    await vscode.workspace.fs.delete(vscode.Uri.file(safeDel.absPath), { useTrash: true });
                } catch (error) {
                    console.warn(`Could not delete note file, it might not exist: ${safeDel.absPath}`, error);
                    vscode.window.showWarningMessage(`Note entry removed, but could not delete the file: ${path.basename(safeDel.absPath)}`);
                }
            } else {
                console.warn(`[Workshop] Refused to delete note file outside .workshop/notes: ${noteObject.filePath}`);
            }
            
            this.refresh();
        } else {
            vscode.window.showErrorMessage(`Could not find the note "${noteItem.label}" to delete.`);
        }
    }

    public async renameNote(noteItem: FileItem): Promise<void> {
        if (!this.rootConfigPath || !noteItem || noteItem.itemType !== ChronexItemType.Note || !noteItem.id) {
            return;
        }

        const newTitle = await vscode.window.showInputBox({
            prompt: "Enter the new title for the note",
            value: noteItem.label as string
        });
        
        if (!newTitle || newTitle === noteItem.label) { return; }
        
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) { return; }

        const noteObject = this.findNoteById(noteItem.id, workshopRoot);
        if (noteObject) {
            noteObject.title = newTitle;
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
        }
    }

    private findNoteById(noteId: string, node: Workbench): WorkshopNote | null {
        for (const item of (node.content || [])) {
            if (item.type === 'note' && item.id === noteId) {
                return item;
            }
        }
        for (const group of (node.groups || [])) {
            const found = this.findNoteById(noteId, group);
            if (found) { return found; }
        }
        return null;
    }

    private performRecursiveSearch(): void {
        this.searchResults.clear();
        if (!this.rootConfigPath || !this.searchFilter) {
            return;
        }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) {
            return;
        }

        const lowerCaseFilter = this.searchFilter.toLowerCase();

        const filterNode = (node: Workbench): Workbench | null => {
            const nodeNameMatches = node.name.toLowerCase().includes(lowerCaseFilter);

            const matchingContent = (node.content || []).filter(item => {
                const label = item.type === 'link' ? path.basename(item.path) : item.title;
                return label.toLowerCase().includes(lowerCaseFilter);
            });

            const matchingGroups = (node.groups || [])
                .map(group => filterNode(group))
                .filter((group): group is Workbench => group !== null);

            if (nodeNameMatches || matchingContent.length > 0 || matchingGroups.length > 0) {
                return {
                    ...node,
                    content: nodeNameMatches ? node.content : matchingContent,
                    groups: matchingGroups,
                };
            }

            return null;
        };

        const searchResultRoot = filterNode(workshopRoot);

        if (searchResultRoot) {
            const recursiveMapBuilder = (node: Workbench) => {
                const children = this.convertWorkbenchNodeToFileItems(node);
                this.searchResults.set(node.id, children);
                (node.groups || []).forEach(recursiveMapBuilder);
            };
            recursiveMapBuilder(searchResultRoot);
        }
    }

    private convertWorkbenchNodeToFileItems(node: Workbench): FileItem[] {
        const groups = (node.groups || []).map(group => {
            const wbItem = new FileItem(
                group.name, ChronexItemType.Workbench,
                vscode.Uri.from({ scheme: 'chronex-workshop', path: `/${group.id}` }),
                group.id, undefined, true,
                this.buildWorkbenchTooltip(group)
            );
            wbItem.description = this.buildWorkbenchDescription(group);
            return wbItem;
        });

        const contentItems = (node.content || [])
            .filter(item => item.type === 'link' || item.type === 'note')
            .map(item => {
            const itemPath = item.type === 'link' ? item.path : (item as WorkshopNote).filePath;
            const safeItem = this.rootPath
                ? (item.type === 'note'
                    ? resolveSafeWorkshopNotePath(this.rootPath, itemPath)
                    : resolveSafeWorkspacePath(this.rootPath, itemPath))
                : null;
            const basename = path.basename(safeItem ? safeItem.absPath : String(itemPath || 'invalid'));

            const virtualUri = vscode.Uri.from({
                scheme: 'chronex-workshop-link',
                authority: item.id, 
                path: `/${basename}`
            });

            const itemType = item.type === 'link' ? ChronexItemType.WorkshopLink : ChronexItemType.Note;
            const label = item.type === 'link' ? basename : (item as WorkshopNote).title;

            if (!safeItem) {
                const tooltip = item.type === 'link'
                    ? this.buildLinkTooltip(item as WorkshopLink, undefined)
                    : this.buildNoteTooltip(item as WorkshopNote, undefined);
                return new FileItem(`${label} [blocked]`, itemType, virtualUri, item.id, undefined, true, tooltip);
            }

            try {
                const stats = fs.statSync(safeItem.absPath);
                const tooltip = item.type === 'link'
                    ? this.buildLinkTooltip(item as WorkshopLink, stats)
                    : this.buildNoteTooltip(item as WorkshopNote, stats);
                const treeItem = new FileItem(label, itemType, virtualUri, item.id, stats, true, tooltip);
                return treeItem;
            } catch (error) {
                const tooltip = item.type === 'link'
                    ? this.buildLinkTooltip(item as WorkshopLink, undefined)
                    : this.buildNoteTooltip(item as WorkshopNote, undefined);
                return new FileItem(`${label} [not found]`, itemType, virtualUri, item.id, undefined, true, tooltip);
            }
        });

        return [...groups, ...contentItems];
    }

    public findInWorkshop(): void {
        const inputBox = vscode.window.createInputBox();
        inputBox.placeholder = 'Search in Workshop (Esc to reset)';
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
                    title: "Workshop: Searching...",
                    cancellable: false
                }, async (progress) => {
                    this.performRecursiveSearch();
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

    public async openNote(noteItem: FileItem, notesEditorProvider: NotesEditorViewProvider): Promise<void> {
        if (!noteItem || !noteItem.id) {
            return;
        }

        const noteData = this.findLinkById(noteItem.id);
        if (!noteData) {
            vscode.window.showErrorMessage(`Could not find data for note "${noteItem.label}".`);
            return;
        }

        const safeNote = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, noteData.path) : null;
        if (!safeNote) {
            vscode.window.showErrorMessage(`Refused to open note outside .workshop/notes: "${noteData.path}".`);
            return;
        }
        const noteFileUri = vscode.Uri.file(safeNote.absPath);

        try {
            await vscode.workspace.fs.stat(noteFileUri);

            vscode.commands.executeCommand('setContext', 'chronex.notesEditor.isVisible', true);
            const noteUriForEditor = vscode.Uri.from({
                scheme: 'chronex-note',
                authority: noteItem.id,
                path: `/${noteItem.label}`
            });
            notesEditorProvider.loadNote(noteUriForEditor, noteItem.label as string);
        } catch (error) {
            vscode.window.showWarningMessage(`Note file for "${noteItem.label}" not found. Removing entry from workshop.`);
            
            if (!this.rootConfigPath) { return; }
            const config = this.getConfig(this.rootConfigPath);
            const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
            if (!workshopRoot) { return; }

            const noteInfo = this.findContentItemAndParent(noteItem.id, workshopRoot);
            if (noteInfo && noteInfo.item.type === 'note') {
                noteInfo.parent.content = noteInfo.parent.content.filter(c => c.id !== noteItem.id);
                this.saveConfig(this.rootConfigPath, config);
                this.refresh();
            }
        }
    }

    public removeNoteById(noteId: string): boolean {
        if (!this.rootConfigPath) { return false; }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) { return false; }

        const noteInfo = this.findContentItemAndParent(noteId, workshopRoot);
        if (noteInfo && noteInfo.item.type === 'note') {
            noteInfo.parent.content = noteInfo.parent.content.filter(c => c.id !== noteId);
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            return true;
        }
        return false;
    }

    public async clearWorkbenchFiles(item?: FileItem, skipConfirm: boolean = false): Promise<number> {
        if (!this.rootConfigPath) { return 0; }
        let config = this.getConfig(this.rootConfigPath);
        let workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) { return 0; }

        let targetNode = item?.id ? this.findNodeInWorkshop(item.id, workshopRoot) : workshopRoot;
        if (!targetNode) { return 0; }

        const linksCount = (targetNode.content || []).filter(c => c.type === 'link').length;
        if (linksCount === 0) {
            return 0;
        }

        if (!skipConfirm) {
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const confirmBtn = isRu ? 'Очистить файлы' : 'Clear Files';
            const msg = isRu
                ? `Удалить все прикреплённые файлы (${linksCount}) из верстака "${targetNode.name}", оставив заметки?`
                : `Remove all attached files (${linksCount}) from workbench "${targetNode.name}" while keeping notes?`;
            const choice = await vscode.window.showWarningMessage(msg, { modal: true }, confirmBtn);
            if (choice !== confirmBtn) {
                return 0;
            }
            // после ожидания конфиг перечитывается: за время вопроса файл могли изменить снаружи,
            // и сохранять поверх него уже прочитанный снимок нельзя
            config = this.getConfig(this.rootConfigPath);
            workshopRoot = this.getOrCreateWorkshopRoot(config, false);
            if (!workshopRoot) { return 0; }
            targetNode = item?.id ? this.findNodeInWorkshop(item.id, workshopRoot) : workshopRoot;
            if (!targetNode) { return 0; }
        }

        targetNode.content = (targetNode.content || []).filter(c => c.type === 'note');
        this.saveConfig(this.rootConfigPath, config);
        this.refresh();
        this.chronexExplorerProvider?.refresh();
        return linksCount;
    }

    private findWorkbenchByNameOrId(query: string | undefined, root: Workbench): Workbench | null {
        if (!query) { return root; }
        const byId = this.findNodeInWorkshop(query, root);
        if (byId) { return byId; }
        const lower = query.toLowerCase();
        const searchByName = (node: Workbench): Workbench | null => {
            if (node.name.toLowerCase() === lower) { return node; }
            for (const g of node.groups || []) {
                const found = searchByName(g);
                if (found) { return found; }
            }
            return null;
        };
        return searchByName(root);
    }

    public getWorkshopSummary(): any {
        if (!this.rootConfigPath) { return { workshop: null }; }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) { return { workshop: null }; }

        const formatNode = (node: Workbench): any => {
            const createdAt = this.extractCreatedAt(node.id, node.createdAt) || null;
            const files = (node.content || [])
                .filter((c): c is WorkshopLink => c.type === 'link')
                .map(l => {
                    const safe = this.rootPath ? resolveSafeWorkspacePath(this.rootPath, l.path) : null;
                    return {
                        id: l.id,
                        path: this.normalizePath(l.path),
                        existsOnDisk: safe ? fs.existsSync(safe.absPath) : false
                    };
                });
            const notes = (node.content || [])
                .filter((c): c is WorkshopNote => c.type === 'note')
                .map(n => {
                    const safe = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, n.filePath) : null;
                    let checklist = { total: 0, checked: 0, unchecked: 0 };
                    if (safe && fs.existsSync(safe.absPath)) {
                        try {
                            const parsed = this.parseChecklistStats(fs.readFileSync(safe.absPath, 'utf8'));
                            checklist = { total: parsed.total, checked: parsed.checked, unchecked: parsed.unchecked };
                        } catch {
                            // ignore
                        }
                    }
                    return {
                        id: n.id,
                        title: n.title,
                        filePath: this.normalizePath(n.filePath),
                        checklist
                    };
                });
            return {
                id: node.id,
                name: node.name,
                createdAt,
                description: node.description || null,
                trackId: node.trackId || null,
                trackName: node.trackName || null,
                color: node.color || null,
                filesCount: files.length,
                notesCount: notes.length,
                files,
                notes,
                workbenches: (node.groups || []).map(formatNode)
            };
        };

        return { workshop: formatNode(workshopRoot) };
    }

    public createWorkbenchProgrammatic(params: {
        name: string;
        parentWorkbenchId?: string;
        description?: string;
        color?: string;
        trackId?: string;
        filePaths?: string[];
    }): any {
        if (!this.rootConfigPath) {
            throw new Error('Workspace root not initialized for Workshop.');
        }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        const parentNode = params.parentWorkbenchId
            ? (this.findWorkbenchByNameOrId(params.parentWorkbenchId, workshopRoot) || workshopRoot)
            : workshopRoot;

        const effectiveTrackId = params.trackId || this.trackService?.getActiveTrackId() || undefined;
        const effectiveTrackName = effectiveTrackId && this.trackService
            ? this.trackService.findTrackById(this.trackService.getRootTrack(), effectiveTrackId)?.name
            : undefined;

        const createdAt = Date.now();
        const newWb: Workbench = {
            type: 'workbench',
            id: this.generateUniqueId(),
            name: params.name,
            createdAt,
            description: params.description,
            trackId: effectiveTrackId,
            trackName: effectiveTrackName,
            color: params.color,
            groups: [],
            content: []
        };

        if (Array.isArray(params.filePaths)) {
            for (const fp of params.filePaths) {
                if (!fp) { continue; }
                const normRel = this.normalizePath(fp);
                if (!newWb.content.some(c => c.type === 'link' && this.normalizePath(c.path) === normRel)) {
                    newWb.content.push({
                        type: 'link',
                        id: this.generateUniqueId(),
                        path: normRel
                    });
                }
            }
        }

        if (!parentNode.groups) { parentNode.groups = []; }
        parentNode.groups.push(newWb);
        this.saveConfig(this.rootConfigPath, config);
        this.refresh();
        this.chronexExplorerProvider?.refresh();

        return {
            id: newWb.id,
            name: newWb.name,
            parentId: parentNode.id,
            createdAt: newWb.createdAt,
            description: newWb.description || null,
            trackId: newWb.trackId || null,
            trackName: newWb.trackName || null,
            filesAdded: newWb.content.length
        };
    }

    public manageWorkbenchFilesProgrammatic(params: {
        workbenchId?: string;
        workbenchName?: string;
        action: 'add' | 'remove' | 'set' | 'clear_files';
        filePaths?: string[];
    }): any {
        if (!this.rootConfigPath) {
            throw new Error('Workspace root not initialized for Workshop.');
        }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        const targetQuery = params.workbenchId || params.workbenchName;
        const targetNode = this.findWorkbenchByNameOrId(targetQuery, workshopRoot);
        if (!targetNode) {
            throw new Error(`Workbench "${targetQuery}" not found in Workshop.`);
        }

        if (!targetNode.content) { targetNode.content = []; }
        const action = params.action || 'add';
        const inputPaths = (params.filePaths || []).map(p => this.normalizePath(p.trim())).filter(Boolean);

        if (action === 'clear_files') {
            const beforeLinks = targetNode.content.filter(c => c.type === 'link').length;
            targetNode.content = targetNode.content.filter(c => c.type === 'note');
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            this.chronexExplorerProvider?.refresh();
            return {
                workbenchId: targetNode.id,
                workbenchName: targetNode.name,
                action,
                removedFilesCount: beforeLinks,
                remainingNotesCount: targetNode.content.length
            };
        }

        if (action === 'set') {
            const notesOnly = targetNode.content.filter(c => c.type === 'note');
            const newLinks: WorkshopLink[] = inputPaths.map(p => ({
                type: 'link',
                id: this.generateUniqueId(),
                path: p
            }));
            targetNode.content = [...notesOnly, ...newLinks];
        } else if (action === 'add') {
            for (const p of inputPaths) {
                const exists = targetNode.content.some(c => c.type === 'link' && this.normalizePath(c.path) === p);
                if (!exists) {
                    targetNode.content.push({
                        type: 'link',
                        id: this.generateUniqueId(),
                        path: p
                    });
                }
            }
        } else if (action === 'remove') {
            const removeSet = new Set(inputPaths.map(p => p.toLowerCase()));
            targetNode.content = targetNode.content.filter(c => {
                if (c.type === 'note') { return true; }
                return !removeSet.has(this.normalizePath(c.path).toLowerCase());
            });
        }

        this.saveConfig(this.rootConfigPath, config);
        this.refresh();
        this.chronexExplorerProvider?.refresh();

        const currentFiles = targetNode.content.filter((c): c is WorkshopLink => c.type === 'link').map(c => this.normalizePath(c.path));
        const currentNotes = targetNode.content.filter((c): c is WorkshopNote => c.type === 'note').map(c => ({ id: c.id, title: c.title }));

        return {
            workbenchId: targetNode.id,
            workbenchName: targetNode.name,
            action,
            filesCount: currentFiles.length,
            files: currentFiles,
            notesCount: currentNotes.length,
            notes: currentNotes
        };
    }

    private findNoteWithWorkbench(query: { noteId?: string; title?: string; workbenchId?: string }, root: Workbench): { note: WorkshopNote; workbench: Workbench } | null {
        const searchNode = (node: Workbench): { note: WorkshopNote; workbench: Workbench } | null => {
            for (const item of node.content || []) {
                if (item.type === 'note') {
                    if (query.noteId && item.id === query.noteId) {
                        return { note: item, workbench: node };
                    }
                    if (query.title && item.title.toLowerCase() === query.title.toLowerCase()) {
                        if (!query.workbenchId || node.id === query.workbenchId || node.name.toLowerCase() === query.workbenchId.toLowerCase()) {
                            return { note: item, workbench: node };
                        }
                    }
                }
            }
            for (const g of node.groups || []) {
                const found = searchNode(g);
                if (found) { return found; }
            }
            return null;
        };
        return searchNode(root);
    }

    public createOrUpdateNoteProgrammatic(
        params: {
            noteId?: string;
            title?: string;
            workbenchId?: string;
            workbenchName?: string;
            content?: string;
            mode?: 'replace' | 'append' | 'toggle_checklist';
            checklistItemText?: string;
            checked?: boolean;
            /** Always create a new note, even if a note with this title already exists. */
            forceNew?: boolean;
        },
        notesEditorProvider?: NotesEditorViewProvider
    ): any {
        if (!this.rootPath || !this.rootConfigPath) {
            throw new Error('Workspace root not initialized for Workshop.');
        }

        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, true)!;
        const wbQuery = params.workbenchId || params.workbenchName;

        if (params.forceNew && wbQuery && !this.findWorkbenchByNameOrId(wbQuery, workshopRoot)) {
            throw new Error(`Workbench "${wbQuery}" not found in Workshop.`);
        }

        let found = params.forceNew ? null : this.findNoteWithWorkbench({
            noteId: params.noteId,
            title: params.title,
            workbenchId: wbQuery
        }, workshopRoot);

        let isNew = false;
        if (!found) {
            const title = (params.title || 'Agent Note').trim();
            const targetWb = this.findWorkbenchByNameOrId(wbQuery, workshopRoot) || workshopRoot;
            const timestamp = Date.now();
            const safeNoteName = title.toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '') || 'note';
            const noteId = `${timestamp}-${safeNoteName}`;
            const notesDir = path.join(this.rootPath, '.workshop', 'notes');
            fs.mkdirSync(notesDir, { recursive: true });
            const noteFilePath = path.join(notesDir, `${noteId}.md`);

            const newNote: WorkshopNote = {
                type: 'note',
                id: noteId,
                title,
                filePath: this.getRelativePath(noteFilePath)
            };

            if (!targetWb.content) { targetWb.content = []; }
            targetWb.content.push(newNote);
            fs.writeFileSync(noteFilePath, '', 'utf8');
            this.saveConfig(this.rootConfigPath, config);
            found = { note: newNote, workbench: targetWb };
            isNew = true;
        } else if (params.title && params.title.trim() && found.note.title !== params.title.trim()) {
            found.note.title = params.title.trim();
            this.saveConfig(this.rootConfigPath, config);
        }

        const safeNote = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, found.note.filePath) : null;
        if (!safeNote) {
            throw new Error(`Note path "${found.note.filePath}" must be a .md file inside .workshop/notes/.`);
        }
        const absNotePath = safeNote.absPath;
        fs.mkdirSync(path.dirname(absNotePath), { recursive: true });
        const existingContent = fs.existsSync(absNotePath) ? fs.readFileSync(absNotePath, 'utf8') : '';
        const mode = params.mode || 'replace';
        let finalContent = existingContent;

        if (mode === 'replace') {
            if (params.content !== undefined) {
                finalContent = params.content;
            }
        } else if (mode === 'append') {
            if (params.content) {
                finalContent = existingContent
                    ? `${existingContent.replace(/\s+$/, '')}\n\n${params.content}`
                    : params.content;
            }
        } else if (mode === 'toggle_checklist' && params.checklistItemText) {
            const targetSub = params.checklistItemText.toLowerCase();
            const lines = existingContent.split(/\r?\n/);
            const updatedLines = lines.map(line => {
                const m = line.match(/^(\s*-\s*\[)([ xX])(\]\s*)(.*)$/);
                if (m && m[4].toLowerCase().includes(targetSub)) {
                    const currentChecked = m[2].toLowerCase() === 'x';
                    const nextChecked = typeof params.checked === 'boolean' ? params.checked : !currentChecked;
                    return `${m[1]}${nextChecked ? 'x' : ' '}${m[3]}${m[4]}`;
                }
                return line;
            });
            finalContent = updatedLines.join('\n');
        }

        fs.writeFileSync(absNotePath, finalContent, 'utf8');
        this.refresh();

        if (notesEditorProvider && notesEditorProvider.getCurrentNoteUri()?.authority === found.note.id) {
            notesEditorProvider.updateContent(finalContent);
        }

        const checklist = this.parseChecklistStats(finalContent);
        return {
            created: isNew,
            noteId: found.note.id,
            title: found.note.title,
            workbenchId: found.workbench.id,
            workbenchName: found.workbench.name,
            filePath: this.normalizePath(found.note.filePath),
            checklist,
            content: finalContent
        };
    }

    /**
     * Deletes a note (entry in the Workshop config and its .md file) without asking.
     * By title it deletes only when exactly one note matches; otherwise the caller must pass noteId.
     */
    public async deleteNoteProgrammatic(params: { noteId?: string; title?: string; workbenchId?: string }): Promise<any> {
        if (!this.rootConfigPath) {
            throw new Error('Workspace root not initialized for Workshop.');
        }
        if (!params.noteId && !params.title) {
            throw new Error('Pass "noteId" or "title" of the note to delete.');
        }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) {
            throw new Error('Workshop is empty.');
        }

        const matches: Array<{ note: WorkshopNote; workbench: Workbench }> = [];
        const wbQuery = params.workbenchId?.toLowerCase();
        const collect = (node: Workbench) => {
            for (const item of node.content || []) {
                if (item.type !== 'note') { continue; }
                const byId = params.noteId && item.id === params.noteId;
                const byTitle = !params.noteId && params.title && item.title.toLowerCase() === params.title.toLowerCase()
                    && (!wbQuery || node.id.toLowerCase() === wbQuery || node.name.toLowerCase() === wbQuery);
                if (byId || byTitle) { matches.push({ note: item, workbench: node }); }
            }
            (node.groups || []).forEach(collect);
        };
        collect(workshopRoot);

        if (matches.length === 0) {
            throw new Error(`Note "${params.noteId || params.title}" not found in Workshop.`);
        }
        if (matches.length > 1) {
            const list = matches.map(m => `${m.note.id} (workbench "${m.workbench.name}")`).join(', ');
            throw new Error(`Several notes are titled "${params.title}": ${list}. Pass "noteId" (or "workbenchId") to choose one.`);
        }

        const { note, workbench } = matches[0];
        workbench.content = workbench.content.filter(c => c.id !== note.id);
        this.saveConfig(this.rootConfigPath, config);

        const safeDel = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, note.filePath) : null;
        if (!safeDel) {
            throw new Error(`Note path "${note.filePath}" must be a .md file inside .workshop/notes/.`);
        }
        const absPath = safeDel.absPath;
        let fileDeleted = false;
        if (fs.existsSync(absPath)) {
            try {
                await vscode.workspace.fs.delete(vscode.Uri.file(absPath), { useTrash: true });
                fileDeleted = true;
            } catch (error) {
                console.warn(`[Workshop] Note entry removed, but its file could not be deleted: ${absPath}`, error);
            }
        }
        this.refresh();

        return {
            deleted: true,
            noteId: note.id,
            title: note.title,
            workbenchId: workbench.id,
            workbenchName: workbench.name,
            filePath: this.normalizePath(note.filePath),
            fileDeleted,
            movedToTrash: fileDeleted
        };
    }

    public readNoteProgrammatic(params: { noteId?: string; title?: string; workbenchId?: string }): any {
        if (!this.rootConfigPath) {
            throw new Error('Workspace root not initialized for Workshop.');
        }
        const config = this.getConfig(this.rootConfigPath);
        const workshopRoot = this.getOrCreateWorkshopRoot(config, false);
        if (!workshopRoot) {
            throw new Error('Workshop is empty.');
        }

        const found = this.findNoteWithWorkbench(params, workshopRoot);
        if (!found) {
            throw new Error(`Note "${params.noteId || params.title || ''}" not found in Workshop.`);
        }

        const safe = this.rootPath ? resolveSafeWorkshopNotePath(this.rootPath, found.note.filePath) : null;
        if (!safe) {
            throw new Error(`Note path "${found.note.filePath}" must be a .md file inside .workshop/notes/.`);
        }
        const absPath = safe.absPath;
        const content = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : '';
        const checklist = this.parseChecklistStats(content);

        return {
            noteId: found.note.id,
            title: found.note.title,
            workbenchId: found.workbench.id,
            workbenchName: found.workbench.name,
            filePath: this.normalizePath(found.note.filePath),
            checklist,
            content
        };
    }


    public getAllWorkbenchesFlat(): Workbench[] {
        if (!this.rootConfigPath) {return [];}
        const config = this.getConfig(this.rootConfigPath);
        const root = this.getOrCreateWorkshopRoot(config, false);
        if (!root) {return [];}
        const list: Workbench[] = [root];
        const traverse = (node: Workbench) => {
            if (Array.isArray(node.groups)) {
                for (const g of node.groups) {
                    list.push(g);
                    traverse(g);
                }
            }
        };
        traverse(root);
        return list;
    }

    public attachTrackLinkToWorkbench(workbenchId: string, trackInfo: { trackId: string; trackName: string; aliasName?: string }): boolean {
        if (!this.rootConfigPath) {return false;}
        const config = this.getConfig(this.rootConfigPath);
        const root = this.getOrCreateWorkshopRoot(config, true);
        if (!root) {return false;}
        const targetNode = this.findWorkbenchByNameOrId(workbenchId, root);
        if (!targetNode) {return false;}
        if (!targetNode.content) {targetNode.content = [];}

        const exists = targetNode.content.some((c: any) => c.type === 'track-link' && c.trackId === trackInfo.trackId);
        if (!exists) {
            targetNode.content.push({
                type: 'track-link' as any,
                id: this.generateUniqueId(),
                trackId: trackInfo.trackId,
                trackName: trackInfo.trackName,
                aliasName: trackInfo.aliasName
            } as any);
            this.saveConfig(this.rootConfigPath, config);
            this.refresh();
            this.chronexExplorerProvider?.refresh();
        }
        return true;
    }
}
