// src/models/FileItem.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

export enum ChronexItemType {
    File = 'file',
    Folder = 'folder',
    WorkshopRoot = 'workshopRoot',
    Workbench = 'workbench',
    WorkshopLink = 'workshopLink',
    Note = 'note'
}

export interface WorkshopNote {
    type: 'note';
    id: string;
    title: string;
    filePath: string;
}

export enum SortMode {
    name = 'name',
    modified = 'modified'
}

export interface DndPayloadItem {
    id: string;
    resourceUri?: string;
    itemType: ChronexItemType;
}

export class FileItem extends vscode.TreeItem {
    public stats: fs.Stats | undefined;
    public parentId: string | undefined;
    public itemType: ChronexItemType;
    public readonly isWorkshopItem: boolean;
    public realResourceUri?: vscode.Uri;

    constructor(
        public readonly label: string,
        itemType: ChronexItemType,
        public readonly resourceUri: vscode.Uri,
        public readonly id?: string,
        stats?: fs.Stats,
        isWorkshopContext: boolean = false,
        tooltip?: string | vscode.MarkdownString,
        parentId?: string,
        realResourceUri?: vscode.Uri 
    ) {
        let collapsibleState = vscode.TreeItemCollapsibleState.None;
        if (
            itemType === ChronexItemType.Folder ||
            itemType === ChronexItemType.Workbench ||
            itemType === ChronexItemType.WorkshopRoot ||
            (itemType === ChronexItemType.WorkshopLink && stats?.isDirectory())
        ) {
            collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        }

        super(label, collapsibleState);
        
        this.stats = stats;
        this.itemType = itemType;
        this.parentId = parentId;
        this.tooltip = tooltip;
        this.realResourceUri = realResourceUri || this.resourceUri;

        if (
            itemType === ChronexItemType.WorkshopRoot ||
            itemType === ChronexItemType.Workbench ||
            itemType === ChronexItemType.WorkshopLink ||
            itemType === ChronexItemType.Note 
        ) {
            this.isWorkshopItem = true;
        } else {
            this.isWorkshopItem = isWorkshopContext;
        }

        if (this.stats) {
            const date = new Date(this.stats.mtimeMs);
            this.description = date.toLocaleString();
        }

        if (itemType === ChronexItemType.Workbench || itemType === ChronexItemType.WorkshopRoot || itemType === ChronexItemType.WorkshopLink || itemType === ChronexItemType.Note) {
            this.id = id; 
        } 
        else if (isWorkshopContext) {
            this.id = `workshop-context-${resourceUri.fsPath}`;
        }
        else {
            this.id = id || resourceUri.fsPath;
        }

        switch (itemType) {
            case ChronexItemType.WorkshopRoot:
                this.contextValue = 'workshopRoot';
                this.iconPath = new vscode.ThemeIcon('tools');
                break;
            
            case ChronexItemType.Workbench:
                this.contextValue = 'workbench';
                this.iconPath = new vscode.ThemeIcon('tools');
                break;

            case ChronexItemType.WorkshopLink:
                this.contextValue = 'workshopLink';
                if (stats?.isDirectory()) {
                    this.iconPath = new vscode.ThemeIcon('file-symlink-directory');
                } else {
                    this.iconPath = vscode.ThemeIcon.File;
                }
                break;

            case ChronexItemType.Note:
                this.contextValue = 'note';
                this.iconPath = new vscode.ThemeIcon('notebook');
                this.description = '';
                break;

            case ChronexItemType.Folder:
                this.contextValue = isWorkshopContext ? 'folderInWorkbench' : 'folder';
                break;
            
            case ChronexItemType.File:
                this.contextValue = isWorkshopContext ? 'fileInWorkbench' : 'file';
                break;
        }
        
        if (this.itemType === ChronexItemType.File || (this.itemType === ChronexItemType.WorkshopLink && !stats?.isDirectory())) {
            this.command = {
                command: 'vscode.open',
                title: 'Open File',
                arguments: [this.resourceUri],
            };
        } else if (this.itemType === ChronexItemType.Note) {
            this.command = {
                command: 'chronex.notes.openInWorkshopEditor',
                title: 'Open Note',
                arguments: [{
                    id: this.id,
                    label: this.label
                }],
            };
        }
    }


}