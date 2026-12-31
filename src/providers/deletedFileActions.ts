// src/providers/deletedFileActions.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryService } from '../services/HistoryService';
import { TrackService } from '../services/TrackService';
import { ChronicleTreeItem } from '../models/chronicle.models';
import { IDeletedFileLocation, normalizePath, resolveDeletedFileLocation } from '../utils';

/** Context menu actions for files in the "Deleted" folder of the Chronicle panel. */
export function registerDeletedFileCommands(
    context: vscode.ExtensionContext,
    trackService: TrackService,
    historyService: HistoryService,
    clipboard: vscode.Clipboard = vscode.env.clipboard
): void {
    const register = (command: string, handler: (item: ChronicleTreeItem, relativePath: string) => unknown) => {
        context.subscriptions.push(vscode.commands.registerCommand(command, (item?: ChronicleTreeItem) => {
            if (!item?.entityId || !item.relativePath) { return; }
            return handler(item, item.relativePath);
        }));
    };

    // Finds the folder to show. If the original one is gone, falls back to the nearest existing parent and says so.
    const locate = (relativePath: string): IDeletedFileLocation | null => {
        const location = resolveDeletedFileLocation(trackService.getWorkspaceRoot(), relativePath);
        if (!location) {
            vscode.window.showErrorMessage(vscode.l10n.t('Refused to open a location outside the workspace: {0}', relativePath));
            return null;
        }
        if (!location.folderExists) {
            vscode.window.showInformationMessage(vscode.l10n.t(
                'Folder "{0}" no longer exists. Showing the nearest existing folder: {1}',
                location.folderRelPath,
                location.nearestFolderRelPath || vscode.l10n.t('project root')
            ));
        }
        return location;
    };

    const copy = async (text: string) => {
        await clipboard.writeText(text);
        vscode.window.setStatusBarMessage(vscode.l10n.t('Copied: {0}', text), 3000);
    };

    register('chronex.trackfile.openLastVersion', item =>
        vscode.commands.executeCommand('chronex.track.openTrackFile', { trackId: item.entityId, relativePath: item.relativePath }));

    register('chronex.trackfile.openDeletedLocation', async (_item, relativePath) => {
        const location = locate(relativePath);
        if (location) { await vscode.env.openExternal(vscode.Uri.file(location.nearestFolderAbsPath)); }
    });

    register('chronex.trackfile.revealDeletedLocation', async (_item, relativePath) => {
        const location = locate(relativePath);
        if (location) { await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(location.nearestFolderAbsPath)); }
    });

    register('chronex.trackfile.saveLastVersionAs', async (item, relativePath) => {
        const last = await historyService.getLastSavedVersion(item.entityId, relativePath);
        if (!last) {
            vscode.window.showWarningMessage(vscode.l10n.t('No saved content found for "{0}".', relativePath));
            return;
        }
        const location = resolveDeletedFileLocation(trackService.getWorkspaceRoot(), relativePath);
        const target = await vscode.window.showSaveDialog({
            title: vscode.l10n.t('Save Last Version As'),
            defaultUri: vscode.Uri.file(path.join(location?.nearestFolderAbsPath ?? trackService.getWorkspaceRoot(), path.basename(relativePath)))
        });
        if (!target) { return; }
        try {
            await vscode.workspace.fs.writeFile(target, Buffer.from(last.content, 'utf8'));
            vscode.window.showInformationMessage(vscode.l10n.t('File saved: {0}', target.fsPath));
        } catch (error: any) {
            vscode.window.showErrorMessage(vscode.l10n.t('Could not save the file: {0}', error?.message || String(error)));
        }
    });

    register('chronex.trackfile.copyName', (_item, relativePath) => copy(path.basename(relativePath)));
    register('chronex.trackfile.copyRelativePath', (_item, relativePath) => copy(normalizePath(relativePath)));
    register('chronex.trackfile.copyPath', (_item, relativePath) => copy(path.join(trackService.getWorkspaceRoot(), relativePath)));
}
