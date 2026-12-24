// src/webview/file-history/FileHistoryManager.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { HistoryService } from '../../services/HistoryService';
import { TrackService } from '../../services/TrackService';
import { IHistoryTimeline, ITrack, IGarlandEvent } from '../../models/chronicle.models';
import { getNonce, getLanguageFromFile, resolveThemeColor } from '../utils';
import { resolveSafeSubpath } from '../../utils';

export class FileHistoryManager {
    private readonly context: vscode.ExtensionContext;
    private readonly historyService: HistoryService;
    private readonly trackService: TrackService;
    private selectedForCompare: { trackId: string, relativePath: string, timestamp: number } | null = null;
    private readonly SETTINGS_KEY = 'chronexGraphSettings';

    private timelineSelectionForCompare: {
        trackId: string,
        relativePath: string,
        commitId: string,
        timestamp: number
    } | null = null;

    constructor(
        context: vscode.ExtensionContext,
        historyService: HistoryService,
        trackService: TrackService
    ) {
        this.context = context;
        this.historyService = historyService;
        this.trackService = trackService;
    }

    public openAttachmentFolder(checkpointId: string): void {
        const checkpoint = this.trackService.getCheckpoints().find(c => c.id === checkpointId);
        if (!checkpoint) {
            vscode.window.showErrorMessage(`Checkpoint with ID "${checkpointId}" not found.`);
            return;
        }

        const workspaceRoot = this.trackService.getWorkspaceRoot();
        if (!workspaceRoot) {
            vscode.window.showErrorMessage('Workspace root not found. Cannot locate attachments.');
            return;
        }

        const chroniclesDir = this.trackService.getChroniclesDir() || path.join(workspaceRoot, '.chronicles');
        const attachmentsRoot = resolveSafeSubpath(chroniclesDir, 'attachments');
        const attachmentsPath = attachmentsRoot ? resolveSafeSubpath(attachmentsRoot, checkpointId) : null;

        if (!attachmentsPath) {
            vscode.window.showErrorMessage(`Refused to open unsafe attachments path for checkpoint "${checkpointId}".`);
            return;
        }

        if (fs.existsSync(attachmentsPath) && fs.statSync(attachmentsPath).isDirectory()) {
            const folderUri = vscode.Uri.file(attachmentsPath);
            vscode.env.openExternal(folderUri);
        } else {
            vscode.window.showWarningMessage(`Attachments folder for this checkpoint does not exist (Path: ${attachmentsPath}). It might be empty.`);
        }
    }

    public async show(trackId: string, relativePath: string, historyMode: 'full' | 'track' = 'track') {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const panelTitle = isRu ? `История: ${path.basename(relativePath)}` : `History: ${path.basename(relativePath)}`;
        const language = getLanguageFromFile(relativePath);
        const timelineData = await this.historyService.getHistoryTimeline(trackId, relativePath);

        if (historyMode === 'track') {
            const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
            if (track) {
                const trackBoundaries = this.historyService.getTrackTimeBoundaries(track);

                timelineData.commits = timelineData.commits.filter(commit => {
                    return trackBoundaries.some(boundary =>
                        commit.timestamp >= boundary.startTime &&
                        (boundary.endTime === undefined || commit.timestamp <= boundary.endTime)
                    );
                });

                timelineData.checkpoints = timelineData.checkpoints.filter(checkpoint => checkpoint.trackId === trackId);
                timelineData.trackActivityPeriods = timelineData.trackActivityPeriods.filter(period => period.trackId === trackId);
            }
        }

        const panel = vscode.window.createWebviewPanel(
            `chronexFileHistory::${trackId}::${relativePath}`,
            panelTitle,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this.context.extensionUri, 'media'),
                    vscode.Uri.joinPath(this.context.extensionUri, 'monaco-editor')
                ],
            }
        );

        const themeListener = vscode.window.onDidChangeActiveColorTheme(theme => {
            panel.webview.postMessage({ 
                command: 'updateTheme',
                themeKind: theme.kind === vscode.ColorThemeKind.Dark || theme.kind === vscode.ColorThemeKind.HighContrast ? 'dark' : 'light'
            });
        });

        panel.onDidDispose(() => {
            themeListener.dispose();
        });

        panel.webview.onDidReceiveMessage(
            async message => {
                switch (message.command) {
                    case 'getDataForCommit': {
                        const fullHistory = await this.historyService.getFileHistory(trackId, relativePath);
                        const targetIndex = fullHistory.findIndex(v => v.commitId === message.commitId);
                        const modifiedContent = targetIndex >= 0 ? fullHistory[targetIndex].content : null;
                        const originalContent = targetIndex > 0 ? (fullHistory[targetIndex - 1]?.content || '') : '';
                        const commitTimestamp = parseInt(message.commitId.split('-')[0], 10);
                        panel.webview.postMessage({
                            command: 'receiveData',
                            commitId: message.commitId,
                            timestamp: commitTimestamp,
                            modifiedContent: modifiedContent,
                            originalContent: originalContent,
                            language: getLanguageFromFile(relativePath)
                        });
                        break;
                    }
                    case 'getCheckpointDetails': {
                        const checkpoint = await this.historyService.getCheckpointDetails(message.checkpointId);
                        panel.webview.postMessage({ command: 'receiveCheckpointDetails', checkpoint: checkpoint });
                        break;
                    }
                    case 'openAttachmentFolder': {
                        if (message.checkpointId) { this.openAttachmentFolder(message.checkpointId); }
                        break;
                    }
                    case 'refreshHistory': {
                        await this.show(trackId, relativePath, historyMode);
                        panel.dispose();
                        break;
                    }
                    case 'changeHistoryMode': {
                        await this.show(trackId, relativePath, message.mode);
                        panel.dispose();
                        break;
                    }
                    case 'saveFileAs': {
                        if (typeof message.content === 'string') {
                            const uri = await vscode.window.showSaveDialog({ title: (vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Сохранить файл как' : 'Save File As' });
                            if (uri) {
                                await vscode.workspace.fs.writeFile(uri, Buffer.from(message.content, 'utf8'));
                                const isRuMsg = (vscode.env.language || '').toLowerCase().startsWith('ru');
                                vscode.window.showInformationMessage(isRuMsg ? `Файл успешно сохранён: ${uri.fsPath}` : `File successfully saved to ${uri.fsPath}`);
                            }
                        }
                        break;
                    }
                    case 'createTrackFromCommit': {
                        if (message.commitId) {
                            await this.trackService.createTrackFromHistory(trackId, message.commitId, relativePath);
                        }
                        break;
                    }
                    case 'updateCheckpointTimestamp': {
                        if (message.checkpointId && typeof message.timestamp === 'number') {
                            await this.trackService.updateCheckpointTimestamp(message.checkpointId, message.timestamp);
                        }
                        break;
                    }
                    case 'updateCheckpointDetails': {
                        if (message.checkpointId && message.newName && typeof message.newComment === 'string') {
                            await this.trackService.updateCheckpointDetails(message.checkpointId, message.newName, message.newComment);
                            panel.webview.postMessage({ command: 'refreshCheckpointDetails', checkpointId: message.checkpointId });
                        }
                        break;
                    }
                    case 'deleteCheckpoint': {
                        if (message.checkpointId) {
                            await this.trackService.deleteCheckpoint(message.checkpointId);
                            panel.webview.postMessage({ command: 'checkpointDeleted', checkpointId: message.checkpointId });
                        }
                        break;
                    }
                    case 'selectForCompare': {
                        this.timelineSelectionForCompare = {
                            trackId,
                            relativePath,
                            commitId: message.commitId,
                            timestamp: message.timestamp
                        };
                        const isRuMsg2 = (vscode.env.language || '').toLowerCase().startsWith('ru');
                        vscode.window.showInformationMessage(isRuMsg2 ? `Выбрана версия от ${new Date(message.timestamp).toLocaleString()}. Выберите другую версию для сравнения.` : `Version from ${new Date(message.timestamp).toLocaleString()} selected. Select another version to compare.`);
                        panel.webview.postMessage({
                            command: 'compareSelectionMade',
                            commitId: message.commitId
                        });
                        break;
                    }
                    case 'compareWithSelected': {
                        if (!this.timelineSelectionForCompare) {
                            const isRuMsg3 = (vscode.env.language || '').toLowerCase().startsWith('ru');
                            vscode.window.showErrorMessage(vscode.l10n.t("No file version selected for comparison."));
                            return;
                        }

                        const firstSelection = this.timelineSelectionForCompare;
                        const secondSelection = {
                            trackId,
                            relativePath,
                            commitId: message.commitId,
                            timestamp: message.timestamp
                        };

                        try {
                            const leftDate = new Date(firstSelection.timestamp);
                            const rightDate = new Date(secondSelection.timestamp);

                            const leftTitle = `${path.basename(firstSelection.relativePath)} @ ${leftDate.toLocaleString()}`;
                            const rightTitle = `${path.basename(secondSelection.relativePath)} @ ${rightDate.toLocaleString()}`;

                            const leftQuery = new URLSearchParams({
                                trackId: firstSelection.trackId,
                                relativePath: firstSelection.relativePath,
                                timestamp: firstSelection.timestamp.toString()
                            }).toString();

                            const rightQuery = new URLSearchParams({
                                trackId: secondSelection.trackId,
                                relativePath: secondSelection.relativePath,
                                timestamp: secondSelection.timestamp.toString()
                            }).toString();

                            const leftUri = vscode.Uri.parse(`chronex:${path.basename(firstSelection.relativePath)}?${leftQuery}`);
                            const rightUri = vscode.Uri.parse(`chronex:${path.basename(secondSelection.relativePath)}?${rightQuery}`);

                            await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${leftTitle} ↔ ${rightTitle}`);

                            this.timelineSelectionForCompare = null;
                            panel.webview.postMessage({ command: 'compareComplete' });

                        } catch (error: any) {
                            const isRuMsg4 = (vscode.env.language || '').toLowerCase().startsWith('ru');
                            vscode.window.showErrorMessage(isRuMsg4 ? `Не удалось открыть сравнение: ${error.message}` : `Failed to open diff view: ${error.message}`);
                            this.timelineSelectionForCompare = null;
                            panel.webview.postMessage({ command: 'compareComplete' });
                        }
                        break;
                    }
                    case 'cancelCompare': {
                        this.timelineSelectionForCompare = null;
                        const isRuMsg5 = (vscode.env.language || '').toLowerCase().startsWith('ru');
                        vscode.window.showInformationMessage(vscode.l10n.t("Comparison cancelled."));
                        panel.webview.postMessage({ command: 'compareComplete' });
                        break;
                    }
                    case 'saveSetting': {
                        if (message.payload && message.payload.key && message.payload.value) {
                            const currentSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {}) as any;
                            const newSettings = { ...currentSettings, [message.payload.key]: message.payload.value };
                            await this.context.workspaceState.update(this.SETTINGS_KEY, newSettings);
                        }
                        break;
                    }
                }
            },
            undefined,
            this.context.subscriptions
        );

        panel.webview.html = this.getFileWebviewContent(panel, timelineData, language, historyMode, trackId);
    }

    private getFileWebviewContent(panel: vscode.WebviewPanel, timelineData: IHistoryTimeline, language: string, historyMode: 'full' | 'track', currentTrackId: string): string {

        timelineData.trackActivityPeriods.forEach(period => {
            (period as any).color = resolveThemeColor((period as any).color);
        });

        const timelineJson = JSON.stringify(timelineData)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e');

        const monacoRootPath = vscode.Uri.joinPath(this.context.extensionUri, 'monaco-editor', 'min');
        const monacoLoaderUri = panel!.webview.asWebviewUri(vscode.Uri.joinPath(monacoRootPath, 'vs', 'loader.js'));
        const monacoBaseUriStr = panel!.webview.asWebviewUri(vscode.Uri.joinPath(monacoRootPath, 'vs')).toString();
        const visTimelineCssUri = panel!.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vis-timeline-graph2d.min.css'));
        const visTimelineJsUri = panel!.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vis-timeline-graph2d.min.js'));

        const nonce = getNonce();
        const cspSource = panel.webview.cspSource;
        const savedSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {}) as any;
        const currentSyntaxTheme = savedSettings.syntaxTheme || 'auto';
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const i18n = {
            title: vscode.l10n.t("File History"),
            trackHistoryOnly: vscode.l10n.t("Track History Only"),
            fullFileHistory: vscode.l10n.t("Full File History"),
            lmbDrag: vscode.l10n.t("LMB Drag"),
            moveTime: vscode.l10n.t("Move Time"),
            scroll: vscode.l10n.t("Scroll"),
            timeZoom: vscode.l10n.t("Time Zoom"),
            awaitingData: vscode.l10n.t("Awaiting data..."),
            prevCommit: vscode.l10n.t("Previous Commit or Checkpoint"),
            nextCommit: vscode.l10n.t("Next Commit or Checkpoint"),
            refresh: vscode.l10n.t("Refresh"),
            showChangesDiff: vscode.l10n.t("Show Changes (Diff)"),
            prevChange: vscode.l10n.t("Previous Change"),
            nextChange: vscode.l10n.t("Next Change"),
            diffModeCollapsed: vscode.l10n.t("Hidden · click → 50%"),
            diffModeHalf: vscode.l10n.t("50% · click → 100%"),
            diffModeFull: vscode.l10n.t("100% · click → hide"),
            diffToggleTitle: vscode.l10n.t("Click to cycle Diff size: hidden → 50% → 100%"),
            changeEditorTheme: vscode.l10n.t("Change Editor Theme"),
            selectForCompare: vscode.l10n.t("Select for Compare"),
            compareWithSelected: vscode.l10n.t("Compare with Selected"),
            cancelCompare: vscode.l10n.t("Cancel Compare"),
            save: vscode.l10n.t("Save"),
            createTrackFromVersion: vscode.l10n.t("Create Track from this version"),
            trackLabel: vscode.l10n.t("Track:"),
            commitAt: vscode.l10n.t("Commit at:"),
            fileDeletedAt: vscode.l10n.t("File Deleted at:"),
            fileRestoredAt: vscode.l10n.t("File Restored at:"),
            fileRenamedAt: vscode.l10n.t("Renamed:"),
            close: vscode.l10n.t("Close"),
            edit: vscode.l10n.t("Edit"),
            delete: vscode.l10n.t("Delete"),
            cancel: vscode.l10n.t("Cancel"),
            noComment: vscode.l10n.t("No comment."),
            attachments: vscode.l10n.t("Attachments"),
            none: vscode.l10n.t("None")
        };


        return `<!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            
            <meta http-equiv="Content-Security-Policy" content="
                default-src 'none'; 
                style-src 'unsafe-inline' ${cspSource}; 
                script-src 'nonce-${nonce}' ${cspSource}; 
                font-src ${cspSource}; 
                worker-src ${cspSource} blob: data:;
            ">

            <title>${i18n.title}</title>
            <link href="${visTimelineCssUri}" rel="stylesheet" type="text/css" />
            <script nonce="${nonce}" src="${visTimelineJsUri}"></script>
            <style>
                body {
                    font-family: var(--vscode-editor-font-family);
                    font-size: var(--vscode-editor-font-size);
                    background-color: var(--vscode-editor-background);
                    color: var(--vscode-editor-foreground);
                    overflow: hidden;
                    display: flex;
                    flex-direction: column;
                    height: 100vh;
                    margin: 0;
                }
                .vis-content {
                    transform: translateY(0px) !important;
                }

                .vis-item.vis-background.track-activity-range{
                    height: 57px !important; 
                }

                .vis-item.vis-range.track-activity-range.vis-readonly{
                    top: 0 !important;
                }
                .vis-item.vis-range.track-activity-range.vis-editable{
                    top: 0 !important;
                }
                #timeline-wrapper { position: relative; flex-shrink: 0; }
                #timeline { border-bottom: 1px solid #666666; }
                #playhead {
                    position: absolute; top: 0; left: 50%;
                    margin-left: 3px;
                    width: 1px; height: 100%;
                    background-color: #5eeb34 !important;
                    z-index: 10; pointer-events: none;
                }
                #commit-info {
                    display: flex;
                    align-items: center;
                    padding-top: 5px;
                    padding-bottom: 5px;
                    color: #999;
                    flex-shrink: 0;
                }
                #commit-info-text {
                    flex: 1;
                    text-align: left;
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                #editor-container {
                    width: 100%;
                    flex-grow: 1;
                    border-top: 1px solid var(--vscode-panel-border, #666666);
                }
                #file-actions-panel {
                    padding: 8px;
                    border-top: 1px solid var(--vscode-panel-border, #666666);
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                }
                #file-actions-panel button {
                    background-color: #4f4f4f;
                    border: 1px solid #666;
                    color: #ccc;
                    padding: 4px 12px;
                    font-size: 13px;
                    cursor: pointer;
                    margin-left: 10px;
                    border-radius: 2px;
                }
                #file-actions-panel button:hover {
                    background-color: #5a5a5a;
                }
                .theme-select {
                    background-color: var(--vscode-dropdown-background);
                    color: var(--vscode-dropdown-foreground);
                    border: 1px solid var(--vscode-dropdown-border);
                    padding: 3px 6px;
                    border-radius: 2px;
                    font-family: inherit;
                    font-size: 12px;
                    cursor: pointer;
                    min-width: 150px;
                    outline: none;
                }
                .theme-select:focus {
                    border-color: var(--vscode-focusBorder);
                }
                .content-wrapper {
                    flex-grow: 1;
                    display: flex;
                    overflow: hidden;
                }
                .code-container { 
                    flex-grow: 1; 
                    height: 100%; 
                    display: flex; 
                    flex-direction: column;
                    overflow: hidden;
                }
                #diff-section {
                    border: 1px solid #555;
                    border-radius: 2px;
                    display: flex;
                    flex-direction: column;
                    min-height: 0;
                    overflow: hidden;
                }
                #diff-section.diff-mode-collapsed {
                    flex: 0 0 auto;
                    margin-bottom: 0;
                }
                #diff-section.diff-mode-collapsed #diff-editor-container {
                    display: none;
                }
                #diff-section.diff-mode-half {
                    flex: 1 1 50%;
                    margin-bottom: 6px;
                }
                #diff-section.diff-mode-full {
                    flex: 1 1 100%;
                    margin-bottom: 0;
                }
                #diff-editor-container {
                    width: 100%;
                    flex: 1 1 0;
                    min-height: 0;
                    border-top: 1px solid var(--vscode-panel-border, #333);
                }
                .code-container.diff-mode-full #editor-container {
                    display: none;
                }
                .code-container.diff-mode-half #editor-container {
                    flex: 1 1 50%;
                    min-height: 0;
                }
                .code-container.diff-mode-collapsed #editor-container {
                    flex: 1 1 100%;
                    min-height: 0;
                }
                #diff-header {
                    display: flex;
                    align-items: center;
                    background-color: var(--vscode-panel-background, #3c3d36);
                    color: var(--vscode-foreground, #ccc);
                    padding: 7px 10px;
                    cursor: pointer;
                    user-select: none;
                    flex-shrink: 0;
                }
                #diff-header:hover {
                    background-color: var(--vscode-list-hoverBackground, #454640);
                }
                #diff-mode-icon {
                    display: inline-block;
                    width: 16px;
                    text-align: center;
                    margin-right: 6px;
                    font-size: 13px;
                }
                #diff-mode-hint {
                    font-size: 11px;
                    color: var(--vscode-descriptionForeground, #aaa);
                    padding: 2px 7px;
                    border-radius: 3px;
                    background: rgba(255, 255, 255, 0.06);
                    border: 1px solid rgba(255, 255, 255, 0.12);
                    white-space: nowrap;
                }
                #nav-buttons {
                    flex: 0 0 auto;
                    margin: 0 10px;
                    padding-left: 28px;
                }
                #commit-info .spacer {
                    flex: 1;
                }
                #nav-buttons button {
                    background-color: #4f4f4f;
                    border: 1px solid #666;
                    color: #ccc;
                    width: 28px;
                    height: 22px;
                    font-size: 14px;
                    line-height: 14px;
                    cursor: pointer;
                    margin-left: 5px;
                    border-radius: 2px;
                }
                #nav-buttons button:hover { background-color: #5a5a5a; }
                #nav-buttons button:disabled { background-color: #333; color: #666; cursor: not-allowed; }
                
                #diff-nav-buttons {
                    display: inline-block;
                }
                #diff-nav-buttons button {
                    background-color: #4f4f4f;
                    border: 1px solid #666;
                    color: #ccc;
                    width: 28px;
                    height: 22px;
                    font-size: 14px;
                    line-height: 14px;
                    cursor: pointer;
                    margin-left: 5px;
                    border-radius: 2px;
                }
                .summary-cell-right {
                    display: flex;
                    align-items: center;
                    justify-content: flex-end;
                }
                #diff-nav-buttons button:hover { background-color: #5a5a5a; }               
                
                pre { margin: 0; }
                #checkpoint-details {
                    display: none;
                    flex-shrink: 0;
                    padding: 10px;
                    border-bottom: 1px solid #555;
                    background-color: transparent;
                    color: #ccc;
                    border: 1px solid #555;
                    position: relative;
                    margin-bottom: 10px;
                }
                .checkpoint-content {
                    display: flex;
                    flex-direction: row;
                }
                .checkpoint-info {
                    flex: 70%;
                    padding-right: 10px;
                }
                .checkpoint-attachments {
                    flex: 30%;
                    border-left: 1px solid #555;
                    padding-left: 10px;
                }
                #checkpoint-details h3, #checkpoint-details h4 { margin-top: 0; }
                #checkpoint-details ul { padding-left: 20px; margin: 0; }
                #checkpoint-details li { margin-bottom: 5px; }
                #checkpoint-details p { white-space: pre-wrap; word-wrap: break-word; }
                .vis-item.track-activity-background {
                    border: none !important;
                    border-radius: 4px;
                    z-index: -1;
                }
                .vis-item.track-marker {
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border-color: #c300ffff;
                    background-color: #c300ffff;
                }
                .vis-item.deleted-marker {
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border: 2px solid #fb6251ff;
                    background-color: #fb6251ff;
                }
                .vis-item.restored-marker {
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border: 2px solid #c4c4c4ff;
                    background-color: #c4c4c4ff;
                }
                .vis-item.commit-marker {           
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border: 2px solid #349feb;
                    background-color: #349feb;
                }
                .vis-item.checkpoint-marker {
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border: 2px solid #eb8f34;
                    background-color: #eb8f34;
                }
                .vis-item.renamed-marker {
                    width: 1px;
                    height: 40px;
                    bottom: 42px;
                    border: 2px solid #2200ffff;
                    background-color: #2200ffff;
                }
                .vis-item.vis-selected.renamed-marker {
                    border-color: #00e5ff !important;
                    background-color: #00e5ff !important;
                }
                .vis-item.vis-selected .vis-dot {
                    border-color: #5eeb34 !important;
                    background-color: #5eeb34 !important;
                }
                    .vis-item.vis-selected.commit-marker {
                    border-color: #5eeb34 !important;
                    background-color: #5eeb34 !important;
                }
                
                .vis-item.vis-selected.deleted-marker .vis-dot {
                    border-color: #ff1900 !important;
                    background-color: #ff1900 !important;
                }
                .vis-item.vis-selected.deleted-marker {
                    border: 2px solid #ff1900ff ;
                    background-color: #ff1900ff !important;
                }
                
                .vis-item.vis-selected.restored-marker .vis-dot {
                    border-color: #ffffffff !important; 
                    background-color: #ffffff !important;
                }
                .vis-item.vis-selected.restored-marker {
                    border: 2px solid #ffffff;
                    background-color: #ffffff !important;
                }

                .vis-item.vis-selected.checkpoint-marker .vis-dot {
                    border-color: #fbfb00ff !important; 
                    background-color: #fbfb00ff  !important;
                }
                .vis-item.vis-selected.checkpoint-marker {
                    border: 2px solid #fbfb00ff;
                    background-color: #fbfb00ff  !important;
                }
                
                .vis-time-axis .vis-text { color: #ddd !important; }
                .vis-time-axis .vis-grid.vis-minor { border-color: #444; }
                .vis-time-axis .vis-grid.vis-major { border-color: #666; }
                summary { 
                    display: flex;
                    align-items: center;
                    background-color: var(--vscode-panel-background, #3c3d36);
                    color: var(--vscode-foreground, #ccc);
                    padding: 4px;
                    cursor: pointer;
                    user-select: none;
                }
                .summary-cell-left, .summary-cell-center, .summary-cell-right {
                    flex: 1;
                }
                .summary-cell-center {
                    text-align: center;
                }

                #refresh-btn {
                    background-color: #4f4f4f;
                    border: 1px solid #666;
                    color: #ccc;
                    width: 28px;
                    height: 22px;
                    font-size: 14px;
                    line-height: 14px;
                    cursor: pointer;
                    border-radius: 2px;
                }
                #info-panel { 
                    position: absolute; 
                    top: 5px; 
                    right: 5px; 
                    z-index: 10; 
                    background: var(--vscode-editorWidget-background, #252526); 
                    border: 1px solid var(--vscode-editorWidget-border, #454545); 
                    padding: 6px 10px; 
                    border-radius: 3px; 
                    font-size: 11px; 
                    color: var(--vscode-editor-foreground); 
                    opacity: 0.9;
                    pointer-events: none; /* Пропускать клики сквозь панель, если нужно, или уберите это свойство */
                }
                .info-row { display: flex; justify-content: space-between; margin-bottom: 2px; }
                .info-key { font-weight: normal; margin-right: 15px; color: var(--vscode-textPreformat-foreground, #ce9178); }
                .info-desc { color: var(--vscode-descriptionForeground, #cccccc); }
            </style>
        </head>
        <body>
            <div id="history-mode-controls" style="padding: 8px; border-bottom: 1px solid #666;">
                <label style="margin-right: 20px;">
                    <input type="radio" name="historyMode" value="track" ${historyMode === 'track' ? 'checked' : ''}> 
                    ${i18n.trackHistoryOnly}
                </label>
                <label>
                    <input type="radio" name="historyMode" value="full" ${historyMode === 'full' ? 'checked' : ''}> 
                    ${i18n.fullFileHistory}
                </label>
            </div>
            <div id="timeline-wrapper">
                <div id="info-panel">
                    <div class="info-row"><span class="info-key">${i18n.lmbDrag}</span><span class="info-desc">${i18n.moveTime}</span></div>
                    <div class="info-row"><span class="info-key">${i18n.scroll}</span><span class="info-desc">${i18n.timeZoom}</span></div>
                </div>
                <div id="timeline"></div>
                <div id="playhead"></div>
            </div>            
            <div id="commit-info">
                <span id="commit-info-text">${i18n.awaitingData}</span>
                <div id="nav-buttons">
                    <button id="prev-commit" title="${i18n.prevCommit}"><</button>                    
                    <button id="next-commit" title="${i18n.nextCommit}">></button>
                </div>
                <div class="spacer"></div>
                <button id="refresh-btn" title="${i18n.refresh}" >↻</button>
            </div>        
            <div id="checkpoint-details"></div>
            <div class="content-wrapper">                
                <div class="code-container diff-mode-half">
                    <div id="diff-section" class="diff-mode-half">
                        <div id="diff-header" title="${i18n.diffToggleTitle}">
                            <div class="summary-cell-left">
                                <span id="diff-mode-icon">▾</span><span>${i18n.showChangesDiff}</span>
                            </div>
                            <div class="summary-cell-center">
                                <div id="diff-nav-buttons">
                                    <button id="prev-change" title="${i18n.prevChange}">↑</button>
                                    <button id="next-change" title="${i18n.nextChange}">↓</button>
                                </div>
                            </div>
                            <div class="summary-cell-right">
                                <span id="diff-mode-hint">${i18n.diffModeHalf}</span>
                            </div>
                        </div>
                        <div id="diff-editor-container"></div>
                    </div>
                    <div id="editor-container"></div>                    
                </div>
                               
            </div>
            <div id="file-actions-panel">
                <div class="panel-left">
                    <select id="theme-selector" class="theme-select" title="${i18n.changeEditorTheme}">
                        </select>
                </div>
                <div class="panel-right">
                    <button id="select-compare-btn">${i18n.selectForCompare}</button>
                    <button id="compare-btn" style="display: none;">${i18n.compareWithSelected}</button>
                    <button id="cancel-compare-btn" style="display: none;">${i18n.cancelCompare}</button>
                    <button id="save-as-btn">${i18n.save}</button>
                    <button id="create-track-btn">${i18n.createTrackFromVersion}</button>                
                </div>
            </div>            
            <script nonce="${nonce}" src="${monacoLoaderUri}"></script>
            <script nonce="${nonce}">
                const vscode = acquireVsCodeApi();
                const i18n = ${JSON.stringify(i18n)};
                const timelineData = ${timelineJson};
                const initialLanguage = '${language}';
                let historyMode = '${historyMode}';
                let currentTheme = '${currentSyntaxTheme}';                
                let editor;
                let diffEditor;
                const timelineContainer = document.getElementById('timeline');
                const checkpointDetailsView = document.getElementById('checkpoint-details');
                const commitInfoView = document.getElementById('commit-info-text');
                const prevCommitBtn = document.getElementById('prev-commit');
                const nextCommitBtn = document.getElementById('next-commit');
                const prevChangeBtn = document.getElementById('prev-change');
                const nextChangeBtn = document.getElementById('next-change');
                const refreshBtn = document.getElementById('refresh-btn');
                const themeSelector = document.getElementById('theme-selector');
                timelineContainer.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                });
                let currentCommitId = null;
                let currentTimestamp = null;
                let firstSelectionForCompare = null;
                let currentCheckpointId = null;
                let activeTimelineItemId = null;
                let sortedItems = [];
                let currentItemIndex = -1;                
                let initialJumpPerformed = false;
                let currentDiffIndex = -1;
                const PALETTES = {
                    'chronex': {
                        dark: {
                            comment: '#a4a4a4', string: '#ca78ce', regexp: '#ff6bc6',
                            keyword: '#11c900', number: '#d97203', 
                            function: '#464beb',
                            variable: '#779bff', parameter: '#ff9eff',
                            type: '#2572b6', class: '#c9924e', interface: '#ff79c6',
                            keywordControl: '#0059ff', operator: '#58c02f'
                        },
                        light: {
                            comment: '#747474', string: '#9915a3', regexp: '#c33f8c',
                            keyword: '#00900e', number: '#a16203', 
                            function: '#363ab5',
                            variable: '#275198', parameter: '#c71585',
                            type: '#0339a5', class: '#997626', interface: '#8b008b',
                            keywordControl: '#052f91', operator: '#127513'
                        }
                    },
                    'monokai': {
                        dark: {
                            comment: '#75715E', string: '#E6DB74', regexp: '#E6DB74',
                            keyword: '#F92672', number: '#AE81FF', 
                            function: '#A6E22E',
                            variable: '#F8F8F2', parameter: '#FD971F',
                            type: '#66D9EF', class: '#66D9EF', interface: '#66D9EF',
                            keywordControl: '#F92672', operator: '#F92672'
                        },
                        light: {
                            comment: '#5f5c4b', string: '#dcb800', regexp: '#dcb800',
                            keyword: '#d90057', number: '#8347ff', 
                            function: '#6ea802',
                            variable: '#333333', parameter: '#e67e00',
                            type: '#008cc9', class: '#008cc9', interface: '#008cc9',
                            keywordControl: '#d90057', operator: '#d90057'
                        }
                    }
                };
                const availableThemes = [
                    { label: 'Auto (Default)', id: 'auto' },
                    { label: 'Chronex (Custom)', id: 'chronex' },
                    { label: 'Monokai', id: 'monokai' },
                    { label: 'VS Dark (Native)', id: 'vs-dark' },
                    { label: 'VS Light (Native)', id: 'vs' }
                ];                
                require.config({ paths: { 'vs': \`${monacoBaseUriStr}\` }});
                require(['vs/editor/editor.main'], function() {
                    let diffProviderOverride = undefined;
                    try {
                        const diffComputersModule = require('vs/editor/common/diff/linesDiffComputers');
                        const standaloneServicesModule = require('vs/editor/standalone/browser/standaloneServices');
                        if (diffComputersModule && diffComputersModule.linesDiffComputers) {
                            const diffComputer = diffComputersModule.linesDiffComputers.getDefault();
                            const mainThreadDiffProviderFactory = {
                                createDiffProvider: function() {
                                    return {
                                        onDidChange: function() { return { dispose: function() {} }; },
                                        computeDiff: async function(original, modified, options) {
                                            if (original.isDisposed() || modified.isDisposed()) {
                                                return { identical: true, quitEarly: false, changes: [], moves: [] };
                                            }
                                            const originalLines = original.getLinesContent();
                                            const modifiedLines = modified.getLinesContent();
                                            const result = diffComputer.computeDiff(originalLines, modifiedLines, {
                                                ignoreTrimWhitespace: !!(options && options.ignoreTrimWhitespace),
                                                maxComputationTimeMs: (options && typeof options.maxComputationTimeMs === 'number') ? options.maxComputationTimeMs : 5000,
                                                computeMoves: !!(options && options.computeMoves)
                                            });
                                            let identical = result.changes.length === 0;
                                            if (identical) {
                                                identical = originalLines.length === modifiedLines.length &&
                                                    originalLines.every((line, idx) => line === modifiedLines[idx]);
                                            }
                                            return {
                                                identical: identical,
                                                quitEarly: !!result.hitTimeout,
                                                changes: result.changes,
                                                moves: result.moves || []
                                            };
                                        }
                                    };
                                }
                            };
                            diffProviderOverride = { diffProviderFactoryService: mainThreadDiffProviderFactory };
                            if (standaloneServicesModule && standaloneServicesModule.StandaloneServices) {
                                standaloneServicesModule.StandaloneServices.initialize(diffProviderOverride);
                            }
                        }
                    } catch (e) {
                        console.error('[Chronex] Failed to initialize main-thread diff provider:', e);
                    }
                    function registerFunctionHighlighter() {
                        const legend = { tokenTypes: ['function'], tokenModifiers: [] };
                        const funcPatterns = {
                            'python': 'def\\\\s+([a-zA-Z_]\\\\w*)',
                            'javascript': 'function\\\\s+([a-zA-Z_$]\\\\w*)',
                            'typescript': 'function\\\\s+([a-zA-Z_$]\\\\w*)',
                            'go': 'func\\\\s+([a-zA-Z_]\\\\w*)',
                            'rust': 'fn\\\\s+([a-zA-Z_]\\\\w*)',
                            'c': '\\\\b\\\\w+\\\\s+([a-zA-Z_]\\\\w*)\\\\s*\\\\(',
                            'cpp': '\\\\b\\\\w+\\\\s+([a-zA-Z_]\\\\w*)\\\\s*\\\\('
                        };
                        Object.keys(funcPatterns).forEach(langId => {
                            monaco.languages.registerDocumentSemanticTokensProvider(langId, {
                                getLegend: function() { return legend; },
                                provideDocumentSemanticTokens: function(model) {
                                    const lines = model.getLinesContent();
                                    const data = [];
                                    const regex = new RegExp(funcPatterns[langId], 'g');
                                    for (let i = 0; i < lines.length; i++) {
                                        const line = lines[i];
                                        let match;
                                        regex.lastIndex = 0; 
                                        while ((match = regex.exec(line)) !== null) {
                                            const funcName = match[1];
                                            if (!funcName) continue;
                                            const startChar = match.index + match[0].indexOf(funcName);
                                            data.push({ line: i, startChar: startChar, length: funcName.length, tokenType: 0, tokenModifiers: 0 });
                                        }
                                    }
                                    const pushData = [];
                                    let prevLine = 0; let prevStart = 0;
                                    data.forEach(token => {
                                        const deltaLine = token.line - prevLine;
                                        const deltaStart = (deltaLine === 0) ? (token.startChar - prevStart) : token.startChar;
                                        pushData.push(deltaLine, deltaStart, token.length, token.tokenType, token.tokenModifiers);
                                        prevLine = token.line; prevStart = token.startChar;
                                    });
                                    return { data: new Uint32Array(pushData) };
                                },
                                releaseDocumentSemanticTokens: function() {}
                            });
                        });
                    }
                    registerFunctionHighlighter();
                    availableThemes.forEach(theme => {
                        const option = document.createElement('option');
                        option.value = theme.id;
                        option.textContent = theme.label;
                        if (theme.id === currentTheme) {
                            option.selected = true;
                        }
                        themeSelector.appendChild(option);
                    });

                    themeSelector.addEventListener('change', (e) => {
                        applyTheme(e.target.value);
                    });

                    function applyTheme(themeId) {
                        currentTheme = themeId;
                        
                        const styles = getComputedStyle(document.documentElement);                        
                        const isHighContrast = document.body.classList.contains('vscode-high-contrast');
                        const isDark = document.body.classList.contains('vscode-dark');
                        
                        let baseTheme = 'vs';
                        if (isHighContrast) baseTheme = 'hc-black';
                        else if (isDark) baseTheme = 'vs-dark';
                        if (['vs', 'vs-dark', 'hc-black'].includes(themeId)) {
                            monaco.editor.setTheme(themeId);
                            save(themeId);
                            return;
                        }
                        if (themeId === 'auto') {
                            monaco.editor.setTheme(baseTheme);
                            save(themeId);
                            return;
                        }
                        const palette = PALETTES[themeId];
                        if (palette) {
                            const colors = isDark ? palette.dark : palette.light;                            
                            const bg = styles.getPropertyValue('--vscode-editor-background').trim();
                            const fg = styles.getPropertyValue('--vscode-editor-foreground').trim();
                            monaco.editor.defineTheme('custom-dynamic', {
                                base: baseTheme,
                                inherit: true,
                                rules: [
                                    { token: 'comment', foreground: colors.comment },
                                    { token: 'string', foreground: colors.string },
                                    { token: 'keyword', foreground: colors.keyword },
                                    { token: 'number', foreground: colors.number },
                                    { token: 'variable', foreground: colors.variable },
                                    { token: 'type', foreground: colors.type },
                                    { token: 'class', foreground: colors.class },
                                    { token: 'function', foreground: colors.function },
                                    { token: 'entity.name.function', foreground: colors.function },
                                    { token: 'identifier', foreground: colors.variable },
                                    { token: 'type.identifier', foreground: colors.variable },
                                    { token: 'delimiter', foreground: fg }
                                ],
                                colors: {
                                    'editor.background': bg,
                                    'editor.foreground': fg,
                                    'editor.lineHighlightBorder': '#00000000',
                                    'editorOverviewRuler.border': '#00000000',
                                    'diffEditor.insertedLineBackground': isDark ? '#2ea04338' : '#2ea0432e',
                                    'diffEditor.insertedTextBackground': isDark ? '#2ea04366' : '#2ea04355',
                                    'diffEditor.removedLineBackground': isDark ? '#f8514938' : '#f851492e',
                                    'diffEditor.removedTextBackground': isDark ? '#f8514966' : '#f8514955',
                                    'diffEditorGutter.insertedLineBackground': isDark ? '#2ea04355' : '#2ea04344',
                                    'diffEditorGutter.removedLineBackground': isDark ? '#f8514955' : '#f8514944'
                                }
                            });
                            monaco.editor.setTheme('custom-dynamic');
                        }                        
                        save(themeId);
                    }
                    
                    function save(id) {
                        vscode.postMessage({ command: 'saveSetting', payload: { key: 'syntaxTheme', value: id } });
                    }
                    applyTheme(currentTheme);
                    window.addEventListener('message', event => {
                        const message = event.data;
                        if (message.command === 'updateTheme') {
                            applyTheme(currentTheme);
                        }
                    });
                    const editorContainer = document.getElementById('editor-container');
                    const diffEditorContainer = document.getElementById('diff-editor-container');
                    
                    if (!editorContainer || !diffEditorContainer) {
                        return;
                    }

                    try {
                        editor = monaco.editor.create(editorContainer, {
                            value: '', 
                            readOnly: true, 
                            automaticLayout: true, 
                            language: initialLanguage,
                            scrollBeyondLastLine: true, 
                            minimap: { enabled: true},
                            enableCommandService: true
                        }, diffProviderOverride);

                        diffEditor = monaco.editor.createDiffEditor(diffEditorContainer, {
                            originalEditable: false, 
                            readOnly: true, 
                            automaticLayout: true,
                            enableSplitViewResizing: false,
                            scrollBeyondLastLine: true, 
                            minimap: { enabled: false }, 
                            renderSideBySide: true,
                            renderIndicators: true,
                            renderOverviewRuler: true,
                            ignoreTrimWhitespace: false,
                            enableCommandService: true
                        }, diffProviderOverride);
                        prevChangeBtn.disabled = true;
                        nextChangeBtn.disabled = true;

                        const diffSection = document.getElementById('diff-section');
                        const diffHeader = document.getElementById('diff-header');
                        const codeContainer = document.querySelector('.code-container');
                        const diffModeIcon = document.getElementById('diff-mode-icon');
                        const diffModeHint = document.getElementById('diff-mode-hint');
                        const DIFF_MODES = ['collapsed', 'half', 'full'];
                        let diffModeIndex = 1; // start at 'half'

                        const applyDiffMode = (mode) => {
                            const classes = ['diff-mode-collapsed', 'diff-mode-half', 'diff-mode-full'];
                            if (diffSection) {
                                diffSection.classList.remove(...classes);
                                diffSection.classList.add('diff-mode-' + mode);
                            }
                            if (codeContainer) {
                                codeContainer.classList.remove(...classes);
                                codeContainer.classList.add('diff-mode-' + mode);
                            }
                            if (diffModeIcon) {
                                diffModeIcon.textContent = mode === 'collapsed' ? '▸' : (mode === 'half' ? '▾' : '⤢');
                            }
                            if (diffModeHint) {
                                diffModeHint.textContent = mode === 'collapsed'
                                    ? i18n.diffModeCollapsed
                                    : (mode === 'half' ? i18n.diffModeHalf : i18n.diffModeFull);
                            }
                            requestAnimationFrame(() => {
                                if (diffEditor && mode !== 'collapsed') {
                                    diffEditor.layout();
                                }
                                if (editor && mode !== 'full') {
                                    editor.layout();
                                }
                            });
                        };

                        if (diffHeader) {
                            diffHeader.addEventListener('click', (e) => {
                                if (e.target && e.target.closest && e.target.closest('#diff-nav-buttons')) {
                                    return;
                                }
                                diffModeIndex = (diffModeIndex + 1) % DIFF_MODES.length;
                                applyDiffMode(DIFF_MODES[diffModeIndex]);
                            });
                        }
                        applyDiffMode('half');

                        const revealChange = (index) => {
                            const changes = diffEditor.getLineChanges();
                            if (!changes || changes.length === 0 || index < 0 || index >= changes.length) {
                                return;
                            }
                            const change = changes[index];
                            diffEditor.getModifiedEditor().revealLinesInCenter(change.modifiedStartLineNumber, change.modifiedEndLineNumber);
                        };

                        const updateNavButtons = () => {
                            const changes = diffEditor.getLineChanges();
                            prevChangeBtn.disabled = !(changes && changes.length > 0);
                            nextChangeBtn.disabled = !(changes && changes.length > 0);
                        };

                        diffEditor.onDidUpdateDiff(() => {
                            const changes = diffEditor.getLineChanges();
                            updateNavButtons();
                            if (changes && changes.length > 0 && !initialJumpPerformed) {
                                currentDiffIndex = 0;
                                revealChange(currentDiffIndex);
                                initialJumpPerformed = true;
                            }
                        });

                        prevChangeBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const changes = diffEditor.getLineChanges();
                            if (!changes || changes.length === 0) return;
                            currentDiffIndex--;
                            if (currentDiffIndex < 0) {
                                currentDiffIndex = changes.length - 1;
                            }
                            revealChange(currentDiffIndex);
                        });

                        nextChangeBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const changes = diffEditor.getLineChanges();
                            if (!changes || changes.length === 0) return;
                            currentDiffIndex++;
                            if (currentDiffIndex >= changes.length) {
                                currentDiffIndex = 0;
                            }
                            revealChange(currentDiffIndex);
                        });

                        if (timelineData.commits.length > 0 || timelineData.checkpoints.length > 0) {
                            const initialWindow = timeline.getWindow();
                            const centerTime = (initialWindow.start.getTime() + initialWindow.end.getTime()) / 2;
                            requestDataForTime(centerTime);
                        }
                    } catch (error) {
                        console.error('Failed to initialize Monaco Editors:', error);
                    }
                });

                const saveAsBtn = document.getElementById('save-as-btn');
                const createTrackBtn = document.getElementById('create-track-btn');
                const selectCompareBtn = document.getElementById('select-compare-btn');
                const compareBtn = document.getElementById('compare-btn');
                const cancelCompareBtn = document.getElementById('cancel-compare-btn');

                saveAsBtn.addEventListener('click', () => {
                    if (editor) {
                        vscode.postMessage({
                            command: 'saveFileAs',
                            content: editor.getValue()
                        });
                    }
                });

                createTrackBtn.addEventListener('click', () => {
                    if (currentCommitId) {
                        vscode.postMessage({
                            command: 'createTrackFromCommit',
                            commitId: currentCommitId
                        });
                    }
                });

                selectCompareBtn.addEventListener('click', () => {
                    if (currentCommitId && currentTimestamp) {
                        vscode.postMessage({
                            command: 'selectForCompare',
                            commitId: currentCommitId,
                            timestamp: currentTimestamp
                        });
                    }
                });

                compareBtn.addEventListener('click', () => {
                    if (firstSelectionForCompare && currentCommitId && currentTimestamp) {
                        vscode.postMessage({
                            command: 'compareWithSelected',
                            commitId: currentCommitId,
                            timestamp: currentTimestamp
                        });
                    }
                });

                cancelCompareBtn.addEventListener('click', () => {
                    vscode.postMessage({ command: 'cancelCompare' });
                });
                
                function updateCompareButtons() {
                    if (firstSelectionForCompare) {
                        selectCompareBtn.style.display = 'none';
                        cancelCompareBtn.style.display = 'inline-block';
                        if (currentCommitId && currentCommitId !== firstSelectionForCompare) {
                            compareBtn.style.display = 'inline-block';
                        } else {
                            compareBtn.style.display = 'none';
                        }
                    } else {
                        selectCompareBtn.style.display = 'inline-block';
                        cancelCompareBtn.style.display = 'none';
                        compareBtn.style.display = 'none';
                    }
                }

                function closeCheckpointDetails() {
                    checkpointDetailsView.style.display = 'none';
                    currentCheckpointId = null;
                    updateTimelineSelection();
                }

                function debounce(func, wait) {
                    let timeout;
                    return function executedFunction(...args) {
                        const later = () => { clearTimeout(timeout); func(...args); };
                        clearTimeout(timeout);
                        timeout = setTimeout(later, wait);
                    };
                }

                const items = new vis.DataSet();
                timelineData.trackActivityPeriods.forEach(period => {
                    // console.log("period is ", period)
                    const endTime = period.endTime || Date.now();
                    items.add({
                        id: \`activity-\${period.trackId}-\${period.startTime}\`,
                        start: new Date(period.startTime),
                        end: new Date(endTime),
                        type: 'range',
                        className: 'track-activity-range',
                        title: \`\${i18n.trackLabel || 'Track:'} \${period.trackName}\`,
                        group: 'activity',
                        style: \`background-color: \${period.color}; height: 57px !important; opacity: 0.3; border-left: 3px solid #FFFFFF;\`
                    });
                });

                timelineData.commits.forEach(c => items.add({
                    id: c.commitId, 
                    start: new Date(c.timestamp), 
                    type: 'point', 
                    className: 'commit-marker', 
                    title: (i18n.commitAt || 'Commit at:') + ' ' + new Date(c.timestamp).toLocaleString(),
                    group: 'commits'
                }));

                timelineData.deletedCommits.forEach(c => items.add({
                    id: c.commitId, 
                    start: new Date(c.timestamp), 
                    type: 'point', 
                    className: 'deleted-marker', 
                    title: (i18n.fileDeletedAt || 'File Deleted at:') + ' ' + new Date(c.timestamp).toLocaleString(),
                    group: 'commits' 
                }));

                timelineData.restoredCommits.forEach(c => items.add({
                    id: c.commitId, 
                    start: new Date(c.timestamp), 
                    type: 'point', 
                    className: 'restored-marker',
                    title: (i18n.fileRestoredAt || 'File Restored at:') + ' ' + new Date(c.timestamp).toLocaleString(),
                    group: 'commits' 
                }));
                if (timelineData.renamedCommits) {
                    timelineData.renamedCommits.forEach(c => {
                        const oldName = c.oldPath ? c.oldPath.split(/[\\/]/).pop() : '[unknown]';
                        const newName = c.newPath ? c.newPath.split(/[\\/]/).pop() : '[unknown]';
                        const title = \`\${i18n.fileRenamedAt || 'Renamed:'} '\${oldName}' -> '\${newName}' (\${new Date(c.timestamp).toLocaleString()})\`;

                        items.add({
                            id: c.commitId, 
                            start: new Date(c.timestamp), 
                            type: 'point', 
                            className: 'renamed-marker',
                            title: title,
                            group: 'commits'
                        });
                    });
                }

                const uniqueCheckpoints = [];
                const seenCheckpointIds = new Set();
                timelineData.checkpoints.forEach(c => {
                    if (!seenCheckpointIds.has(c.id)) {
                        items.add({
                            id: c.id, 
                            start: new Date(c.createdAt), 
                            type: 'point', 
                            className: 'checkpoint-marker', 
                            title: \`Checkpoint: \${c.name}\`,
                            group: 'checkpoints',
                            trackId: c.trackId
                        });
                        seenCheckpointIds.add(c.id);
                    }
                });

                sortedItems = items.get()
                    .filter(item => item.group === 'commits' || item.group === 'checkpoints')
                    .sort((a, b) => new Date(a.start) - new Date(b.start));
                
                const timelineOptions = {
                    stack: false,
                    minHeight: '100px',
                    maxHeight: '100px',
                    selectable: true,
                    zoomMin: 1000 * 300,
                    showCurrentTime: false,
                    verticalScroll: false,
                    editable: {
                        updateTime: true, 
                        add: false,      
                        remove: false,    
                        updateGroup: false
                    },
                    onMoving: function(item, callback) {
                        if (item.group === 'checkpoints') {
                            callback(item);
                        } else {
                            callback(null);
                        }
                    }
                };
                const timeline = new vis.Timeline(timelineContainer, items, timelineOptions);

                items.on('update', (event, properties) => {
                    const itemData = properties.data[0];
                    if (itemData) {
                        const itemId = itemData.id;
                        const newTimestamp = new Date(itemData.start).getTime();
                        const item = items.get(itemId);

                        if (item && item.group === 'checkpoints') {
                            // console.log(\`[WebView] Checkpoint moved. ID: \${itemId}, New Time: \${newTimestamp}\`);
                            vscode.postMessage({
                                command: 'updateCheckpointTimestamp',
                                checkpointId: itemId,
                                timestamp: newTimestamp
                            });
                        }
                    }
                });

                function updateTimelineSelection() {
                    let selection = [];
                    
                    if (currentCommitId) {
                        selection.push(currentCommitId);
                    }
                    
                    if (currentCheckpointId) {
                        selection.push(currentCheckpointId);
                    }
                    
                    timeline.setSelection(selection, { focus: false });
                }

                function requestDataForTime(centerTime) {
                    const allItems = items.get({ filter: item => item.group === 'commits' || item.group === 'checkpoints' });
                    if (allItems.length === 0) return;
                    
                    let closestItem = allItems.reduce((prev, curr) => {
                        return (Math.abs(new Date(curr.start).getTime() - centerTime) < Math.abs(new Date(prev.start).getTime() - centerTime) ? curr : prev);
                    });
                    
                    if (closestItem) {
                        activeTimelineItemId = closestItem.id;
                        
                        if (closestItem.group === 'commits' && closestItem.id !== currentCommitId) {
                            currentCommitId = closestItem.id;
                            currentCheckpointId = null;
                            closeCheckpointDetails();
                            vscode.postMessage({ command: 'getDataForCommit', commitId: closestItem.id });
                        } else if (closestItem.group === 'checkpoints') {
                            currentCheckpointId = closestItem.id;
                            vscode.postMessage({ command: 'getCheckpointDetails', checkpointId: closestItem.id });
                            
                            const commitItems = items.get({ filter: item => item.group === 'commits' });
                            const checkpointTime = new Date(closestItem.start).getTime();
                            const closestCommit = commitItems.reduce((prev, curr) => {
                                const currTime = new Date(curr.start).getTime();
                                if (currTime <= checkpointTime) {
                                    return (!prev || (currTime > new Date(prev.start).getTime()) ? curr : prev);
                                }
                                return prev;
                            }, null);
                            
                            if (closestCommit && closestCommit.id !== currentCommitId) {
                                currentCommitId = closestCommit.id;
                                vscode.postMessage({ command: 'getDataForCommit', commitId: closestCommit.id });
                            }
                        }
                        
                        currentItemIndex = sortedItems.findIndex(item => item.id === activeTimelineItemId);
                        updateNavButtons();                        
                        updateTimelineSelection();
                    }
                }

                timeline.on('click', function(properties) {
                    const itemId = properties.item;
                    if (!itemId) {
                        currentCheckpointId = null;
                        closeCheckpointDetails();
                        updateTimelineSelection();
                        return;
                    }

                    if (!itemId || itemId.startsWith('activity-')) {
                        if (!itemId) {
                            currentCheckpointId = null;
                            closeCheckpointDetails();
                            updateTimelineSelection();
                        }
                        return;
                    }
                    
                    const clickedItem = items.get(itemId);
                    
                    activeTimelineItemId = clickedItem.id;                    
                    
                    if (clickedItem.group === 'checkpoints') {
                        if (clickedItem.id === currentCheckpointId) {
                            currentCheckpointId = null;
                            closeCheckpointDetails();
                        } else {
                            currentCheckpointId = clickedItem.id;
                            // console.log('[WebView] Requesting details for checkpoint ID:', clickedItem.id);
                            vscode.postMessage({ command: 'getCheckpointDetails', checkpointId: clickedItem.id });                            
                            const commitItems = items.get({ filter: item => item.group === 'commits' });
                            const checkpointTime = new Date(clickedItem.start).getTime();
                            const closestCommit = commitItems.reduce((prev, curr) => {
                                const currTime = new Date(curr.start).getTime();
                                if (currTime <= checkpointTime) {
                                    return (!prev || (currTime > new Date(prev.start).getTime()) ? curr : prev);
                                }
                                return prev;
                            }, null);
                            
                            if (closestCommit && closestCommit.id !== currentCommitId) {
                                currentCommitId = closestCommit.id;
                                vscode.postMessage({ command: 'getDataForCommit', commitId: closestCommit.id });
                            }
                        }
                    } else if (clickedItem.group === 'commits') {
                        currentCheckpointId = null;
                        closeCheckpointDetails();
                        
                        if (clickedItem.id !== currentCommitId) {
                            currentCommitId = clickedItem.id;
                            vscode.postMessage({ command: 'getDataForCommit', commitId: clickedItem.id });
                        }
                    }
                    
                    currentItemIndex = sortedItems.findIndex(item => item.id === activeTimelineItemId);
                    updateNavButtons();
                    
                    updateTimelineSelection();
                    
                    const itemTime = new Date(clickedItem.start).getTime();
                    const window = timeline.getWindow();
                    const interval = window.end.getTime() - window.start.getTime();
                    timeline.setWindow(itemTime - interval / 2, itemTime + interval / 2);
                });

                function navigateToItem(itemId) {
                    if (!itemId) return;
                    const item = items.get(itemId);
                    if (!item) return;
                    
                    activeTimelineItemId = item.id;
                    
                    const itemTime = new Date(item.start).getTime();
                    const window = timeline.getWindow();
                    const interval = window.end.getTime() - window.start.getTime();
                    timeline.setWindow(itemTime - interval / 2, itemTime + interval / 2, { animation: true });
                    
                    if (item.group === 'commits') {
                        currentCheckpointId = null;
                        closeCheckpointDetails();
                        
                        if (item.id !== currentCommitId) {
                            currentCommitId = item.id;
                            vscode.postMessage({ command: 'getDataForCommit', commitId: item.id });
                        }
                    } else if (item.group === 'checkpoints') {
                        currentCheckpointId = item.id;
                        vscode.postMessage({ command: 'getCheckpointDetails', checkpointId: item.id });                        
                        const commitItems = items.get({ filter: item => item.group === 'commits' });
                        const checkpointTime = new Date(item.start).getTime();
                        const closestCommit = commitItems.reduce((prev, curr) => {
                            const currTime = new Date(curr.start).getTime();
                            if (currTime <= checkpointTime) {
                                return (!prev || (currTime > new Date(prev.start).getTime()) ? curr : prev);
                            }
                            return prev;
                        }, null);
                        
                        if (closestCommit && closestCommit.id !== currentCommitId) {
                            currentCommitId = closestCommit.id;
                            vscode.postMessage({ command: 'getDataForCommit', commitId: closestCommit.id });
                        }
                    }
                    
                    currentItemIndex = sortedItems.findIndex(i => i.id === activeTimelineItemId);
                    updateNavButtons();                    
                    updateTimelineSelection();
                }

                function updateNavButtons() {
                    prevCommitBtn.disabled = (currentItemIndex <= 0);
                    nextCommitBtn.disabled = (currentItemIndex >= sortedItems.length - 1);
                }

                prevCommitBtn.addEventListener('click', () => {
                    if (currentItemIndex > 0) {
                        navigateToItem(sortedItems[currentItemIndex - 1].id);
                    }
                });

                nextCommitBtn.addEventListener('click', () => {
                    if (currentItemIndex < sortedItems.length - 1) {
                        navigateToItem(sortedItems[currentItemIndex + 1].id);
                    }
                });

                document.querySelectorAll('input[name="historyMode"]').forEach(radio => {
                    radio.addEventListener('change', (e) => {
                        historyMode = e.target.value;
                        vscode.postMessage({
                            command: 'changeHistoryMode',
                            mode: historyMode,
                            trackId: '\${trackId}',
                            relativePath: '\${relativePath}'
                        });
                    });
                });

                refreshBtn.addEventListener('click', () => vscode.postMessage({ command: 'refreshHistory' }));

                const debouncedRequest = debounce(requestDataForTime, 250);
                timeline.on('rangechanged', function(properties) {
                    const centerTime = (properties.start.getTime() + properties.end.getTime()) / 2;
                    debouncedRequest(centerTime);
                });

                window.addEventListener('message', event => {
                    const message = event.data;
                    switch(message.command) {
                        case 'receiveData': {
                            const commitTimestamp = parseInt(message.commitId.split('-')[0], 10);
                            const commitDate = new Date(commitTimestamp);
                            commitInfoView.textContent = \`\${i18n.commitAt} \${commitDate.toLocaleString()}\`;
                            
                            currentCommitId = message.commitId;
                            currentTimestamp = message.timestamp;
                            
                            currentItemIndex = sortedItems.findIndex(c => c.id === message.commitId);
                            updateNavButtons();
                            updateTimelineSelection();
                            updateCompareButtons();
                            
                            if (editor && typeof message.modifiedContent === 'string') {
                                const model = editor.getModel();
                                if (model) {
                                    model.setValue(message.modifiedContent);
                                    if (message.language) monaco.editor.setModelLanguage(model, message.language);
                                }
                            }
                            
                            if (diffEditor) {
                                const originalContent = message.originalContent || '';
                                const modifiedContent = message.modifiedContent || '';
                                const language = message.language || 'plaintext';
                                const oldModel = diffEditor.getModel();
                                const originalModel = monaco.editor.createModel(originalContent, language);
                                const modifiedModel = monaco.editor.createModel(modifiedContent, language);
                                initialJumpPerformed = false;
                                diffEditor.setModel({
                                    original: originalModel,
                                    modified: modifiedModel
                                });
                                setTimeout(() => { diffEditor.layout(); }, 50);
                                if (oldModel) {
                                    if (oldModel.original) { oldModel.original.dispose(); }
                                    if (oldModel.modified) { oldModel.modified.dispose(); }
                                }
                            }

                            break;
                        }    
                        case 'receiveCheckpointDetails': {
                            const cp = message.checkpoint;
                            if (cp) {
                                currentCheckpointId = cp.id;
                                const escCpHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

                                const attachmentsHtml = cp.attachments.length > 0 
                                    ? cp.attachments.map(a => \`<li><a href="#" class="attachment-link" data-checkpoint-id="\${escCpHtml(cp.id)}">\${escCpHtml(a.storedFile)}</a></li>\`).join('') 
                                    : '<li>' + escCpHtml(i18n.none) + '</li>';
                                checkpointDetailsView.innerHTML = \`
                                    <button id="close-checkpoint-btn" title="${i18n.close}" style="position: absolute; top: 10px; right: 10px; cursor: pointer; background: transparent; border: none; color: #ccc; font-size: 20px; line-height: 1;">×</button>
                                    <div class="checkpoint-content">
                                        <div class="checkpoint-info">
                                            <div style="display: flex; align-items: center; justify-content: space-between;">
                                                <h3 id="checkpoint-name" style="flex-grow: 1; margin: 0;">\${escCpHtml(cp.name)}</h3>
                                                <div id="checkpoint-edit-form" style="display: none; width: 100%;">
                                                    <input type="text" id="checkpoint-name-input" value="\${escCpHtml(cp.name)}" style="width: 98%; font-size: 18px; margin-bottom: 5px;"/>
                                                </div>
                                                <div style="display: flex; gap: 5px; padding-bottom: 5px; padding-left: 5px;">
                                                    <button id="edit-checkpoint-btn" title="${i18n.edit}">✏️</button>
                                                    <button id="delete-checkpoint-btn" title="${i18n.delete}">🗑️</button>
                                                    <button id="save-checkpoint-btn" title="${i18n.save}" style="display: none;">✔️</button>
                                                    <button id="cancel-edit-btn" title="${i18n.cancel}" style="display: none;">❌</button>
                                                </div>
                                            </div>
                                            
                                            <div id="checkpoint-comment-display" style="white-space: pre-wrap; margin-top: 5px; width: 100%;">\${escCpHtml(cp.comment || i18n.noComment)}</div>
                                            <div id="checkpoint-comment-edit" style="display: none;">
                                                <textarea id="checkpoint-comment-textarea" style="width: calc(100% - 5px); font-size: 16px;" rows="3">\${escCpHtml(cp.comment || '')}</textarea>
                                            </div>
                                        </div>                                         
                                        <div class="checkpoint-attachments">
                                            <h4>${i18n.attachments}</h4>
                                            <ul>\${attachmentsHtml}</ul>
                                        </div>
                                    </div>                                    
                                \`;
                                
                                const nameDisplay = document.getElementById('checkpoint-name');
                                const commentDisplay = document.getElementById('checkpoint-comment-display');
                                const editForm = document.getElementById('checkpoint-edit-form');
                                const commentForm = document.getElementById('checkpoint-comment-edit');
                                const nameInput = document.getElementById('checkpoint-name-input');
                                const commentTextarea = document.getElementById('checkpoint-comment-textarea');

                                const editBtn = document.getElementById('edit-checkpoint-btn');
                                const deleteBtn = document.getElementById('delete-checkpoint-btn');
                                const saveBtn = document.getElementById('save-checkpoint-btn');
                                const cancelBtn = document.getElementById('cancel-edit-btn');
                                const closeBtn = document.getElementById('close-checkpoint-btn');

                                const toggleEditMode = (isEditing) => {
                                    nameDisplay.style.display = isEditing ? 'none' : 'block';
                                    commentDisplay.style.display = isEditing ? 'none' : 'block';
                                    editForm.style.display = isEditing ? 'block' : 'none';
                                    commentForm.style.display = isEditing ? 'block' : 'none';

                                    editBtn.style.display = isEditing ? 'none' : 'inline-block';
                                    deleteBtn.style.display = isEditing ? 'none' : 'inline-block';
                                    saveBtn.style.display = isEditing ? 'inline-block' : 'none';
                                    cancelBtn.style.display = isEditing ? 'inline-block' : 'none';
                                };

                                editBtn.addEventListener('click', () => toggleEditMode(true));
                                cancelBtn.addEventListener('click', () => toggleEditMode(false));
                                closeBtn.addEventListener('click', closeCheckpointDetails);
                                
                                deleteBtn.addEventListener('click', () => {
                                    vscode.postMessage({ command: 'deleteCheckpoint', checkpointId: cp.id });
                                });

                                saveBtn.addEventListener('click', () => {
                                    vscode.postMessage({
                                        command: 'updateCheckpointDetails',
                                        checkpointId: cp.id,
                                        newName: nameInput.value,
                                        newComment: commentTextarea.value
                                    });
                                    toggleEditMode(false);
                                });

                                document.querySelectorAll('.attachment-link').forEach(link => {
                                    link.addEventListener('click', (e) => {
                                        e.preventDefault();
                                        vscode.postMessage({ command: 'openAttachmentFolder', checkpointId: link.getAttribute('data-checkpoint-id') });
                                    });
                                });

                                checkpointDetailsView.style.display = 'block';
                                updateTimelineSelection();
                            }
                            break;
                        }
                        case 'refreshCheckpointDetails': {
                            vscode.postMessage({ command: 'getCheckpointDetails', checkpointId: message.checkpointId });
                            break;
                        }
                        case 'checkpointDeleted': {
                            items.remove(message.checkpointId);
                            closeCheckpointDetails();
                            break;
                        }
                        case 'compareSelectionMade': {
                            firstSelectionForCompare = message.commitId;
                            updateCompareButtons();
                            break;
                        }
                        case 'compareComplete': {
                            firstSelectionForCompare = null;
                            updateCompareButtons();
                            break;
                        }
                    }
                });

                updateNavButtons(); 
                if (timelineData.latestCommitTimestamp) {
                    const latestTime = new Date(timelineData.latestCommitTimestamp);
                    const window = timeline.getWindow();
                    const interval = window.end.getTime() - window.start.getTime();
                    timeline.setWindow(latestTime.getTime() - interval / 2, latestTime.getTime() + interval / 2);
                } else if (items.length > 0) {
                    const initialWindow = timeline.getWindow();
                    const centerTime = (initialWindow.start.getTime() + initialWindow.end.getTime()) / 2;
                    requestDataForTime(centerTime);
                }
            </script>
        </body>
        </html>`;
    }

}
