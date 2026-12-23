// src/providers/OpenEditorsProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';

export class OpenEditorItem extends vscode.TreeItem {
    constructor(
        public readonly label: string,
        public readonly resourceUri: vscode.Uri,
        public readonly tab: vscode.Tab
    ) {
        super(label, vscode.TreeItemCollapsibleState.None);
        this.description = path.dirname(this.resourceUri.fsPath);
        this.iconPath = vscode.ThemeIcon.File;
        this.command = {
            command: 'vscode.open',
            title: 'Open File',
            arguments: [this.resourceUri]
        };
    }
}

export class OpenEditorsProvider implements vscode.TreeDataProvider<OpenEditorItem> {
    private _onDidChangeTreeData: vscode.EventEmitter<OpenEditorItem | undefined | null | void> = new vscode.EventEmitter<OpenEditorItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<OpenEditorItem | undefined | null | void> = this._onDidChangeTreeData.event;

    constructor() {
        vscode.window.tabGroups.onDidChangeTabs(() => this.refresh());
    }

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: OpenEditorItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: OpenEditorItem): vscode.ProviderResult<OpenEditorItem[]> {
        if (!element) {
            const openTabs: OpenEditorItem[] = [];
            for (const tabGroup of vscode.window.tabGroups.all) {
                for (const tab of tabGroup.tabs) {
                    if (tab.input instanceof vscode.TabInputText) {
                        openTabs.push(new OpenEditorItem(tab.label, tab.input.uri, tab));
                    }
                }
            }
            return Promise.resolve(openTabs);
        }
        return Promise.resolve([]);
    }
}