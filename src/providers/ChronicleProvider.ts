// src/providers/ChronicleProvider.ts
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
import { TrackService } from '../services/TrackService';
import { HistoryService } from '../services/HistoryService';
import { ChronicleService } from '../services/ChronicleService';
import { ITrack, ICheckpoint, ChronicleTreeItem, ITrackFile } from '../models/chronicle.models';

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
            element.itemType === 'track-archived';

        if (isTrack && element.entityId) {            
            if (!track) { return element; }            
            const createdAtDate = new Date(track.createdAt);
            const dateString = createdAtDate.toLocaleString();
            if (isTrackingActive) {            
                if (element.entityId === activeTrackId) {
                    element.contextValue = 'track-active';
                    element.description = `(Active) ${dateString}`;
                    element.iconPath = new vscode.ThemeIcon(
                        'circle-filled',
                        new vscode.ThemeColor('testing.iconPassed')
                    );
                } else {
                    element.contextValue = 'track-inactive';
                    element.description = dateString;
                    element.iconPath = new vscode.ThemeIcon('circle-outline');
                }
            } else {
                if (element.entityId === activeTrackId) {
                    element.contextValue = 'track-active';
                    element.description = `(Active but Tracking Disabled) ${dateString}`;
                    element.iconPath = new vscode.ThemeIcon(
                        'circle-filled',
                        new vscode.ThemeColor('testing.iconErrored')
                    );
                } else {
                    element.contextValue = 'track-inactive';
                    element.description = `(Tracking Disabled) ${dateString}`;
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
                element.description = `(Archived) ${new Date(track.createdAt).toLocaleString()}`;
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

        return element;
    }

    public async getChildren(element?: ChronicleTreeItem): Promise<ChronicleTreeItem[]> {
        if (this.isSearchActive) {
            const key = element ? element.entityId : SEARCH_ROOT_KEY;
            return this.searchResults.get(key) || [];
        }

        const rootTrack = this.trackService.getRootTrack();
        const activeTrackId = this.trackService.getActiveTrackId(); 

        if (!rootTrack) {
            return [ new ChronicleTreeItem('Chronicle is not initialized for this workspace.', vscode.TreeItemCollapsibleState.None, 'placeholder', 'not-initialized') ];
        }

        if (!element) {
            const itemType = rootTrack.id === activeTrackId ? 'track-main' : 'track-inactive';
            const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${rootTrack.id}` });
            const rootItem = new ChronicleTreeItem(
                rootTrack.name,
                vscode.TreeItemCollapsibleState.Expanded,
                itemType,
                rootTrack.id,
                undefined,
                trackUri
            );
            return [rootItem];
        }
        
        if (element.itemType.startsWith('track-')) {
            const children: ChronicleTreeItem[] = [];
            const currentTrack = this.trackService.findTrackById(rootTrack, element.entityId);
            if (!currentTrack) { return []; }

            const presentFiles = currentTrack.files.filter(f => f.status === 'present');
            if (presentFiles.length > 0) {
                const filesNode = new ChronicleTreeItem('Files', vscode.TreeItemCollapsibleState.Collapsed, 'files-folder', currentTrack.id);
                filesNode.description = `(${presentFiles.length})`;
                filesNode.iconPath = new vscode.ThemeIcon('folder');
                children.push(filesNode);
            }
            
            const deletedFiles = currentTrack.files.filter(f => f.status === 'deleted');
            if (deletedFiles.length > 0) {
                const deletedFolder = new ChronicleTreeItem('Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', currentTrack.id);
                deletedFolder.description = `(${deletedFiles.length})`;
                deletedFolder.iconPath = new vscode.ThemeIcon('trash');
                children.push(deletedFolder);
            }

            if (currentTrack.checkpoints.length > 0) {
                const checkpointsNode = new ChronicleTreeItem('Checkpoints', vscode.TreeItemCollapsibleState.Collapsed, 'checkpoints-folder', currentTrack.id);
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
                    const subTrackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${subTrack.id}` });
                    children.push(new ChronicleTreeItem(subTrack.name, vscode.TreeItemCollapsibleState.Collapsed, itemType, subTrack.id, undefined, subTrackUri));
                });
            
            if (filterMode === 'all') {
                const archivedChildren = currentTrack.tracks.filter(t => t.status === 'archived');
                if (archivedChildren.length > 0) {
                    const archivedNode = new ChronicleTreeItem('Archived', vscode.TreeItemCollapsibleState.Collapsed, 'archived-folder', currentTrack.id);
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
                    const archivedTrackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${archivedTrack.id}` });
                    return new ChronicleTreeItem(archivedTrack.name, vscode.TreeItemCollapsibleState.Collapsed, 'track-archived', archivedTrack.id, undefined, archivedTrackUri);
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

    public provideFileDecoration(uri: vscode.Uri): vscode.ProviderResult<vscode.FileDecoration> {
        if (uri.scheme === 'chronex-chronicle') {
            const trackId = uri.path.substring(1); 
            const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
            if (track && track.color) {
                return {
                    tooltip: 'Colored Track',
                    color: new vscode.ThemeColor(track.color)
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

                const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${track.id}` });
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
        const inputBox = vscode.window.createInputBox();
        inputBox.placeholder = 'Search in Chronicle (Esc to reset)';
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
                    title: "Chronicle: Searching...",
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

    public getParent(element: ChronicleTreeItem): vscode.ProviderResult<ChronicleTreeItem> {
        const rootTrack = this.trackService.getRootTrack();
        if (!rootTrack || !element.entityId) { return undefined; }

        if (element.itemType.startsWith('track-')) {
            const track = this.trackService.findTrackById(rootTrack, element.entityId);
            if (!track || !track.parentId) {
                return undefined;
            }
            if (track.status === 'archived') {
                return new ChronicleTreeItem('Archived', vscode.TreeItemCollapsibleState.Collapsed, 'archived-folder', track.parentId);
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
                 
                 const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', path: `/${track.id}` });
                 return new ChronicleTreeItem(track.name, vscode.TreeItemCollapsibleState.Collapsed, type, track.id, undefined, trackUri);
            }
        }

        if (element.itemType === 'checkpoint') {
            const checkpoints = this.trackService.getCheckpoints();
            const cp = checkpoints.find(c => c.id === element.entityId);
            if (cp) {
                return new ChronicleTreeItem('Checkpoints', vscode.TreeItemCollapsibleState.Collapsed, 'checkpoints-folder', cp.trackId);
            }
        }
        if (element.itemType === 'trackfile') {
            return new ChronicleTreeItem('Files', vscode.TreeItemCollapsibleState.Collapsed, 'files-folder', element.entityId);
        }
        if (element.itemType === 'trackfile-deleted') {
            return new ChronicleTreeItem('Deleted', vscode.TreeItemCollapsibleState.Collapsed, 'deleted-files-folder', element.entityId);
        }

        return undefined;
    }



}