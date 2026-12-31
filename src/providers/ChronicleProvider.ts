// src/providers/ChronicleProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { TrackService } from '../services/TrackService';
import { HistoryService } from '../services/HistoryService';
import { ChronicleService } from '../services/ChronicleService';
import { ITrack, ICheckpoint, ChronicleTreeItem, ITrackFile, IPinnedTrack } from '../models/chronicle.models';
import { normalizePath, resolveDeletedFileLocation } from '../utils';

const SEARCH_ROOT_KEY = '@@SEARCH_ROOT@@';

export class ChroniclesProvider implements vscode.TreeDataProvider<ChronicleTreeItem> {
    
    private _onDidChangeTreeData: vscode.EventEmitter<ChronicleTreeItem | undefined | null | void> = new vscode.EventEmitter<ChronicleTreeItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<ChronicleTreeItem | undefined | null | void> = this._onDidChangeTreeData.event;
    private _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[]>();
    readonly onDidChangeFileDecorations: vscode.Event<vscode.Uri | vscode.Uri[]> = this._onDidChangeFileDecorations.event;
    private isTrackingActive = false;

    private searchFilter: string = '';
    private isSearchActive: boolean = false;
    private searchResults: Map<string, ChronicleTreeItem[]> = new Map();
    private searchDebounceTimer?: NodeJS.Timeout;

    constructor(
        private chronicleService: ChronicleService,
        private trackService: TrackService,
        private historyService: HistoryService
    ) {}

    public getTreeItem(element: ChronicleTreeItem): vscode.TreeItem {
        const isTrackingActive = this.chronicleService.isTrackingActive;
        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), element.entityId);        
        
        const activeTrackId = this.trackService.getActiveTrackId();

        const isTrack =
            element.itemType === 'track-main' ||
            element.itemType === 'track-active' ||
            element.itemType === 'track-inactive' ||
            element.itemType === 'track-archived' ||
            element.itemType === 'pinned-track-active' ||
            element.itemType === 'pinned-track-inactive';

        if (element.itemType === 'mainstream-info') {
            element.iconPath = new vscode.ThemeIcon(
                'star-full',
                new vscode.ThemeColor('charts.yellow')
            );
            element.contextValue = 'mainstream-info';
            return element;
        }

        if (isTrack && element.entityId) {            
            if (!track) { return element; }            
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const mainstreamTrackId = this.trackService.getMainstreamTrackId();
            const mainstreamLineageIds = new Set(this.trackService.getMainstreamLineageIds());
            const isMainstreamHead = element.entityId === mainstreamTrackId;
            const isOnMainstreamPath = mainstreamLineageIds.has(element.entityId);
            const mainstreamTag = isMainstreamHead
                ? (isRu ? '★ Основной поток ' : '★ Mainstream ')
                : (isOnMainstreamPath ? (isRu ? '◆ Путь Mainstream → ' : '◆ Mainstream Path → ') : '');

            const isPinned = element.itemType === 'pinned-track-active' || element.itemType === 'pinned-track-inactive';
            if (isPinned) {
                const pinned = this.trackService.getQuickAccessTracks().find(p => p.trackId === element.entityId);
                element.tooltip = this.createPinnedTrackTooltip(track, pinned, element.entityId === activeTrackId);
            } else {
                element.tooltip = this.createTrackTooltip(track, element.entityId === activeTrackId);
            }
            const createdAtDate = new Date(track.createdAt);
            const dateString = createdAtDate.toLocaleString();
            if (isTrackingActive) {            
                if (element.entityId === activeTrackId) {
                    element.contextValue = isPinned ? 'pinned-track-active' : 'track-active';
                    element.description = `${mainstreamTag}${isRu ? '(Активный)' : '(Active)'} ${dateString}`;
                    element.iconPath = new vscode.ThemeIcon(
                        'circle-filled',
                        new vscode.ThemeColor('testing.iconPassed')
                    );
                } else {
                    element.contextValue = isPinned ? 'pinned-track-inactive' : 'track-inactive';
                    element.description = `${mainstreamTag}${dateString}`;
                    element.iconPath = new vscode.ThemeIcon('circle-outline');
                }
            } else {
                if (element.entityId === activeTrackId) {
                    element.contextValue = isPinned ? 'pinned-track-active' : 'track-active';
                    element.description = `${mainstreamTag}${isRu ? '(Активный, слежение выкл.)' : '(Active but Tracking Disabled)'} ${dateString}`;
                    element.iconPath = new vscode.ThemeIcon(
                        'circle-filled',
                        new vscode.ThemeColor('testing.iconErrored')
                    );
                } else {
                    element.contextValue = isPinned ? 'pinned-track-inactive' : 'track-inactive';
                    element.description = `${mainstreamTag}${isRu ? '(Слежение выкл.)' : '(Tracking Disabled)'} ${dateString}`;
                    element.iconPath = new vscode.ThemeIcon('circle-outline');
                }            
            }
        }
        else if (element.itemType === 'checkpoint') {
            element.iconPath = new vscode.ThemeIcon('git-commit');
            const checkpoint = this.trackService
                .getCheckpoints()
                .find(c => c.id === element.entityId);
            if (checkpoint) {
                const isActiveTrack = checkpoint.trackId === activeTrackId;
                element.contextValue = isActiveTrack ? 'checkpoint-active' : 'checkpoint-inactive';
                
                const checkpointDate = new Date(checkpoint.createdAt);
                element.description = checkpointDate.toLocaleString();
            }
        }
        else if (element.itemType === 'track-archived') {
            if (track) {
            const isRuArch = (vscode.env.language || '').toLowerCase().startsWith('ru');
            element.description = `${isRuArch ? '(В архиве)' : '(Archived)'} ${new Date(track.createdAt).toLocaleString()}`;
            }
            element.iconPath = new vscode.ThemeIcon('circle-outline');
            element.contextValue = 'track-archived';
        }
        if ((element.itemType === 'trackfile' || element.itemType === 'trackfile-deleted') && element.resourceUri) {
        
            if (element.lastModified) {
                const modifiedDate = new Date(element.lastModified);
                element.description = modifiedDate.toLocaleString();
            }

            if (element.itemType === 'trackfile') {
                if(element.entityId === activeTrackId) {
                    element.contextValue = 'trackfile-active';
                } else {
                    element.contextValue = 'trackfile-inactive';
                }
            }   

            if (element.itemType === 'trackfile-deleted') {
                if (element.entityId === activeTrackId) {
                    element.contextValue = 'trackfile-deleted-active';
                } else {
                    element.contextValue = 'trackfile-deleted-inactive';
                }
                const folder = path.posix.dirname(normalizePath(element.relativePath || ''));
                if (folder !== '.') {
                    element.description = [element.description, folder].filter(Boolean).join(' · ');
                }
            }
            
            element.command = {
                command: 'chronex.track.openTrackFile',
                title: 'Open Track File',
                arguments: [{
                    trackId: element.entityId,
                    relativePath: element.relativePath,
                    resourceUri: element.resourceUri 
                }], 
            };
        }

        // VS Code asks resolveTreeItem for every item without a tooltip. Only deleted files need that,
        // so the rest get explicitly what VS Code would have shown by default.
        if (element.tooltip === undefined && element.itemType !== 'trackfile-deleted') {
            element.tooltip = element.resourceUri?.scheme === 'file' ? element.resourceUri.fsPath : String(element.label ?? '');
        }

        return element;
    }

    /** Builds the deleted file tooltip on hover only: it reads history and checks the disk. */
    public async resolveTreeItem(item: vscode.TreeItem, element: ChronicleTreeItem, token: vscode.CancellationToken): Promise<vscode.TreeItem> {
        if (element.itemType === 'trackfile-deleted' && element.relativePath) {
            const tooltip = await this.createDeletedFileTooltip(element, element.relativePath);
            if (!token.isCancellationRequested) { item.tooltip = tooltip; }
        }
        return item;
    }

    private async createDeletedFileTooltip(element: ChronicleTreeItem, relativePath: string): Promise<vscode.MarkdownString> {
        const t = vscode.l10n.t;
        const code = (text: string) => '`' + text.replace(/[`\r\n]/g, ' ') + '`';
        const workspaceRoot = this.trackService.getWorkspaceRoot();
        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), element.entityId);
        const file = track?.files.find(f => f.path === relativePath);
        const location = resolveDeletedFileLocation(workspaceRoot, relativePath);

        const md = new vscode.MarkdownString('', true);
        md.isTrusted = false;
        const row = (icon: string, label: string, value: string) => md.appendMarkdown(`$(${icon}) **${label}:** ${value}\n\n`);

        md.appendMarkdown(`$(trash) ${code(path.basename(relativePath))}\n\n`);
        if (element.lastModified) {
            row('clock', t('Deleted on'), `${new Date(element.lastModified).toLocaleString()} (${this.formatTimeAgo(element.lastModified)})`);
        }
        const folder = path.posix.dirname(normalizePath(relativePath));
        row('folder', t('Location'), (folder === '.' ? t('project root') : code(folder))
            + (location && !location.folderExists ? ` — *${t('folder no longer exists')}*` : ''));
        row('file', t('Full path'), code(path.join(workspaceRoot, relativePath)));
        if (track) { row('git-branch', t('Track'), code(track.name)); }
        if (file?.firstCommitTimestamp && file.firstCommitTimestamp < file.lastCommitTimestamp) {
            row('history', t('Tracked since'), new Date(file.firstCommitTimestamp).toLocaleString());
        }

        const last = await this.historyService.getLastSavedVersion(element.entityId, relativePath);
        if (last) {
            const lines = last.content === '' ? 0 : last.content.replace(/\r?\n$/, '').split('\n').length;
            const sizeKb = (Buffer.byteLength(last.content, 'utf8') / 1024).toFixed(1);
            row('note', t('Last version'), t('{0} lines, {1} KB', lines, sizeKb));
        } else {
            row('note', t('Last version'), t('no saved content'));
        }
        if (location && fs.existsSync(path.join(workspaceRoot, relativePath))) {
            md.appendMarkdown(`$(info) *${t('A file with this path exists on disk again.')}*`);
        }
        return md;
    }

    private formatTimeAgo(timestamp: number): string {
        const seconds = Math.min(0, Math.round((timestamp - Date.now()) / 1000));
        const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
        const [unit, size] = units.find(([, unitSize]) => -seconds >= unitSize) ?? ['second', 1];
        return new Intl.RelativeTimeFormat(vscode.env.language || 'en', { numeric: 'auto' }).format(Math.trunc(seconds / size), unit as Intl.RelativeTimeFormatUnit);
    }

    public async getChildren(element?: ChronicleTreeItem): Promise<ChronicleTreeItem[]> {
        if (this.isSearchActive) {
            const key = element ? element.entityId : SEARCH_ROOT_KEY;
            return this.searchResults.get(key) || [];
        }

        const rootTrack = this.trackService.getRootTrack();
        const activeTrackId = this.trackService.getActiveTrackId(); 

        if (!rootTrack) {
            return [ new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Хроника для этой рабочей области не инициализирована.' : 'Chronicle is not initialized for this workspace.', vscode.TreeItemCollapsibleState.None, 'placeholder', 'not-initialized') ];
        }

        if (!element) {
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const mainstreamLineage = this.trackService.getMainstreamLineage();
            const mainstreamPathStr = mainstreamLineage.map(t => t.name).join(' → ');
            const mainstreamHeadId = this.trackService.getMainstreamTrackId() || rootTrack.id;

            const mainstreamInfoItem = new ChronicleTreeItem(
                isRu ? 'Основной поток (Mainstream):' : 'Mainstream Path:',
                vscode.TreeItemCollapsibleState.None,
                'mainstream-info',
                mainstreamHeadId
            );
            mainstreamInfoItem.description = mainstreamPathStr;
            const infoMd = new vscode.MarkdownString('', true);
            infoMd.isTrusted = false;
            infoMd.appendMarkdown(
                isRu
                    ? `**★ Основной поток (Mainstream)**\n\n- **Путь от корня:** \`${mainstreamPathStr}\`\n- Изменить основной поток можно через контекстное меню любого трека в проводнике Хроники.`
                    : `**★ Mainstream Path**\n\n- **Path from root:** \`${mainstreamPathStr}\`\n- You can change the Mainstream branch via the right-click context menu on any track in the Chronicle Explorer.`
            );
            mainstreamInfoItem.tooltip = infoMd;

            const items: ChronicleTreeItem[] = [mainstreamInfoItem];

            // Quick Access Section (only shown when pinned tracks exist)
            const pinnedTracks = this.trackService.getQuickAccessTracks();
            if (pinnedTracks.length > 0) {
                const qaFolder = new ChronicleTreeItem(
                    isRu ? 'Быстрый доступ' : 'Quick Access',
                    vscode.TreeItemCollapsibleState.Expanded,
                    'quick-access-folder',
                    'quick-access'
                );
                qaFolder.iconPath = new vscode.ThemeIcon('pin');
                qaFolder.description = `(${pinnedTracks.length})`;
                items.push(qaFolder);
            }

            const itemType = rootTrack.id === activeTrackId ? 'track-main' : 'track-inactive';
            const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: rootTrack.id, path: `/${rootTrack.name}` });
            const rootItem = new ChronicleTreeItem(
                rootTrack.name,
                vscode.TreeItemCollapsibleState.Expanded,
                itemType,
                rootTrack.id,
                undefined,
                trackUri
            );
            rootItem.tooltip = this.createTrackTooltip(rootTrack, rootTrack.id === activeTrackId);
            items.push(rootItem);
            return items;
        }
        
        if (element.itemType === 'quick-access-folder') {
            const pinnedTracks = this.trackService.getQuickAccessTracks();
            const children: ChronicleTreeItem[] = [];
            for (const p of pinnedTracks) {
                const targetTrack = this.trackService.findTrackById(rootTrack, p.trackId);
                if (!targetTrack || targetTrack.status === 'archived') continue;
                const displayName = p.aliasName || targetTrack.name;
                const isItemActive = targetTrack.id === activeTrackId;
                const itemType = isItemActive ? 'pinned-track-active' : 'pinned-track-inactive';
                const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: targetTrack.id, path: `/${targetTrack.name}` });
                const item = new ChronicleTreeItem(
                    displayName,
                    vscode.TreeItemCollapsibleState.Collapsed,
                    itemType,
                    targetTrack.id,
                    undefined,
                    trackUri
                );
                children.push(item);
            }
            return children;
        }

        if (element.itemType.startsWith('track-') || element.itemType.startsWith('pinned-track')) {
            const children: ChronicleTreeItem[] = [];
            const currentTrack = this.trackService.findTrackById(rootTrack, element.entityId);
            if (!currentTrack) { return []; }

            const presentFiles = currentTrack.files.filter(f => f.status === 'present');
            if (presentFiles.length > 0) {
                const filesNode = new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Файлы' : 'Files', vscode.TreeItemCollapsibleState.Collapsed, 'files-folder', currentTrack.id);
                filesNode.description = `(${presentFiles.length})`;
                filesNode.iconPath = new vscode.ThemeIcon('folder');
                children.push(filesNode);
            }
            
            const deletedFiles = currentTrack.files.filter(f => f.status === 'deleted');
            if (deletedFiles.length > 0) {
                const deletedFolder = new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Удалённые' : 'Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', currentTrack.id);
                deletedFolder.description = `(${deletedFiles.length})`;
                deletedFolder.iconPath = new vscode.ThemeIcon('trash');
                children.push(deletedFolder);
            }

            if (currentTrack.checkpoints.length > 0) {
                const checkpointsNode = new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Чекпоинты' : 'Checkpoints', vscode.TreeItemCollapsibleState.Collapsed, 'checkpoints-folder', currentTrack.id);
                checkpointsNode.description = `(${currentTrack.checkpoints.length})`;
                checkpointsNode.iconPath = new vscode.ThemeIcon('checklist');
                children.push(checkpointsNode);
            }

            const sortOrder = this.trackService.getChroniclesSortOrder();
            const filterMode = this.trackService.getFilterMode();
            
            const activeTrackLineageIds = filterMode === 'relevant' ? this.trackService.getActiveTrackLineageIds() : [];

            let tracksToDisplay = currentTrack.tracks;

            if (filterMode === 'relevant') {
                tracksToDisplay = currentTrack.tracks.filter(t => activeTrackLineageIds.includes(t.id));
            }

            tracksToDisplay
                .filter(t => t.status !== 'archived')
                .sort((a, b) => {
                    if (sortOrder === 'date') {
                        const timeA = new Date(a.createdAt).getTime();
                        const timeB = new Date(b.createdAt).getTime();
                        return timeB - timeA;
                    }
                    return a.name.localeCompare(b.name);
                })
                .forEach(subTrack => {
                    const itemType = subTrack.id === activeTrackId ? 'track-active' : 'track-inactive';
                    const subTrackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: subTrack.id, path: `/${subTrack.name}` });
                    const subItem = new ChronicleTreeItem(subTrack.name, vscode.TreeItemCollapsibleState.Collapsed, itemType, subTrack.id, undefined, subTrackUri);
                    subItem.tooltip = this.createTrackTooltip(subTrack, subTrack.id === activeTrackId);
                    children.push(subItem);
                });
            
            if (filterMode === 'all') {
                const archivedChildren = currentTrack.tracks.filter(t => t.status === 'archived');
                if (archivedChildren.length > 0) {
                    const archivedNode = new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'В архиве' : 'Archived', vscode.TreeItemCollapsibleState.Collapsed, 'archived-folder', currentTrack.id);
                    archivedNode.iconPath = new vscode.ThemeIcon('archive');
                    archivedNode.description = `(${archivedChildren.length})`;
                    children.push(archivedNode);
                }
            }
            return children;
        }
        
        const track = this.trackService.findTrackById(rootTrack, element.entityId);
        if (!track) { return []; }

        if (element.itemType === 'files-folder') {
            const sortOrder = this.trackService.getChroniclesSortOrder();
            return track.files
                .filter(f => f.status === 'present')
                .sort((a, b) => {
                    if (sortOrder === 'date' && a.lastCommitTimestamp && b.lastCommitTimestamp) {
                        return b.lastCommitTimestamp - a.lastCommitTimestamp;
                    }
                    return a.path.localeCompare(b.path);
                })
                .map(file => new ChronicleTreeItem(
                    path.basename(file.path), 
                    vscode.TreeItemCollapsibleState.None, 
                    'trackfile', 
                    track.id, 
                    file.path, 
                    vscode.Uri.file(path.join(this.trackService.getWorkspaceRoot(), file.path)), 
                    file.lastCommitTimestamp
                ));
        }

        if (element.itemType === 'deleted-files-folder') {
            const sortOrder = this.trackService.getChroniclesSortOrder();
            return track.files
                .filter(f => f.status === 'deleted')
                .sort((a, b) => {
                    if (sortOrder === 'date' && a.lastCommitTimestamp && b.lastCommitTimestamp) {
                        return b.lastCommitTimestamp - a.lastCommitTimestamp;
                    }
                    return a.path.localeCompare(b.path);
                })
                .map(file => new ChronicleTreeItem(
                    path.basename(file.path), 
                    vscode.TreeItemCollapsibleState.None, 
                    'trackfile-deleted', 
                    track.id, 
                    file.path, 
                    vscode.Uri.file(path.join(this.trackService.getWorkspaceRoot(), file.path)), 
                    file.lastCommitTimestamp
                ));
        }
        
        if (element.itemType === 'checkpoints-folder') {
            return track.checkpoints
                .sort((a, b) => b.createdAt - a.createdAt)
                .map(checkpoint => new ChronicleTreeItem(checkpoint.name, vscode.TreeItemCollapsibleState.None, 'checkpoint', checkpoint.id));
        }

        if (element.itemType === 'archived-folder') {
            const sortOrder = this.trackService.getChroniclesSortOrder();
            return track.tracks
                .filter(t => t.status === 'archived')
                .sort((a, b) => {
                    if (sortOrder === 'date') {
                        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
                    }
                    return a.name.localeCompare(b.name);
                })
                .map(archivedTrack => {
                    const archivedTrackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: archivedTrack.id, path: `/${archivedTrack.name}` });
                    const archItem = new ChronicleTreeItem(archivedTrack.name, vscode.TreeItemCollapsibleState.Collapsed, 'track-archived', archivedTrack.id, undefined, archivedTrackUri);
                    archItem.tooltip = this.createTrackTooltip(archivedTrack, false);
                    return archItem;
                });
        }

        return [];
    }

    public updateDecorationsForUris(uris: vscode.Uri[]): void {
        this._onDidChangeFileDecorations.fire(uris);
    }

    public updateTrackingStatus(isActive: boolean): void {
        this.isTrackingActive = isActive;
        this.refresh();
    }

    private getLastActivityTimestamp(track: ITrack): number {
        let lastActivityTime = track.createdAt;
        if (track.activityPeriods && track.activityPeriods.length > 0) {
            for (const p of track.activityPeriods) {
                if (p.endTime) {
                    lastActivityTime = Math.max(lastActivityTime, p.endTime);
                } else if (p.startTime) {
                    lastActivityTime = Math.max(lastActivityTime, p.startTime);
                }
            }
        }
        if (track.files) {
            for (const file of track.files) {
                if (file.lastCommitTimestamp) {
                    lastActivityTime = Math.max(lastActivityTime, file.lastCommitTimestamp);
                }
            }
        }
        if (track.events) {
            for (const e of track.events) {
                if (e.timestamp) {
                    lastActivityTime = Math.max(lastActivityTime, e.timestamp);
                }
            }
        }
        return lastActivityTime;
    }

    private createTrackTooltip(track: ITrack, isActive: boolean): vscode.MarkdownString {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const lastActivityTime = this.getLastActivityTimestamp(track);
        const mainstreamTrackId = this.trackService.getMainstreamTrackId();
        const mainstreamLineage = this.trackService.getMainstreamLineage();
        const mainstreamLineageIds = new Set(mainstreamLineage.map(t => t.id));
        const mainstreamPathStr = mainstreamLineage.map(t => t.name).join(' → ');

        const md = new vscode.MarkdownString('', true);
        md.isTrusted = false;
        md.appendMarkdown(`**${track.name}**\n\n`);
        const statusText = track.status === 'archived'
            ? (isRu ? '📁 В архиве' : '📁 Archived')
            : (isActive ? (isRu ? '🟢 Активный' : '🟢 Active') : (isRu ? '⚪ Неактивный' : '⚪ Inactive'));
        md.appendMarkdown(`- **${isRu ? 'Статус' : 'Status'}:** ${statusText}\n`);
        if (track.id === mainstreamTrackId) {
            md.appendMarkdown(`- **${isRu ? 'Основной поток (Mainstream)' : 'Mainstream'}:** ${isRu ? '★ Да (конечная ветка)' : '★ Yes (head branch)'}\n`);
        } else if (mainstreamLineageIds.has(track.id)) {
            md.appendMarkdown(`- **${isRu ? 'Основной поток (Mainstream)' : 'Mainstream'}:** ${isRu ? '◆ В пути от корня' : '◆ On path from root'}\n`);
        }
        if (mainstreamPathStr) {
            md.appendMarkdown(`- **${isRu ? 'Путь Mainstream' : 'Mainstream Path'}:** \`${mainstreamPathStr}\`\n`);
        }
        md.appendMarkdown(`- **${isRu ? 'Создан' : 'Created'}:** ${new Date(track.createdAt).toLocaleString()}\n`);
        md.appendMarkdown(`- **${isRu ? 'Последняя активность' : 'Last Activity'}:** ${new Date(lastActivityTime).toLocaleString()}\n`);
        if (track.files) {
            const count = track.files.filter(f => f.status === 'present').length;
            md.appendMarkdown(`- **${isRu ? 'Файлов в треке' : 'Track Files'}:** ${count}\n`);
        }
        return md;
    }

    public provideFileDecoration(uri: vscode.Uri): vscode.ProviderResult<vscode.FileDecoration> {
        if (uri.scheme === 'chronex-chronicle') {
            const trackId = uri.authority || uri.path.substring(1); 
            const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
            if (track && track.color) {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const lastActivity = this.getLastActivityTimestamp(track);
                return {
                    color: new vscode.ThemeColor(track.color),
                    tooltip: (isRu ? 'Последняя активность: ' : 'Last activity: ') + new Date(lastActivity).toLocaleString()
                };
            }
        }
        return undefined;
    }

    public refresh(): void {
        this.isSearchActive = false;
        this.searchFilter = '';
        this.searchResults.clear();
        if (this.searchDebounceTimer) {
            clearTimeout(this.searchDebounceTimer);
        }
        
        this._onDidChangeTreeData.fire();
        this._onDidChangeFileDecorations.fire([]);
    }

    private performRecursiveSearch(): void {
        this.searchResults.clear();
        let allTracks = this.trackService.getAllTracksAsFlatList();
        
        if (allTracks.length === 0 || !this.searchFilter) {
            return;
        }
    
        const lowerCaseFilter = this.searchFilter.toLowerCase();
        const activeTrackId = this.trackService.getActiveTrackId();
        const rootTrackId = this.trackService.getRootTrack()?.id;
        const sortOrder = this.trackService.getChroniclesSortOrder();

        allTracks.sort((a, b) => {
            if (sortOrder === 'date') {
                return b.createdAt - a.createdAt;
            }
            return a.name.localeCompare(b.name);
        });
    
        const resultingTrackItems: ChronicleTreeItem[] = [];
    
        for (const track of allTracks) {
            const trackNameMatches = track.name.toLowerCase().includes(lowerCaseFilter);
    
            const matchingFiles = track.files.filter(f => 
                path.basename(f.path).toLowerCase().includes(lowerCaseFilter)
            );
            const matchingCheckpoints = track.checkpoints.filter(c => 
                c.name.toLowerCase().includes(lowerCaseFilter)
            );
    
            if (trackNameMatches || matchingFiles.length > 0 || matchingCheckpoints.length > 0) {
                const isRoot = track.id === rootTrackId;
                let itemType: ChronicleTreeItem['itemType'];
                
                if (track.status === 'archived') {
                    itemType = 'track-archived';
                } else if (isRoot) {
                    itemType = 'track-main';
                } else if (track.id === activeTrackId) {
                    itemType = 'track-active';
                } else {
                    itemType = 'track-inactive';
                }

                const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: track.id, path: `/${track.name}` });
                const trackItem = new ChronicleTreeItem(
                    track.name, 
                    vscode.TreeItemCollapsibleState.Collapsed, 
                    itemType, 
                    track.id, 
                    undefined, 
                    trackUri
                );
                resultingTrackItems.push(trackItem);
    
                const children: ChronicleTreeItem[] = [];
                const filesToShow: ITrackFile[] = trackNameMatches ? track.files : matchingFiles;
                const checkpointsToShow: ICheckpoint[] = trackNameMatches ? track.checkpoints : matchingCheckpoints;
    
                filesToShow
                    .sort((a, b) => {
                        if (sortOrder === 'date' && a.lastCommitTimestamp && b.lastCommitTimestamp) {
                            return b.lastCommitTimestamp - a.lastCommitTimestamp;
                        }
                        return a.path.localeCompare(b.path);
                    })
                    .forEach(file => {
                        const fileItemType = file.status === 'present' ? 'trackfile' : 'trackfile-deleted';
                        const fileUri = vscode.Uri.file(path.join(this.trackService.getWorkspaceRoot(), file.path));
                        children.push(new ChronicleTreeItem(
                            path.basename(file.path), 
                            vscode.TreeItemCollapsibleState.None, 
                            fileItemType, 
                            track.id, 
                            file.path, 
                            fileUri, 
                            file.lastCommitTimestamp
                        ));
                    });
                
                checkpointsToShow
                    .sort((a, b) => b.createdAt - a.createdAt)
                    .forEach(checkpoint => {
                        children.push(new ChronicleTreeItem(
                            checkpoint.name, 
                            vscode.TreeItemCollapsibleState.None, 
                            'checkpoint', 
                            checkpoint.id
                        ));
                    });
    
                this.searchResults.set(track.id, children);
            }
        }
        
        this.searchResults.set(SEARCH_ROOT_KEY, resultingTrackItems);
    }

    public findInChronicle(): void {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const inputBox = vscode.window.createInputBox();
        inputBox.placeholder = isRu ? 'Поиск в Хронике (Esc для сброса)' : 'Search in Chronicle (Esc to reset)';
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
                    title: isRu ? "Хроника: Поиск..." : "Chronicle: Searching...",
                    cancellable: false
                }, async () => {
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

        public getTrackTreeItem(trackId: string): ChronicleTreeItem | undefined {
        const rootTrack = this.trackService.getRootTrack();
        if (!rootTrack) return undefined;
        const track = this.trackService.findTrackById(rootTrack, trackId);
        if (!track) return undefined;
        const activeId = this.trackService.getActiveTrackId();
        let type: any = 'track-inactive';
        if (track.id === rootTrack.id) { type = 'track-main'; }
        else if (track.id === activeId) { type = 'track-active'; }
        else if (track.status === 'archived') { type = 'track-archived'; }

        const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${track.id}` });
        return new ChronicleTreeItem(track.name, vscode.TreeItemCollapsibleState.Collapsed, type, track.id, undefined, trackUri);
    }

    public getParent(element: ChronicleTreeItem): vscode.ProviderResult<ChronicleTreeItem> {
        const rootTrack = this.trackService.getRootTrack();
        if (!rootTrack || !element.entityId) { return undefined; }

        if (element.itemType.startsWith('track-')) {
            const track = this.trackService.findTrackById(rootTrack, element.entityId);
            if (!track || !track.parentId) {
                return undefined;
            }
            if (track.status === 'archived') {
                return new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'В архиве' : 'Archived', vscode.TreeItemCollapsibleState.Collapsed, 'archived-folder', track.parentId);
            }
            const parentTrack = this.trackService.findTrackById(rootTrack, track.parentId);
            if (parentTrack) {
                const activeId = this.trackService.getActiveTrackId();
                let type: any = 'track-inactive';
                if (parentTrack.id === rootTrack.id) {type = 'track-main';}
                else if (parentTrack.id === activeId) {type = 'track-active';}
                else if (parentTrack.status === 'archived') {type = 'track-archived';}

                const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${parentTrack.id}` });
                return new ChronicleTreeItem(parentTrack.name, vscode.TreeItemCollapsibleState.Collapsed, type, parentTrack.id, undefined, trackUri);
            }
        }

        if (['files-folder', 'deleted-files-folder', 'checkpoints-folder', 'archived-folder'].includes(element.itemType)) {
            const trackId = element.entityId;
            const track = this.trackService.findTrackById(rootTrack, trackId);
            if (track) {
                 const activeId = this.trackService.getActiveTrackId();
                 let type: any = 'track-inactive';
                 if (track.id === rootTrack.id) {type = 'track-main';}
                 else if (track.id === activeId) {type = 'track-active';}
                 
                 const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: track.id, path: `/${track.name}` });
                 return new ChronicleTreeItem(track.name, vscode.TreeItemCollapsibleState.Collapsed, type, track.id, undefined, trackUri);
            }
        }

        if (element.itemType === 'checkpoint') {
            const checkpoints = this.trackService.getCheckpoints();
            const cp = checkpoints.find(c => c.id === element.entityId);
            if (cp) {
                return new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Чекпоинты' : 'Checkpoints', vscode.TreeItemCollapsibleState.Collapsed, 'checkpoints-folder', cp.trackId);
            }
        }
        if (element.itemType === 'trackfile') {
            return new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Файлы' : 'Files', vscode.TreeItemCollapsibleState.Collapsed, 'files-folder', element.entityId);
        }
        if (element.itemType === 'trackfile-deleted') {
            return new ChronicleTreeItem((vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Удалённые' : 'Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', element.entityId);
        }

        return undefined;
    }




    private createPinnedTrackTooltip(track: ITrack, pinned?: IPinnedTrack, isActive: boolean = false): vscode.MarkdownString {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const lineage = this.trackService.getTrackLineage(track.id);
        const lineageStr = lineage.map(t => t.name).join(' → ');

        const md = new vscode.MarkdownString('', true);
        md.isTrusted = false;
        if (pinned?.aliasName && pinned.aliasName !== track.name) {
            md.appendMarkdown(isRu ? `### 📌 Ярлык: ${pinned.aliasName}\n\n` : `### 📌 Shortcut: ${pinned.aliasName}\n\n`);
            md.appendMarkdown(isRu ? `- **Оригинальный трек:** \`${track.name}\`\n` : `- **Original track:** \`${track.name}\`\n`);
        } else {
            md.appendMarkdown(isRu ? `### 📌 Быстрый доступ: ${track.name}\n\n` : `### 📌 Quick Access: ${track.name}\n\n`);
        }

        md.appendMarkdown(isRu ? `- **Путь от корня (родословная):** \`${lineageStr}\`\n` : `- **Lineage path:** \`${lineageStr}\`\n`);
        md.appendMarkdown(isRu ? `- **Статус:** ${isActive ? 'Активный' : 'Неактивный'}\n` : `- **Status:** ${isActive ? 'Active' : 'Inactive'}\n`);
        md.appendMarkdown(isRu ? `- **Создан:** ${new Date(track.createdAt).toLocaleString()}\n` : `- **Created:** ${new Date(track.createdAt).toLocaleString()}\n`);

        const presentFiles = track.files.filter(f => f.status === 'present');
        md.appendMarkdown(isRu ? `- **Файлов под наблюдением:** ${presentFiles.length}\n` : `- **Tracked files:** ${presentFiles.length}\n`);
        md.appendMarkdown(isRu ? `- **Чекпоинтов:** ${track.checkpoints.length}\n` : `- **Checkpoints:** ${track.checkpoints.length}\n`);

        return md;
    }

}
