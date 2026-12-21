// src/webview/project-graph/ProjectGraphManager.ts
/*
 * Copyright (c) 2025 Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * * Free for personal, non-commercial use.
 * Commercial use requires a paid subscription.
 * See LICENSE file for details.
 */

import * as vscode from 'vscode';
import { HistoryService } from '../../services/HistoryService';
import { TrackService } from '../../services/TrackService';
import { ITrack } from '../../models/chronicle.models';
import { getNonce, convertTrackTreeColors } from '../utils';

export class ProjectGraphManager {
    private graphPanel: vscode.WebviewPanel | undefined = undefined;
    private readonly context: vscode.ExtensionContext;
    private readonly historyService: HistoryService;
    private readonly trackService: TrackService;
    private readonly SETTINGS_KEY = 'chronexGraphSettings';

    constructor(
        context: vscode.ExtensionContext,
        historyService: HistoryService,
        trackService: TrackService
    ) {
        this.context = context;
        this.historyService = historyService;
        this.trackService = trackService;
    }


    public subscribeToTrackChanges(): void {
        this.trackService.onDidTracksChange(() => {
            // console.log(`[WebViewManager] 'onDidTracksChange' event fired.`);
            this.updateGraphData();
        });
    }


    private updateGraphData(): void {
        if (this.graphPanel && this.graphPanel.visible) {
            // console.log('[WebViewManager] Panel is visible, sending update...');
            const newRootTrack = this.trackService.getRootTrack();
            const newActiveTrackId = this.trackService.getActiveTrackId();

            if (!newRootTrack) {
                console.warn('[WebViewManager] updateGraphData called, but no root track was found. Aborting update.');
                return;
            }

            const colorConvertedRootTrack = convertTrackTreeColors(newRootTrack);
            const mainstreamTrackId = this.trackService.getMainstreamTrackId();
            const mainstreamLineage = this.trackService.getMainstreamLineage();
            const mainstreamLineageIds = mainstreamLineage.map(t => t.id);
            const mainstreamPath = mainstreamLineage.map(t => ({ id: t.id, name: t.name }));

            this.graphPanel.webview.postMessage({
                command: 'updateData',
                payload: {
                    rootTrack: colorConvertedRootTrack,
                    activeTrackId: newActiveTrackId,
                    mainstreamTrackId,
                    mainstreamLineageIds,
                    mainstreamPath
                }
            });
        } else {
            // console.log('[WebViewManager] Panel not visible, skipping immediate update.');
        }
    }



    public show(): void {
        const rootTrack = this.trackService.getRootTrack();
        if (!rootTrack) {
            vscode.window.showInformationMessage("No project data found. Please start tracking files first.");
            return;
        }

        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const panel = vscode.window.createWebviewPanel(
            'chronexProjectGraph',
            vscode.l10n.t("Project Chronicle"),
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this.context.extensionUri, 'media')
                ],
            }
        );

        this.graphPanel = panel;
        panel.onDidDispose(() => {
            this.graphPanel = undefined;
        }, null, this.context.subscriptions);

        panel.webview.onDidReceiveMessage(
            message => {
                switch (message.command) {
                    case 'requestDataUpdate':
                        this.updateGraphData();
                        break;
                    case 'saveSetting':
                        if (message.payload && typeof message.payload.key === 'string') {
                            const currentSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {});
                            const newSettings = { ...currentSettings, [message.payload.key]: message.payload.value };
                            this.context.workspaceState.update(this.SETTINGS_KEY, newSettings);
                        }
                        break;
                    case 'saveNodePosition':
                        if (message.trackId && typeof message.x === 'number') {
                            this.trackService.saveTrackHorizontalPosition(message.trackId, message.x);
                        }
                        break;

                    case 'saveAllNodePositions':
                        if (message.positions && Array.isArray(message.positions)) {
                            this.trackService.saveAllTrackPositions(message.positions);
                        }
                        break;

                    case 'resetLayout':
                        this.trackService.resetAllTrackPositions();
                        this.context.workspaceState.update(this.SETTINGS_KEY, undefined);
                        panel.dispose();
                        this.show();
                        break;

                    case 'chronex.track.openTrackFile':
                    case 'chronex.trackfile.compare':
                    case 'chronex.trackfile.selectForCompare':
                    case 'chronex.trackfile.compareWithSelected':
                    case 'chronex.trackfile.restore':
                    case 'chronex.chronicle.showFileHistory':
                        if (message.payload) {
                            vscode.commands.executeCommand(message.command, message.payload);
                        } else {
                            console.warn(`[WebViewManager] Command '${message.command}' received without payload.`);
                        }
                        break;
                    case 'chronex.track.showTrackHistory':
                    case 'chronex.track.switchTrack':
                    case 'chronex.track.renameTrack':
                    case 'chronex.track.cloneTrack':
                    case 'chronex.track.archiveTrack':
                    case 'chronex.track.restoreTrack':
                        if (message.payload && message.payload.entityId) {
                            vscode.commands.executeCommand(message.command, message.payload);
                        } else {
                            console.warn(`[WebViewManager] Command '${message.command}' received without entityId in payload.`);
                        }
                        break;
                    case 'chronex.chronicle.createTrack':
                        vscode.commands.executeCommand(message.command);
                        break;
                    case 'chronex.openAttachmentFolder':
                        if (message.payload && message.payload.checkpointId) {
                            vscode.commands.executeCommand(message.command, message.payload.checkpointId);
                        }
                        break;

                    default:
                        console.warn(`[WebViewManager] Received unknown command from graph: ${message.command}`);
                }
            },
            undefined,
            this.context.subscriptions
        );

        const colorConvertedRootTrack = convertTrackTreeColors(rootTrack);

        const savedSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {});
        panel.webview.html = this.getGraphWebviewContent(panel, colorConvertedRootTrack, savedSettings);

    }

    private getGraphWebviewContent(panel: vscode.WebviewPanel, rootTrack: ITrack, settings: any): string {
        const visNetworkUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vis-network.min.js'));
        const refreshIconUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'refresh.svg'));
        const nonce = getNonce();
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const i18n = {
            title: vscode.l10n.t("Project Track Graph"),
            trackHistory: vscode.l10n.t("Track History"),
            files: vscode.l10n.t("Files"),
            fileAdded: vscode.l10n.t("File Added"),
            fileRenamed: vscode.l10n.t("File Renamed"),
            fileDeleted: vscode.l10n.t("File Deleted"),
            fileRestored: vscode.l10n.t("File Restored"),
            trackArchived: vscode.l10n.t("Track Archived"),
            mergedFrom: vscode.l10n.t("Merged from"),
            trackRestored: vscode.l10n.t("Track Restored"),
            trackRenamedTo: vscode.l10n.t("Track Renamed to"),
            clonedFrom: vscode.l10n.t("Cloned from"),
            lmbDrag: vscode.l10n.t("LMB Drag"),
            moveView: vscode.l10n.t("Move View"),
            scroll: vscode.l10n.t("Scroll"),
            canvasZoom: vscode.l10n.t("Canvas Zoom"),
            ctrlScroll: vscode.l10n.t("Ctrl+Scroll"),
            timeZoom: vscode.l10n.t("Time Zoom"),
            viewSettings: vscode.l10n.t("View Settings"),
            pastel: vscode.l10n.t("Pastel"),
            transparency: vscode.l10n.t("Transparency"),
            mixingColor: vscode.l10n.t("Mixing color"),
            grey: vscode.l10n.t("Grey"),
            black: vscode.l10n.t("Black"),
            white: vscode.l10n.t("White"),
            showTimestamps: vscode.l10n.t("Show Timestamps"),
            refreshGraphData: vscode.l10n.t("Refresh graph data"),
            compressGaps: vscode.l10n.t("Compress Gaps"),
            compressHours: vscode.l10n.t("Compress > (hours)"),
            resetLayout: vscode.l10n.t("Reset Layout"),
            resetCustomLayout: vscode.l10n.t("Reset custom layout"),
            switchToTrack: vscode.l10n.t("Switch to this Track"),
            showTrackHistory: vscode.l10n.t("Track Timeline"),
            renameTrack: vscode.l10n.t("Rename Track..."),
            cloneTrack: vscode.l10n.t("Clone Track..."),
            createTrackFromHere: vscode.l10n.t("Create New Track from here..."),
            restoreTrack: vscode.l10n.t("Restore Track"),
            archiveTrack: vscode.l10n.t("Archive Track"),
            openFile: vscode.l10n.t("Open File"),
            openFileReadOnly: vscode.l10n.t("Open File (Read-Only)"),
            showFileHistoryTrack: vscode.l10n.t("Track File History"),
            showLinearHistory: vscode.l10n.t("Linear History"),
            compareWithCurrent: vscode.l10n.t("Compare with Current"),
            selectForCompare: vscode.l10n.t("Select for Compare"),
            compareWithSelected: vscode.l10n.t("Compare with Selected"),
            restoreFile: vscode.l10n.t("Restore File"),
            noActionsAvailable: vscode.l10n.t("No Actions Available"),
            mainstreamLabel: vscode.l10n.t("★ Mainstream:"),
            mainstreamTooltip: vscode.l10n.t("Path from root to the current mainstream track (click a track to focus; change in Chronicle Explorer)"),
            mainstreamHeadBadge: vscode.l10n.t("★ Mainstream"),
            mainstreamPathBadge: vscode.l10n.t("◆ Mainstream Path")
        };
        const rootTrackJson = JSON.stringify(rootTrack).replace(/</g, '\\u003c');
        const mainstreamTrackId = this.trackService.getMainstreamTrackId() || '';
        const mainstreamLineage = this.trackService.getMainstreamLineage();
        const mainstreamLineageIdsJson = JSON.stringify(mainstreamLineage.map(t => t.id)).replace(/</g, '\\u003c');
        const mainstreamPathJson = JSON.stringify(mainstreamLineage.map(t => ({ id: t.id, name: t.name }))).replace(/</g, '\\u003c');

        return `
        <!DOCTYPE html>
        <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <meta http-equiv="Content-Security-Policy" content="
                    default-src 'none'; 
                    style-src ${panel.webview.cspSource} 'unsafe-inline'; 
                    script-src 'nonce-${nonce}';
                    img-src ${panel.webview.cspSource};
                ">
                <title>${i18n.title}</title>
                <script nonce="${nonce}" src="${visNetworkUri}"></script>
                <style>
                    html, body {
                        margin: 0;
                        padding: 0;
                        width: 100%;
                        height: 100%;
                        overflow: hidden;
                        background-color: var(--vscode-editor-background);
                    }
                    #graphContainer {
                        width: 100%;
                        height: 100%;
                    }
                    .button-group {
                        display: flex;
                        justify-content: flex-start;
                        align-items: center;
                    }
                    #reset-button {
                        z-index: 10;
                        background-color: var(--vscode-button-background);
                        color: var(--vscode-button-foreground);
                        border: 1px solid var(--vscode-editorWidget-border, #454545);
                        border-radius: 3px;
                        font-size: 12px;
                        padding: 5px 10px;
                        cursor: pointer;
                    }
                    #reset-button:hover {
                        background-color: red;
                        color: white;
                    }
                    #refresh-button {
                        background-color: var(--vscode-button-background);
                        border: 1px solid var(--vscode-editorWidget-border, #454545);
                        border-radius: 3px;
                        cursor: pointer;
                        width: 40px;
                        height: 26px;
                        padding: 0;
                        margin-left: 30px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                    }

                    #refresh-button .icon {
                        display: inline-block;
                        width: 16px;
                        height: 16px;
                        background-color: var(--vscode-icon-foreground);
                        mask-image: url(${refreshIconUri});
                        -webkit-mask-image: url(${refreshIconUri});
                        mask-size: contain;
                        -webkit-mask-size: contain;
                        mask-repeat: no-repeat;
                        -webkit-mask-repeat: no-repeat;
                    }
                    #refresh-button:hover {
                        background-color: var(--vscode-button-hoverBackground);
                        color: white;
                    }               
                    
                    .context-menu {
                        display: none;
                        position: absolute;
                        z-index: 9999;
                        background-color: var(--vscode-menu-background, #252526);
                        border: 1px solid var(--vscode-menu-border, #454545);
                        border-radius: 4px;
                        padding: 4px 0;
                        min-width: 240px;
                        font-size: 13px;
                        color: var(--vscode-menu-foreground);
                        box-shadow: 0 4px 8px var(--vscode-widget-shadow);
                    }
                    .context-menu-item {
                        padding: 6px 12px;
                        cursor: pointer;
                        display: block;
                        user-select: none;
                    }
                    .context-menu-item:hover {
                        background-color: var(--vscode-menu-selectionBackground);
                        color: var(--vscode-menu-selectionForeground);
                    }
                    .context-menu-separator {
                        height: 1px;
                        background-color: var(--vscode-menu-separatorBackground);
                        margin: 4px 1px;
                    }
                    .context-menu-item.disabled {
                        color: var(--vscode-disabledForeground);
                        cursor: default;
                        background-color: transparent;
                    }
                    #info-panel { 
                        position: absolute; 
                        bottom: 5px; 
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
                    #mainstream-banner {
                        position: absolute;
                        top: 8px;
                        left: 12px;
                        z-index: 10;
                        background: var(--vscode-editorWidget-background, #252526);
                        border: 1px solid rgba(255, 215, 0, 0.45);
                        padding: 6px 12px;
                        border-radius: 5px;
                        font-family: var(--vscode-editor-font-family);
                        font-size: 12px;
                        color: var(--vscode-editor-foreground);
                        display: flex;
                        align-items: center;
                        gap: 6px;
                        flex-wrap: wrap;
                        max-width: calc(100vw - 240px);
                        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
                    }
                    #mainstream-banner .ms-label {
                        color: #ffd700;
                        font-weight: 600;
                    }
                    #mainstream-banner .ms-step {
                        cursor: pointer;
                        padding: 1px 6px;
                        border-radius: 3px;
                        background: rgba(255, 215, 0, 0.1);
                        color: var(--vscode-foreground);
                        transition: background 0.15s;
                    }
                    #mainstream-banner .ms-step:hover {
                        background: rgba(255, 215, 0, 0.25);
                    }
                    #mainstream-banner .ms-step.ms-head {
                        background: rgba(255, 215, 0, 0.25);
                        border: 1px solid rgba(255, 215, 0, 0.6);
                        color: #ffd700;
                        font-weight: 600;
                    }
                    #mainstream-banner .ms-arrow {
                        opacity: 0.6;
                        font-size: 11px;
                    }
                </style>
            </head>
            <body>
                <div id="graphContainer"></div>
                <div id="mainstream-banner"></div>
                <div id="info-panel">
                    <div class="info-row"><span class="info-key">${i18n.lmbDrag}</span><span class="info-desc">${i18n.moveView}</span></div>
                    <div class="info-row"><span class="info-key">${i18n.scroll}</span><span class="info-desc">${i18n.canvasZoom}</span></div>
                    <div class="info-row"><span class="info-key">${i18n.ctrlScroll}</span><span class="info-desc">${i18n.timeZoom}</span></div>
                </div>
                <div id="context-menu" class="context-menu"></div>
                
                <div id="settings-panel" style="position: absolute; top: 5px; right: 5px; z-index: 10; background: var(--vscode-editorWidget-background, #252526); border: 1px solid var(--vscode-editorWidget-border, #454545); padding: 8px; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 13px; color: var(--vscode-editor-foreground); width: 180px;">
                    <div id="settings-header" style="cursor: pointer; display: flex; justify-content: space-between; align-items: center; padding-bottom: 0px;">
                        <strong>${i18n.viewSettings}</strong>
                        <span id="settings-toggle" style="font-family: monospace; font-weight: bold;">[-]</span>
                    </div>
                    <div id="settings-body">
                        <hr style="border-color: var(--vscode-editorWidget-border, #454545); border-style: solid; border-width: 1px 0 0 0; margin: 10px 0;">
                        <div style="margin-bottom: 10px;">
                            <label for="blend-slider" style="display: block; margin-bottom: 5px;">${i18n.pastel} <span id="blend-value" style="float: right;">30%</span></label>
                            <input type="range" id="blend-slider" min="0" max="100" value="30" style="width: 100%; cursor: pointer;">
                        </div>
                        <div style="margin-bottom: 10px;">
                            <label for="opacity-slider" style="display: block; margin-bottom: 5px;">${i18n.transparency} <span id="opacity-value" style="float: right;">75%</span></label>
                            <input type="range" id="opacity-slider" min="0" max="100" value="75" style="width: 100%; cursor: pointer;">
                        </div>
                        <div style="margin-bottom: 15px;">
                            <label for="gray-slider" style="display: block; margin-bottom: 5px;">${i18n.mixingColor} <span id="gray-value" style="float: right;">${i18n.grey}</span></label>
                            <input type="range" id="gray-slider" min="0" max="255" value="130" style="width: 100%; cursor: pointer;">
                        </div>
                        <hr style="border-color: var(--vscode-editorWidget-border, #454545); border-style: solid; border-width: 1px 0 0 0; margin: 10px 0;">
                        <div style="margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center;">
                            <label for="compress-toggle" style="cursor: pointer;">${i18n.compressGaps}</label>
                            <input type="checkbox" id="compress-toggle" checked>
                        </div>
                        <div id="gap-threshold-container" style="margin-bottom: 15px;">
                            <label for="gap-threshold-input" style="display: block; margin-bottom: 5px;">${i18n.compressHours}</label>
                            <input type="number" id="gap-threshold-input" value="8" min="1" style="width: 100%; box-sizing: border-box; background-color: var(--vscode-input-background); border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); border-radius: 2px; padding: 4px;">
                        </div>
                        <div style="margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center;">
                            <label for="timestamps-toggle" style="cursor: pointer;">${i18n.showTimestamps}</label>
                            <input type="checkbox" id="timestamps-toggle">
                        </div>
                        <hr style="border-color: var(--vscode-editorWidget-border, #454545); border-style: solid; border-width: 1px 0 0 0; margin: 10px 0;">
                        <div class="button-group">
                            <button id="reset-button" title="${i18n.resetCustomLayout}">${i18n.resetLayout}</button>
                            <button id="refresh-button" title="${i18n.refreshGraphData}">
                                <span class="icon"></span>
                            </button>
                        </div>

                    </div>
                </div>
                <div id="activity-tooltip" style="display: none; position: absolute; background-color: #2a2d2e; color: #cccccc; border: 1px solid #444; padding: 5px 10px; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 12px; z-index: 100; pointer-events: none;"></div>

                <script nonce="${nonce}">
                    function initializeGraph() {
                        const vscode = acquireVsCodeApi();
                        const i18n = ${JSON.stringify(i18n)};
                        const savedSettings = ${JSON.stringify(settings || {})};
                        let rootTrack = ${rootTrackJson};
                        let activeTrackId = "${this.trackService.getActiveTrackId()}";
                        let mainstreamTrackId = "${mainstreamTrackId}";
                        let mainstreamLineageIds = new Set(${mainstreamLineageIdsJson});
                        let mainstreamPath = ${mainstreamPathJson};
                        const container = document.getElementById('graphContainer');
                        const timestampsToggle = document.getElementById('timestamps-toggle');
                        let showTimestamps = false;
                        const eventVisuals = {
                            'file_add': { icon: '▲', color: '#61d87dff', tooltip: d => \`\${i18n.fileAdded}: \${d.path}\` },
                            'file_rename': { icon: 'R', color: '#007bff', tooltip: d => \`\${i18n.fileRenamed}: \${d.path} -> \${d.newPath}\` },
                            'file_delete': { icon: '▼', color: '#f85850ff', tooltip: d => \`\${i18n.fileDeleted}: \${d.path}\` },
                            'file_restore': { icon: '⟳', color: '#fbea2eff', tooltip: d => \`\${i18n.fileRestored}: \${d.path}\` },
                            'track_archive': { icon: '■', color: '#eb3333ff', tooltip: d => \`\${i18n.trackArchived}\` },
                            'track_merge': { icon: 'M', color: '#6f42c1', tooltip: d => \`\${i18n.mergedFrom}: \${d.sourceTrackName}\` },
                            'track_restore': { icon: '□', color: '#fced4bff', tooltip: d => \`\${i18n.trackRestored}\` },
                            'track_rename': { icon: 'R', color: '#007bff', tooltip: d => \`\${i18n.trackRenamedTo}: \${d.newName}\` },
                            'track_clone': { icon: 'C', color: '#20c997', tooltip: d => \`\${i18n.clonedFrom}: \${d.sourceTrackName}\` }
                        };
                        document.getElementById('reset-button').addEventListener('click', () => {
                            vscode.postMessage({ command: 'resetLayout' });
                        });

                        document.getElementById('refresh-button').addEventListener('click', () => {
                            vscode.postMessage({ command: 'requestDataUpdate' });
                        });

                        const allTracks = [];
                        function collectTracks(track) {
                            allTracks.push(track);
                            if (track.tracks) track.tracks.forEach(collectTracks);
                        }
                        collectTracks(rootTrack);
                        let PIXELS_PER_HOUR = 120;
                        const MIN_PIXELS = 20;
                        const MAX_PIXELS = 1500;
                        const COMPRESSED_GAP_HEIGHT = 30;
                        const subtreeWidths = new Map();
                        const MIN_TRACK_WIDTH = 450;
                        const BRANCH_MARGIN = 100;
                        const CHECKPOINT_NAME_OFFSET_LEFT = 100;
                        const CHECKPOINT_NAME_OFFSET_RIGHT = 220;
                        let layoutCalculated = false;
                        const X_SPREAD = 10;
                        const Y_THRESHOLD = 25;

                        function hexToRgba(hex, opacity) {
                            if (!hex || !/^#([A-Fa-f0-9]{3}){1,2}$/.test(hex)) {
                                return 'rgba(128, 128, 128, ' + opacity + ')';
                            }
                            let c = hex.substring(1).split('');
                            if (c.length === 3) {
                                c = [c[0], c[0], c[1], c[1], c[2], c[2]];
                            }
                            c = '0x' + c.join('');
                            return 'rgba(' + [(c >> 16) & 255, (c >> 8) & 255, c & 255].join(',') + ',' + opacity + ')';
                        }

                        function hexToPastel(hex, factor = 0.8) {
                            if (!hex || !/^#([A-Fa-f0-9]{3}){1,2}$/.test(hex)) {
                                return 'rgb(220, 220, 220)';
                            }
                            let c = hex.substring(1).split('');
                            if (c.length === 3) {
                                c = [c[0], c[0], c[1], c[1], c[2], c[2]];
                            }
                            c = '0x' + c.join('');
                            let r = (c >> 16) & 255;
                            let g = (c >> 8) & 255;
                            let b = c & 255;
                            r = Math.round(r * (1 - factor) + 255 * factor);
                            g = Math.round(g * (1 - factor) + 255 * factor);
                            b = Math.round(b * (1 - factor) + 255 * factor);
                            return \`rgb(\${r}, \${g}, \${b})\`;
                        }

                        function transformActivityColor(hex, settings) {
                            const { blendFactor = 0.8, opacity = 1.0, grayLevel = 255 } = settings;
                            if (!hex || !/^#([A-Fa-f0-9]{3}){1,2}$/.test(hex)) {
                                return \`rgba(\${grayLevel}, \${grayLevel}, \${grayLevel}, \${opacity})\`;
                            }
                            let c = hex.substring(1).split('');
                            if (c.length === 3) { c = [c[0], c[0], c[1], c[1], c[2], c[2]]; }
                            c = '0x' + c.join('');
                            let r = (c >> 16) & 255;
                            let g = (c >> 8) & 255;
                            let b = c & 255;
                            r = Math.round(r * (1 - blendFactor) + grayLevel * blendFactor);
                            g = Math.round(g * (1 - blendFactor) + grayLevel * blendFactor);
                            b = Math.round(b * (1 - blendFactor) + grayLevel * blendFactor);
                            return \`rgba(\${r}, \${g}, \${b}, \${opacity})\`;
                        }

                        function formatTimestamp(ms, full = true, isDateLabel = false) {
                            const date = new Date(ms);
                            const pad = (n) => n.toString().padStart(2, '0');
                            const h = pad(date.getHours());
                            const min = pad(date.getMinutes());
                            if (full) {
                                const d = pad(date.getDate());
                                const m = pad(date.getMonth() + 1);
                                const y = date.getFullYear();
                                const s = pad(date.getSeconds());
                                return \`\${d}.\${m}.\${y} \${h}:\${min}:\${s}\`;
                            }
                            if (isDateLabel) {
                                const d = pad(date.getDate());
                                const m = pad(date.getMonth() + 1);
                                return \`\${d}.\${m} \${h}:\${min}\`;
                            }
                            return \`\${h}:\${min}\`;
                        }

                        function saveSetting(key, value) {
                            vscode.postMessage({ command: 'saveSetting', payload: { key, value } });
                        }

                        function saveViewport() {
                            const viewport = {
                                scale: network.getScale(),
                                position: network.getViewPosition()
                            };
                            saveSetting('viewport', viewport);
                        }

                        function applySavedControlState() {
                            
                            if (typeof savedSettings.blendFactor === 'number') {
                                const sliderValue = Math.round(savedSettings.blendFactor * 100);
                                blendSlider.value = sliderValue;
                                activityDisplaySettings.blendFactor = savedSettings.blendFactor;
                                blendValueSpan.textContent = \`\${sliderValue}%\`;
                            }
                            if (typeof savedSettings.opacity === 'number') {
                                const sliderValue = Math.round(savedSettings.opacity * 100);
                                opacitySlider.value = sliderValue;
                                activityDisplaySettings.opacity = savedSettings.opacity;
                                opacityValueSpan.textContent = \`\${sliderValue}%\`;
                            }
                            if (typeof savedSettings.grayLevel === 'number') {
                                const sliderValue = savedSettings.grayLevel;
                                graySlider.value = sliderValue;
                                activityDisplaySettings.grayLevel = sliderValue;
                                if (sliderValue === 0) {
                                    grayValueSpan.textContent = i18n.black || 'Black';
                                } else if (sliderValue === 255) {
                                    grayValueSpan.textContent = i18n.white || 'White';
                                } else {
                                    grayValueSpan.textContent = i18n.grey || 'Grey';
                                }
                            }
                            
                            if (typeof savedSettings.compressionEnabled === 'boolean') {
                                compressToggle.checked = savedSettings.compressionEnabled;
                            }
                            if (typeof savedSettings.gapThreshold === 'number') {
                                gapThresholdInput.value = savedSettings.gapThreshold;
                            }
                            isCompressionEnabled = compressToggle.checked;
                            gapThresholdHours = parseInt(gapThresholdInput.value, 10);
                            if (typeof savedSettings.showTimestamps === 'boolean') {
                                timestampsToggle.checked = savedSettings.showTimestamps;
                            }
                            showTimestamps = timestampsToggle.checked;
                            updateGapThresholdUI();
                        }

                        function applySavedViewport() {
                            if (savedSettings.viewport) {
                                network.moveTo({
                                    position: savedSettings.viewport.position,
                                    scale: savedSettings.viewport.scale
                                });
                            } else {
                                const containerHeight = container.clientHeight;
                                const initialY = (containerHeight / 2) - 30;                                
                                network.moveTo({
                                    position: { x: 0, y: initialY },
                                    scale: 1.0
                                });
                            }
                        }

                        const options = {
                            physics: false,
                            interaction: { dragNodes: true, dragView: true, zoomView: true },
                            nodes: { shapeProperties: { borderRadius: 4 } },
                            edges: {
                                color: { color: '#848484', highlight: '#FFFFFF' },
                                smooth: { type: 'cubicBezier', forceDirection: 'vertical', roundness: 0.5 },
                                selectionWidth: 1 
                            }
                        };
                        const network = new vis.Network(container, { nodes: new vis.DataSet(), edges: new vis.DataSet() }, options);
                        const canvas = container.querySelector('canvas');
                        let needsInitialSave = false;
                        let minTimestamp = 0;
                        let maxTimestamp = 0;                        
                        let getYForTimestamp;
                        let getTimestampForY;
                        let timeGaps = [];
                        let newNodes = new vis.DataSet();
                        const contextMenu = document.getElementById('context-menu');
                        const compressToggle = document.getElementById('compress-toggle');
                        const gapThresholdContainer = document.getElementById('gap-threshold-container');
                        const gapThresholdInput = document.getElementById('gap-threshold-input');
                        let isCompressionEnabled = compressToggle.checked;
                        let gapThresholdHours = parseInt(gapThresholdInput.value, 10);

                        const trackXPositions = new Map();
                        function estimateTextWidth(text) {
                            if (!text) return 0;
                            return (text.length * 9) + 20; 
                        }

function calculateTrackContentWidth(track) {
  const trackNameWidth = estimateTextWidth(track.name);
  let maxLeft = Math.max(CHECKPOINT_NAME_OFFSET_LEFT, trackNameWidth / 2 + 30);
  let maxRight = Math.max(CHECKPOINT_NAME_OFFSET_RIGHT, trackNameWidth / 2 + 30);
  
  let maxEventLabelWidth = 0;
  if (track.checkpoints) {
    for (const c of track.checkpoints) {
      maxEventLabelWidth = Math.max(maxEventLabelWidth, estimateTextWidth(c.name));
    }
  }
  if (track.events) {
    for (const e of track.events) {
      const visual = eventVisuals[e.type];
      if (visual && visual.tooltip) {
        maxEventLabelWidth = Math.max(maxEventLabelWidth, estimateTextWidth(visual.tooltip(e.details || {})));
      }
    }
  }

  if (maxEventLabelWidth > 0) {
    // Left labels extend from history line (110px to left of track center) further left
    const leftExtent = 110 + maxEventLabelWidth + 50;
    maxLeft = Math.max(maxLeft, leftExtent);
    // Right labels (when simultaneous events exist) extend past files column
    const rightExtent = 70 + 140 + maxEventLabelWidth + 50;
    maxRight = Math.max(maxRight, rightExtent);
  }

  if (track.files && track.files.length > 0) {
    let maxFileNameWidth = 100;
    for (const f of track.files) {
      const fn = f.path.split(/[\\/]/).pop();
      maxFileNameWidth = Math.max(maxFileNameWidth, estimateTextWidth(fn));
    }
    maxRight = Math.max(maxRight, 70 + (maxFileNameWidth / 2) + 60);
  }
  
  const minHalf = MIN_TRACK_WIDTH / 2;
  maxLeft = Math.max(maxLeft, minHalf);
  maxRight = Math.max(maxRight, minHalf);
  
  return Math.max(maxLeft + maxRight, MIN_TRACK_WIDTH);
}

function measureSubtree(track) {
  const myContentWidth = calculateTrackContentWidth(track);
  
  const children = allTracks.filter(t => t.parentId === track.id);
  
  if (children.length === 0) {
    subtreeWidths.set(track.id, myContentWidth);
    return myContentWidth;
  }

  const leftChildren = [];
  const rightChildren = [];
  
  children.forEach((child, index) => {
    if (index % 2 === 0) leftChildren.push(child);
    else rightChildren.push(child);
  });

  let leftWidth = 0;
  leftChildren.forEach((child, index) => {
    leftWidth += measureSubtree(child);
    if (index < leftChildren.length - 1) leftWidth += BRANCH_MARGIN;
  });

  let rightWidth = 0;
  rightChildren.forEach((child, index) => {
    rightWidth += measureSubtree(child);
    if (index < rightChildren.length - 1) rightWidth += BRANCH_MARGIN;
  });

  const childrenTotalWidth = Math.max(leftWidth, myContentWidth / 2) + 
                            Math.max(rightWidth, myContentWidth / 2);
  
  const totalWidth = Math.max(myContentWidth, childrenTotalWidth);
  subtreeWidths.set(track.id, totalWidth);
  return totalWidth;
}

function layoutTree(track, centerX) {
  const finalX = track.ui?.graph?.x !== undefined ? track.ui.graph.x : centerX;
  trackXPositions.set(track.id, finalX);

  const children = allTracks.filter(t => t.parentId === track.id)
                           .sort((a, b) => a.createdAt - b.createdAt);

  if (children.length === 0) return;

  const parentTrackWidth = calculateTrackContentWidth(track);
  const parentLeftBound = finalX - (parentTrackWidth / 2);
  const parentRightBound = finalX + (parentTrackWidth / 2);
  let leftChildren = [];
  let rightChildren = [];
  
  children.forEach((child, index) => {
    if (index % 2 === 0) {
      leftChildren.push(child);
    } else {
      rightChildren.push(child);
    }
  });

  let currentLeftX = parentLeftBound - 50;
  
  leftChildren.forEach(child => {
    const childWidth = subtreeWidths.get(child.id);
    const childCenterX = currentLeftX - (childWidth / 2);
    const childRightBound = childCenterX + (childWidth / 2);
    if (childRightBound > parentLeftBound) {
      const overlap = childRightBound - parentLeftBound;
      currentLeftX -= overlap + 20; 
    }
    
    layoutTree(child, childCenterX);    
    currentLeftX -= childWidth + BRANCH_MARGIN;
  });

  let currentRightX = parentRightBound + 50; 
  
  rightChildren.forEach(child => {
    const childWidth = subtreeWidths.get(child.id);
    const childCenterX = currentRightX + (childWidth / 2);
    
    const childLeftBound = childCenterX - (childWidth / 2);
    if (childLeftBound < parentRightBound) {
      const overlap = parentRightBound - childLeftBound;
      currentRightX += overlap + 20; 
    }
    
    layoutTree(child, childCenterX);
    
    currentRightX += childWidth + BRANCH_MARGIN;
  });
}

                        function getTrackMaxY(track) {
                            const timestamps = [
                                ...(track.checkpoints || []).map(c => c.createdAt),
                                ...(track.events || []).map(e => e.timestamp),
                                ...allTracks.filter(t => t.parentId === track.id).map(t => t.createdAt)
                            ];
                            if (timestamps.length === 0) {
                                return getYForTimestamp(track.createdAt);
                            }
                            return getYForTimestamp(Math.max(...timestamps));
                        }

                        function applyXOffsetToTrack(startTrackId, offsetX, positionsMap) {
                            const queue = [startTrackId];
                            const visited = new Set();

                            while (queue.length > 0) {
                                const currentTrackId = queue.shift();
                                if (visited.has(currentTrackId)) continue;
                                visited.add(currentTrackId);

                                const currentX = positionsMap.get(currentTrackId);
                                positionsMap.set(currentTrackId, currentX + offsetX);

                                const children = allTracks.filter(t => t.parentId === currentTrackId);
                                children.forEach(child => queue.push(child.id));
                            }
                        }

                        function rebuildAndRenderAll(preserveLayout = false) {
                            newNodes = new vis.DataSet();
                            const newEdges = new vis.DataSet();
                            needsInitialSave = false;

                            const preservedNodePositions = new Map();

                            if (preserveLayout) {
                                const currentVisPositions = network.getPositions();
                                for (const [nodeId, pos] of Object.entries(currentVisPositions)) {
                                    if (nodeId.startsWith('track-')) {
                                        const tId = nodeId.replace('track-', '');
                                        trackXPositions.set(tId, pos.x);
                                    }
                                    preservedNodePositions.set(nodeId, pos.x);
                                }
                            }

                            const now = Date.now();
                            allTracks.forEach(track => {
                                if (track.status === 'active' && track.activityPeriods?.length > 0) {
                                    const lastPeriod = track.activityPeriods[track.activityPeriods.length - 1];
                                    if (lastPeriod && !lastPeriod.endTime) { lastPeriod.endTime = now; }
                                }
                            });

                            const allTimestampsForBounds = allTracks.flatMap(track => [
                                track.createdAt,
                                ...(track.checkpoints || []).map(c => c.createdAt),
                                ...(track.activityPeriods || []).flatMap(p => [p.startTime, p.endTime]),
                                ...(track.events || []).map(e => e.timestamp)
                            ]).filter(t => t);
                            minTimestamp = Math.min(...allTimestampsForBounds);
                            maxTimestamp = Math.max(...allTimestampsForBounds);

                            timeGaps = [];
                            if (isCompressionEnabled) {
                                const thresholdMs = gapThresholdHours * 3600000;
                                const activeHours = new Set();
                                allTimestampsForBounds.forEach(ts => {
                                    const date = new Date(ts);
                                    date.setMinutes(0, 0, 0);
                                    activeHours.add(date.getTime());
                                });
                                const sortedHours = Array.from(activeHours).sort((a, b) => a - b);
                                const activeBlocks = [];
                                if (sortedHours.length > 0) {
                                    let currentBlock = { start: sortedHours[0], end: sortedHours[0] + 3600000 };
                                    for (let i = 1; i < sortedHours.length; i++) {
                                        const hourStart = sortedHours[i];
                                        if (hourStart === currentBlock.end) {
                                            currentBlock.end = hourStart + 3600000;
                                        } else {
                                            activeBlocks.push(currentBlock);
                                            currentBlock = { start: hourStart, end: hourStart + 3600000 };
                                        }
                                    }
                                    activeBlocks.push(currentBlock);
                                }
                                for (let i = 0; i < activeBlocks.length - 1; i++) {
                                    const gapStart = activeBlocks[i].end;
                                    const gapEnd = activeBlocks[i + 1].start;
                                    if ((gapEnd - gapStart) >= thresholdMs) {
                                        timeGaps.push({ start: gapStart, end: gapEnd });
                                    }
                                }
                                getYForTimestamp = function(timestamp) {
                                    if (timestamp < minTimestamp) return 0;
                                    let y = 0;
                                    let lastProcessedTimestamp = minTimestamp;
                                    for (const gap of timeGaps) {
                                        if (timestamp < gap.start) break;
                                        y += ((gap.start - lastProcessedTimestamp) / 3600000) * PIXELS_PER_HOUR;                        
                                        if (timestamp >= gap.end) {
                                            y += COMPRESSED_GAP_HEIGHT;
                                            lastProcessedTimestamp = gap.end;
                                        } else {
                                            lastProcessedTimestamp = timestamp; 
                                            break;
                                        }
                                    }
                                    y += ((timestamp - lastProcessedTimestamp) / 3600000) * PIXELS_PER_HOUR;
                                    return y;
                                };
                                const gaps = [...timeGaps]; 
                                const minTs = minTimestamp;
                                getTimestampForY = function(y) {
                                    if (y <= 0) return minTs;
                                    let lastY = 0;
                                    let lastTs = minTs;
                                    for (const gap of gaps) {
                                        const activeBlockDurationY = ((gap.start - lastTs) / 3600000) * PIXELS_PER_HOUR;                        
                                        if (y <= lastY + activeBlockDurationY) {
                                            const yInBlock = y - lastY;
                                            const tsInBlock = (yInBlock / PIXELS_PER_HOUR) * 3600000;
                                            return lastTs + tsInBlock;
                                        }
                                        lastY += activeBlockDurationY + COMPRESSED_GAP_HEIGHT;
                                        lastTs = gap.end;
                                        if (y <= lastY) {
                                            return gap.start;
                                        }
                                    }
                                    const yInBlock = y - lastY;
                                    const tsInBlock = (yInBlock / PIXELS_PER_HOUR) * 3600000;
                                    return lastTs + tsInBlock;
                                };
                            } else {
                                getYForTimestamp = (timestamp) => {
                                    if (!minTimestamp || timestamp < minTimestamp) return 0;
                                    return ((timestamp - minTimestamp) / 3600000) * PIXELS_PER_HOUR;
                                }
                                getTimestampForY = (y) => {
                                    if (y <= 0) return minTimestamp;
                                    return minTimestamp + (y / PIXELS_PER_HOUR) * 3600000;
                                }
                            }
                            
                            if (!preserveLayout || !layoutCalculated) {
                                subtreeWidths.clear();
                                trackXPositions.clear();
                                
                                measureSubtree(rootTrack);
                                layoutTree(rootTrack, 0); 
                                
                                layoutCalculated = true;
                            }

                            const adjustedXPositions = new Map(trackXPositions);
                            const trackContainerBounds = new Map();
                            const trackNodeIdSets = new Map();
                            const seenNodeIds = new Set();

                            const activePathIds = new Set();
                            let currentTrackInPath = allTracks.find(t => t.id === activeTrackId);
                            while (currentTrackInPath) {
                                activePathIds.add(currentTrackInPath.id);
                                currentTrackInPath = allTracks.find(t => t.id === currentTrackInPath.parentId);
                            }

                            const msBanner = document.getElementById('mainstream-banner');
                            if (msBanner) {
                                if (!mainstreamPath || mainstreamPath.length === 0) {
                                    msBanner.style.display = 'none';
                                } else {
                                    msBanner.style.display = 'flex';
                                    msBanner.innerHTML = '';
                                    msBanner.title = i18n.mainstreamTooltip;
                                    const labelEl = document.createElement('span');
                                    labelEl.className = 'ms-label';
                                    labelEl.textContent = i18n.mainstreamLabel;
                                    msBanner.appendChild(labelEl);

                                    mainstreamPath.forEach((step, idx) => {
                                        if (idx > 0) {
                                            const arrowEl = document.createElement('span');
                                            arrowEl.className = 'ms-arrow';
                                            arrowEl.textContent = '→';
                                            msBanner.appendChild(arrowEl);
                                        }
                                        const stepEl = document.createElement('span');
                                        stepEl.className = 'ms-step' + (step.id === mainstreamTrackId ? ' ms-head' : '');
                                        stepEl.textContent = step.name;
                                        stepEl.addEventListener('click', () => {
                                            const targetNodeId = \`track-\${step.id}\`;
                                            if (newNodes.get(targetNodeId)) {
                                                network.focus(targetNodeId, {
                                                    scale: Math.max(network.getScale(), 0.9),
                                                    animation: { duration: 400, easingFunction: 'easeInOutQuad' }
                                                });
                                                network.selectNodes([targetNodeId]);
                                            }
                                        });
                                        msBanner.appendChild(stepEl);
                                    });
                                }
                            }

                            allTracks.forEach(track => {
                                const trackY = getYForTimestamp(track.createdAt);
                                const trackColor = track.color || '#3C3C3C';
                                const isActive = track.id === activeTrackId;
                                const isMain = track.parentId === null;
                                const isMainstreamHead = track.id === mainstreamTrackId;
                                const isOnMainstreamPath = mainstreamLineageIds && mainstreamLineageIds.has(track.id);
                                const onActivePath = activePathIds.has(track.id);
                                const trackX = adjustedXPositions.get(track.id);
                                const Y_THRESHOLD = 25;
                                const CHECKPOINT_NAME_OFFSET = 100;
                                const HISTORY_PANEL_OFFSET = 110;
                                const FILES_PANEL_OFFSET = 70;
                                
                                if (track.ui?.graph?.x === undefined) needsInitialSave = true;
                                
                                const mainNodeId = \`track-\${track.id}\`;
                                let trackLabel = track.name;
                                if (isMainstreamHead) {
                                    trackLabel += \`\n\${i18n.mainstreamHeadBadge}\`;
                                } else if (isOnMainstreamPath) {
                                    trackLabel += \`\n\${i18n.mainstreamPathBadge}\`;
                                }
                                if (showTimestamps) {
                                    trackLabel += \`\n\${formatTimestamp(track.createdAt, false, true)}\`;
                                }
                                const historyNodeId = \`history-\${track.id}\`;
                                const filesNodeId = \`files-\${track.id}\`;
                                const historyX = trackX - HISTORY_PANEL_OFFSET;
                                const filesX = trackX + FILES_PANEL_OFFSET;
                                newNodes.add({
                                    id: mainNodeId,
                                    label: trackLabel,
                                    shape: 'box',
                                    x: trackX,
                                    y: trackY,
                                    fixed: { y: true },
                                    borderWidth: 2,
                                    color: {
                                        background: trackColor,
                                        border: isActive ? '#46f112ff' : (isMainstreamHead || isOnMainstreamPath || isMain ? '#FFD700' : '#a000d1'),
                                        highlight: { background: trackColor, border: '#FFFFFF' }
                                    },
                                    borderWidth: isActive || isMainstreamHead || isOnMainstreamPath || isMain ? 3 : 1,
                                    font: { color: '#000000', size: 15, multi: 'md' },
                                    chronexData: { type: 'track', trackId: track.id, status: track.status }
                                });
                                newNodes.add({ id: historyNodeId, label: i18n.trackHistory, shape: 'box', x: historyX, y: trackY + 35, fixed: { y: true }, color: { background: '#4a4a4a', border: '#3c3c3c' }, font: { color: '#FFFFFF', size: 12 } });
                                newNodes.add({ id: filesNodeId, label: i18n.files, shape: 'box', x: filesX, y: trackY + 35, fixed: { y: true }, color: { background: '#4a4a4a', border: '#3c3c3c' }, font: { color: '#FFFFFF', size: 12 } });
                                newEdges.add({ from: mainNodeId, to: historyNodeId, color: { color: '#00a6ffff' }, width: 1, arrows: '', smooth: false });
                                newEdges.add({ from: mainNodeId, to: filesNodeId, color: { color: '#00a6ffff' }, width: 1, arrows: '', smooth: false });
                                
                                const combinedHistoryItems = [
                                    ...(track.checkpoints || []).map(c => ({ id: \`checkpoint-\${c.id}\`, timestamp: c.createdAt, itemType: 'checkpoint', data: c })),
                                    ...(track.events || []).map((e, i) => ({ id: \`event-\${track.id}-\${i}\`, timestamp: e.timestamp, itemType: 'api_event', data: e })),
                                    ...allTracks.filter(t => t.parentId === track.id).map(t => ({ id: \`creation-\${t.id}\`, timestamp: t.createdAt, itemType: 'creation', data: t }))
                                ].sort((a, b) => a.timestamp - b.timestamp);
                                

                                // Container obstacle/bounding boxes for this track (used for both label collision and container width)
                                const placedBoxes = [];
                                const trackHeaderHalfW = Math.max(90, estimateTextWidth(track.name) / 2 + 18);
                                placedBoxes.push({ x1: trackX - trackHeaderHalfW, x2: trackX + trackHeaderHalfW, y1: trackY - 25, y2: trackY + 25 });
                                placedBoxes.push({ x1: historyX - 50, x2: historyX + 50, y1: trackY + 20, y2: trackY + 50 });
                                placedBoxes.push({ x1: filesX - 45, x2: filesX + 45, y1: trackY + 20, y2: trackY + 50 });

                                let maxFileW = 100;
                                if (track.files) {
                                    for (let fIndex = 0; fIndex < track.files.length; fIndex++) {
                                        const f = track.files[fIndex];
                                        const fn = f.path.split(/[\\/]/).pop();
                                        const fW = estimateTextWidth(fn) + 16;
                                        maxFileW = Math.max(maxFileW, fW);
                                        const fY = trackY + 75 + (fIndex * 30);
                                        placedBoxes.push({ x1: filesX - (fW / 2), x2: filesX + (fW / 2), y1: fY - 14, y2: fY + 14 });
                                    }
                                }
                                const obstacleRightBoundary = filesX + (maxFileW / 2) + 15;

if (combinedHistoryItems.length > 0) {
    const activeTrackEvent = combinedHistoryItems.find(item => item.itemType === 'creation' && activePathIds.has(item.data.id));
    const trackingTimestamp = activeTrackEvent ? activeTrackEvent.timestamp : Infinity;

                let prevNodeId = historyNodeId;
    
    const eventXPositions = new Map();
    const eventGroupBounds = new Map();
    
    for (let i = 0; i < combinedHistoryItems.length; ) {
        let groupEnd = i;
        while (groupEnd + 1 < combinedHistoryItems.length && 
               (getYForTimestamp(combinedHistoryItems[groupEnd + 1].timestamp) - 
                getYForTimestamp(combinedHistoryItems[i].timestamp)) < Y_THRESHOLD) {
            groupEnd++;
        }
        const group = combinedHistoryItems.slice(i, groupEnd + 1);
        const leftSide = [];
        const rightSide = [];
        if (group.length > 1) {            
            group.forEach(event => {
                if (event.itemType === 'creation') {
                    const childTrackX = adjustedXPositions.get(event.data.id);
                    const parentTrackX = adjustedXPositions.get(track.id);
                    if (childTrackX < parentTrackX) {
                        leftSide.push(event);
                    } else {
                        rightSide.push(event);
                    }
                }
            });
            group.forEach(event => {
                if (event.itemType !== 'creation') {
                    if (leftSide.length <= rightSide.length) {
                        leftSide.push(event);
                    } else {
                        rightSide.push(event);
                    }
                }
            });

            leftSide.forEach((event, index) => {
                eventXPositions.set(event.id, historyX - 15 - (index * 25));
            });
            
            rightSide.forEach((event, index) => {
                eventXPositions.set(event.id, historyX + 15 + (index * 25));
            });
        } else if (group.length === 1) {
            eventXPositions.set(group[0].id, historyX);
            leftSide.push(group[0]);
        }
        
        const minLeftIconX = leftSide.length > 0 ? (historyX - 15 - ((leftSide.length - 1) * 25)) : (historyX - 15);
        const maxRightIconX = rightSide.length > 0 ? (historyX + 15 + ((rightSide.length - 1) * 25)) : (historyX + 15);
        group.forEach(event => {
            eventGroupBounds.set(event.id, { minLeftIconX, maxRightIconX });
        });
        
        i = groupEnd + 1;
    }

                            // Dynamic collision avoidance system for canvas labels
                            const GAP_X = 14;
                            const GAP_Y = 6;
                            const ICON_MARGIN = 16;

                            function doesBoxOverlap(box) {
                                for (const b of placedBoxes) {
                                    const xOverlap = !(box.x2 + GAP_X <= b.x1 || box.x1 >= b.x2 + GAP_X);
                                    const yOverlap = !(box.y2 + GAP_Y <= b.y1 || box.y1 >= b.y2 + GAP_Y);
                                    if (xOverlap && yOverlap) {
                                        return b;
                                    }
                                }
                                return null;
                            }

                            // Register all event icons as obstacles so labels never cover any icon
                            combinedHistoryItems.forEach(item => {
                                const icX = preservedNodePositions.get(item.id) ?? (eventXPositions.get(item.id) ?? historyX);
                                const icY = getYForTimestamp(item.timestamp);
                                placedBoxes.push({ x1: icX - 16, x2: icX + 16, y1: icY - 16, y2: icY + 16 });
                            });

                            combinedHistoryItems.forEach(item => {
                                const itemY = getYForTimestamp(item.timestamp);
                                let itemX = preservedNodePositions.get(item.id) ?? (eventXPositions.get(item.id) ?? historyX);

                                const isEdgeOnActivePath = onActivePath && (item.timestamp <= trackingTimestamp);
                                const historyEdgeColor = isEdgeOnActivePath ? '#5eeb34' : '#1820fbff';

                                let iconConfig;
                                if (item.itemType === 'creation') {
                                    iconConfig = { 
                                        id: item.id, 
                                        shape: 'dot', 
                                        color: { background: 'rgb(195, 0, 255)', border: '#a000d1' }, 
                                        size: 7, 
                                        chronexData: { type: 'track_creation', forTrackId: item.data.id }
                                    };
                                    newNodes.add({ ...iconConfig, x: itemX, y: itemY, fixed: { y: true } });
                                } else {
                                    const side = itemX > historyX ? 1 : -1;
                                    const align = (side === -1) ? 'right' : 'left';
                                    const nameNodeId = \`name-\${item.id}\`;
                                    let nameText, nameColor;

                                    if (item.itemType === 'checkpoint') {
                                        const checkpoint = item.data;
                                        iconConfig = { 
                                            id: item.id, 
                                            shape: 'dot', 
                                            color: { background: '#eb8f34', border: '#c87a2a' }, 
                                            size: 7, 
                                            chronexData: { type: 'checkpoint', trackId: track.id, checkpointId: checkpoint.id } 
                                        };
                                        nameText = checkpoint.name;
                                        nameColor = { background: '#eb8f34', border: '#c87a2a' };
                                    } else { 
                                        const event = item.data;
                                        const visual = eventVisuals[event.type] || { icon: '?', color: '#fff', tooltip: () => 'Unknown Event' };
                                        const letterIconTypes = new Set(['file_rename', 'track_merge', 'track_rename', 'track_clone']);

                                        iconConfig = {
                                            id: item.id, 
                                            label: visual.icon,
                                            shape: 'circle',
                                            color: { background: visual.color, border: visual.color },
                                            font: { color: '#FFFFFF', align: 'center', size: 12 }
                                        };
                                        
                                        if (letterIconTypes.has(event.type)) {
                                            iconConfig.margin = { top: 5, right: 5, bottom: 5, left: 7 };
                                            iconConfig.font.vadjust = 1; 
                                        }

                                        if (event.type.startsWith('file_') && event.details?.path) {
                                            iconConfig.chronexData = { 
                                                type: 'file-event', 
                                                trackId: track.id, 
                                                relativePath: event.details.path, 
                                                status: event.type === 'file_delete' ? 'deleted' : 'present', 
                                                itemType: event.type === 'file_delete' ? 'trackfile-deleted' : 'trackfile' 
                                            };
                                        }
                                        nameText = visual.tooltip(event.details || {});
                                        nameColor = { background: visual.color, border: visual.color };
                                    }
                                    
                                    newNodes.add({ ...iconConfig, x: itemX, y: itemY, fixed: { y: true } });
                                    
                                    const nameLabel = showTimestamps ? 
                                        \`\${nameText}\n\${formatTimestamp(item.timestamp, false, true)}\` : 
                                        nameText;
                                    const labelWidth = Math.max(100, estimateTextWidth(nameText));
                                    const labelHeight = showTimestamps ? 38 : 24;
                                    const halfW = labelWidth / 2;
                                    const halfH = labelHeight / 2;

                                    let nameX;
                                    if (preservedNodePositions.has(nameNodeId)) {
                                        nameX = preservedNodePositions.get(nameNodeId);
                                        placedBoxes.push({
                                            x1: nameX - halfW,
                                            x2: nameX + halfW,
                                            y1: itemY - halfH,
                                            y2: itemY + halfH
                                        });
                                    } else {
                                        const bounds = eventGroupBounds.get(item.id) || { minLeftIconX: itemX, maxRightIconX: itemX };
                                        let guard = 0;
                                        if (side === -1) {
                                            // Place on left side: must be to the left of all left-side icons in this group
                                            const safeStartX = Math.min(itemX - 16, bounds.minLeftIconX - 16) - ICON_MARGIN;
                                            let testX = safeStartX - halfW;
                                            while (guard++ < 50) {
                                                const currentBox = {
                                                    x1: testX - halfW,
                                                    x2: testX + halfW,
                                                    y1: itemY - halfH,
                                                    y2: itemY + halfH
                                                };
                                                const collision = doesBoxOverlap(currentBox);
                                                if (!collision) break;
                                                // Shift further left past the colliding box
                                                testX = collision.x1 - GAP_X - halfW;
                                            }
                                            nameX = testX;
                                        } else {
                                            // Place on right side: must clear files column and all right-side icons
                                            const safeStartX = Math.max(itemX + 16, bounds.maxRightIconX + 16, obstacleRightBoundary) + ICON_MARGIN;
                                            let testX = safeStartX + halfW;
                                            while (guard++ < 50) {
                                                const currentBox = {
                                                    x1: testX - halfW,
                                                    x2: testX + halfW,
                                                    y1: itemY - halfH,
                                                    y2: itemY + halfH
                                                };
                                                const collision = doesBoxOverlap(currentBox);
                                                if (!collision) break;
                                                // Shift further right past the colliding box
                                                testX = collision.x2 + GAP_X + halfW;
                                            }
                                            nameX = testX;
                                        }

                                        placedBoxes.push({
                                            x1: nameX - halfW,
                                            x2: nameX + halfW,
                                            y1: itemY - halfH,
                                            y2: itemY + halfH
                                        });
                                    }
                                        
                                    newNodes.add({ 
                                        id: nameNodeId, 
                                        label: nameLabel, 
                                        x: nameX, 
                                        y: itemY, 
                                        fixed: { y: true }, 
                                        shape: 'box', 
                                        margin: { top: 3, right: 5, bottom: 3, left: 5 }, 
                                        color: nameColor, 
                                        font: { color: '#000000', size: 12, align: align, multi: true } 
                                    });
                                    
                                    newEdges.add({ 
                                        from: item.id, 
                                        to: nameNodeId, 
                                        color: { color: '#666' }, 
                                        dashes: [2, 2], 
                                        arrows: '', 
                                        smooth: false 
                                    });
                                }

                                newEdges.add({ 
                                    from: prevNodeId, 
                                    to: item.id, 
                                    color: { color: historyEdgeColor }, 
                                    dashes: false, 
                                    width: 2, 
                                    smooth: false 
                                });
                                prevNodeId = item.id;
                            });
}

                                const childTracks = allTracks.filter(t => t.parentId === track.id);
                                childTracks.forEach(child => {
                                    const creationNodeId = \`creation-\${child.id}\`;
                                    const childMainNodeId = \`track-\${child.id}\`;
                                    const isTrackOnActivePath = activePathIds.has(track.id) && activePathIds.has(child.id);
                                    const isTrackOnMainstreamPath = mainstreamLineageIds && mainstreamLineageIds.has(track.id) && mainstreamLineageIds.has(child.id);
                                    const trackColor = isTrackOnActivePath ? '#5eeb34' : (isTrackOnMainstreamPath ? '#FFD700' : '#999999');
                                    
                                    newEdges.add({ 
                                        from: creationNodeId, 
                                        to: childMainNodeId, 
                                        color: { color: trackColor }, 
                                        dashes: false, 
                                        width: isTrackOnMainstreamPath || isTrackOnActivePath ? 3 : 2, 
                                        smooth: { type: 'cubicBezier' } 
                                    });
                                });
                                
                                if (track.files && track.files.length > 0) {
                                    track.files.forEach((file, index) => {
                                        const fileNodeId = \`file-\${track.id}-\${index}\`;
                                        const fileName = file.path.split(/[\\/]/).pop();
                                        newNodes.add({ id: fileNodeId, label: fileName, title: file.path, shape: 'box', x: filesX, y: trackY + 75 + (index * 30), fixed: { y: true }, color: { background: file.status === 'present' ? '#418a50ff' : '#7d4a4a', border: '#3c3c3c' }, font: { color: '#FFFFFF', size: 12 }, chronexData: { type: 'file', trackId: track.id, relativePath: file.path, status: file.status, itemType: file.status === 'present' ? 'trackfile' : 'trackfile-deleted' } });
                                        newEdges.add({ from: filesNodeId, to: fileNodeId, color: { color: '#666666' }, smooth: false });
                                    });
                                }
                                if (track.files && track.files.length > 0) {
                                    const allRenameEventsInTrack = combinedHistoryItems
                                        .filter(item => item.itemType === 'api_event' && item.data.type === 'file_rename')
                                        .map(item => item.data.details);

                                    track.files.forEach((file, fileIndex) => {
                                        const fileNodeId = \`file-\${track.id}-\${fileIndex}\`;
                                        
                                        const allAliases = new Set([file.path]);
                                        let currentPath = file.path;
                                        let foundRename;
                                        do {
                                            foundRename = allRenameEventsInTrack.find(e => e.newPath === currentPath);
                                            if (foundRename) {
                                                allAliases.add(foundRename.path);
                                                currentPath = foundRename.path;
                                            }
                                        } while (foundRename);

                                        const fileHistoryEvents = combinedHistoryItems
                                            .filter(item => {
                                                if (item.itemType === 'api_event' && item.data.type.startsWith('file_')) {
                                                    const details = item.data.details;
                                                    return allAliases.has(details.path) || (details.newPath && allAliases.has(details.newPath));
                                                }
                                                return false;
                                            })
                                            .sort((a, b) => a.timestamp - b.timestamp);

                                        if (fileHistoryEvents.length > 0) {
                                            const firstEventNameNodeId = \`name-\${fileHistoryEvents[0].id}\`;

                                            newEdges.add({
                                                from: fileNodeId,
                                                to: firstEventNameNodeId,
                                                arrows: 'to',
                                                color: { color: '#00aaff' },
                                                width: 1,
                                                dashes: [2, 3]
                                            });

                                            for (let i = 0; i < fileHistoryEvents.length - 1; i++) {
                                                const fromNameNodeId = \`name-\${fileHistoryEvents[i].id}\`;
                                                const toNameNodeId = \`name-\${fileHistoryEvents[i + 1].id}\`;
                                                newEdges.add({
                                                    from: fromNameNodeId,
                                                    to: toNameNodeId,
                                                    arrows: 'to',
                                                    color: { color: '#00aaff' },
                                                    width: 1,
                                                    dashes: [2, 3]
                                                });
                                            }
                                        }
                                    });
                                }
                            });
                            allTracks.forEach(parentTrack => {
                                const childTracks = allTracks.filter(t => t.parentId === parentTrack.id);
                                if (!parentTrack.files || childTracks.length === 0) return;

                                parentTrack.files.forEach((parentFile, parentFileIndex) => {
                                    const parentFileNodeId = \`file-\${parentTrack.id}-\${parentFileIndex}\`;

                                    childTracks.forEach(childTrack => {
                                        if (!childTrack.files) return;
                                        
                                        const childFileIndex = childTrack.files.findIndex(f => f.path === parentFile.path);
                                        if (childFileIndex !== -1) {
                                            const childFileNodeId = \`file-\${childTrack.id}-\${childFileIndex}\`;
                                            newEdges.add({
                                                from: parentFileNodeId,
                                                to: childFileNodeId,
                                                arrows: 'to',
                                                color: { color: '#ff9900' },
                                                width: 1,
                                                dashes: [5, 5]
                                            });
                                        }
                                    });
                                });

                                // Capture exact horizontal container bounds [leftExtent, rightExtent] for this track
                                let minBoxX = trackX - 110;
                                let maxBoxX = trackX + 110;
                                if (typeof placedBoxes !== 'undefined' && placedBoxes.length > 0) {
                                    for (const b of placedBoxes) {
                                        if (b.x1 < minBoxX) minBoxX = b.x1;
                                        if (b.x2 > maxBoxX) maxBoxX = b.x2;
                                    }
                                }
                                trackContainerBounds.set(track.id, {
                                    leftExtent: Math.max(110, trackX - minBoxX),
                                    rightExtent: Math.max(110, maxBoxX - trackX)
                                });

                                const ownedIds = [];
                                newNodes.getIds().forEach(nid => {
                                    if (!seenNodeIds.has(nid)) {
                                        seenNodeIds.add(nid);
                                        ownedIds.push(nid);
                                    }
                                });
                                trackNodeIdSets.set(track.id, ownedIds);
                            });

                            // Pass 2: Dynamic container-based horizontal layout (exact asymmetric bounds, vertical Y untouched)
                            if (!preserveLayout && rootTrack) {
                                const TRACK_CONTAINER_GAP = 70;
                                const subtreeExtents = new Map();

                                function measureContainerSubtree(t) {
                                    const own = trackContainerBounds.get(t.id) || { leftExtent: 150, rightExtent: 150 };
                                    const children = allTracks
                                        .filter(c => c.parentId === t.id)
                                        .sort((a, b) => a.createdAt - b.createdAt);

                                    if (children.length === 0) {
                                        const ext = { left: own.leftExtent, right: own.rightExtent };
                                        subtreeExtents.set(t.id, ext);
                                        return ext;
                                    }

                                    const leftChildren = [];
                                    const rightChildren = [];
                                    children.forEach((child, idx) => {
                                        if (idx % 2 === 0) leftChildren.push(child);
                                        else rightChildren.push(child);
                                    });

                                    let leftCursor = -(own.leftExtent + TRACK_CONTAINER_GAP);
                                    let maxLeft = own.leftExtent;
                                    leftChildren.forEach(child => {
                                        const cExt = measureContainerSubtree(child);
                                        const childCenterOffset = leftCursor - cExt.right;
                                        const childFarLeft = -(childCenterOffset - cExt.left);
                                        if (childFarLeft > maxLeft) maxLeft = childFarLeft;
                                        leftCursor = childCenterOffset - cExt.left - TRACK_CONTAINER_GAP;
                                    });

                                    let rightCursor = own.rightExtent + TRACK_CONTAINER_GAP;
                                    let maxRight = own.rightExtent;
                                    rightChildren.forEach(child => {
                                        const cExt = measureContainerSubtree(child);
                                        const childCenterOffset = rightCursor + cExt.left;
                                        const childFarRight = childCenterOffset + cExt.right;
                                        if (childFarRight > maxRight) maxRight = childFarRight;
                                        rightCursor = childCenterOffset + cExt.right + TRACK_CONTAINER_GAP;
                                    });

                                    const ext = { left: maxLeft, right: maxRight };
                                    subtreeExtents.set(t.id, ext);
                                    return ext;
                                }

                                const packedXPositions = new Map();
                                function placeContainerSubtree(t, centerX) {
                                    const finalX = t.ui?.graph?.x !== undefined ? t.ui.graph.x : centerX;
                                    packedXPositions.set(t.id, finalX);

                                    const own = trackContainerBounds.get(t.id) || { leftExtent: 150, rightExtent: 150 };
                                    const children = allTracks
                                        .filter(c => c.parentId === t.id)
                                        .sort((a, b) => a.createdAt - b.createdAt);

                                    const leftChildren = [];
                                    const rightChildren = [];
                                    children.forEach((child, idx) => {
                                        if (idx % 2 === 0) leftChildren.push(child);
                                        else rightChildren.push(child);
                                    });

                                    let leftCursor = finalX - own.leftExtent - TRACK_CONTAINER_GAP;
                                    leftChildren.forEach(child => {
                                        const cExt = subtreeExtents.get(child.id) || { left: 150, right: 150 };
                                        const childCenterX = leftCursor - cExt.right;
                                        placeContainerSubtree(child, childCenterX);
                                        leftCursor = childCenterX - cExt.left - TRACK_CONTAINER_GAP;
                                    });

                                    let rightCursor = finalX + own.rightExtent + TRACK_CONTAINER_GAP;
                                    rightChildren.forEach(child => {
                                        const cExt = subtreeExtents.get(child.id) || { left: 150, right: 150 };
                                        const childCenterX = rightCursor + cExt.left;
                                        placeContainerSubtree(child, childCenterX);
                                        rightCursor = childCenterX + cExt.right + TRACK_CONTAINER_GAP;
                                    });
                                }

                                measureContainerSubtree(rootTrack);
                                placeContainerSubtree(rootTrack, 0);

                                const nodeUpdates = [];
                                allTracks.forEach(t => {
                                    const oldX = adjustedXPositions.get(t.id);
                                    const newX = packedXPositions.get(t.id);
                                    if (typeof oldX !== 'number' || typeof newX !== 'number') return;
                                    const deltaX = newX - oldX;
                                    trackXPositions.set(t.id, newX);
                                    if (Math.abs(deltaX) < 0.5) return;
                                    const ownedIds = trackNodeIdSets.get(t.id) || [];
                                    ownedIds.forEach(nid => {
                                        const nd = newNodes.get(nid);
                                        if (nd && typeof nd.x === 'number') {
                                            nodeUpdates.push({ id: nid, x: nd.x + deltaX });
                                        }
                                    });
                                });
                                if (nodeUpdates.length > 0) {
                                    newNodes.update(nodeUpdates);
                                }
                            }

                            network.setData({ nodes: newNodes, edges: newEdges });
                        }
                        
                        const settingsHeader = document.getElementById('settings-header');
                        const settingsBody = document.getElementById('settings-body');
                        const settingsToggle = document.getElementById('settings-toggle');

                        if (settingsHeader) {
                            settingsHeader.addEventListener('click', () => {
                                const isHidden = settingsBody.style.display === 'none';
                                if (isHidden) {
                                    settingsBody.style.display = 'block';
                                    settingsToggle.textContent = '[-]';
                                } else {
                                    settingsBody.style.display = 'none';
                                    settingsToggle.textContent = '[+]';
                                }
                            });
                        }
                        
                        let activityDisplaySettings = { blendFactor: 0.3, opacity: 0.75, grayLevel: 130 };
                        const blendSlider = document.getElementById('blend-slider');
                        const blendValueSpan = document.getElementById('blend-value');
                        const opacitySlider = document.getElementById('opacity-slider');
                        const opacityValueSpan = document.getElementById('opacity-value');
                        const graySlider = document.getElementById('gray-slider');
                        const grayValueSpan = document.getElementById('gray-value');

                        blendSlider.addEventListener('input', (e) => {
                            const value = parseInt(e.target.value, 10) / 100;
                            activityDisplaySettings.blendFactor = value;
                            blendValueSpan.textContent = \`\${e.target.value}%\`;
                            network.redraw();
                            saveSetting('blendFactor', value);
                        });

                        opacitySlider.addEventListener('input', (e) => {
                            const value = parseInt(e.target.value, 10) / 100;
                            activityDisplaySettings.opacity = value;
                            opacityValueSpan.textContent = \`\${e.target.value}%\`;
                            network.redraw();
                            saveSetting('opacity', value);
                        });

                        graySlider.addEventListener('input', (e) => {
                            const value = parseInt(e.target.value, 10);
                            activityDisplaySettings.grayLevel = value;
                            if (value === 0) {
                                grayValueSpan.textContent = i18n.black || 'Black';
                            } else if (value === 255) {
                                grayValueSpan.textContent = i18n.white || 'White';
                            } else {
                                grayValueSpan.textContent = i18n.grey || 'Grey';
                            }
                            network.redraw();
                            saveSetting('grayLevel', value);
                        });

                        function updateGapThresholdUI() {
                            gapThresholdContainer.style.opacity = isCompressionEnabled ? '1' : '0.5';
                            gapThresholdInput.disabled = !isCompressionEnabled;
                        }

                        compressToggle.addEventListener('change', () => {
                            const currentPosition = network.getViewPosition();
                            const currentScale = network.getScale();
                            const timestampAtCenter = getTimestampForY(currentPosition.y);

                            isCompressionEnabled = compressToggle.checked;
                            updateGapThresholdUI();
                            saveSetting('compressionEnabled', isCompressionEnabled);
                            
                            rebuildAndRenderAll();

                            const newY = getYForTimestamp(timestampAtCenter);
                            network.moveTo({
                                position: { x: currentPosition.x, y: newY },
                                scale: currentScale
                            });
                        });

                        timestampsToggle.addEventListener('change', () => {
                            const currentPosition = network.getViewPosition();
                            const currentScale = network.getScale();

                            showTimestamps = timestampsToggle.checked;
                            saveSetting('showTimestamps', showTimestamps);
                            
                            rebuildAndRenderAll(true);

                            network.moveTo({
                                position: currentPosition,
                                scale: currentScale,
                                animation: false 
                            });
                        });

                        gapThresholdInput.addEventListener('input', () => {
                            const hours = parseInt(gapThresholdInput.value, 10);
                            if (!isNaN(hours) && hours > 0) {
                                const currentPosition = network.getViewPosition();
                                const currentScale = network.getScale();
                                const timestampAtCenter = getTimestampForY(currentPosition.y);

                                gapThresholdHours = hours;
                                saveSetting('gapThreshold', gapThresholdHours);
                                
                                rebuildAndRenderAll();

                                const newY = getYForTimestamp(timestampAtCenter);
                                network.moveTo({
                                    position: { x: currentPosition.x, y: newY },
                                    scale: currentScale
                                });
                            }
                        });
                        
                        function hideContextMenu() {
                            if (contextMenu) contextMenu.style.display = 'none';
                        }
                        
                        function createMenuItem(text, command, payload, disabled = false) {
                            const item = document.createElement('div');
                            item.className = 'context-menu-item';
                            if (disabled) {
                                item.classList.add('disabled');
                            } else {
                                item.dataset.command = command;
                                if (payload) {
                                    item.dataset.payload = JSON.stringify(payload);
                                }
                            }
                            item.textContent = text;
                            return item;
                        }
                        
                        function createMenuSeparator() {
                            const separator = document.createElement('div');
                            separator.className = 'context-menu-separator';
                            return separator;
                        }

                        function showContextMenu(domPosition, nodeData) {
                            if (!contextMenu) return;                            
                            contextMenu.style.backgroundColor = '';
                            contextMenu.style.border = '';
                            contextMenu.style.minWidth = '';
                            contextMenu.style.minHeight = '';
                            contextMenu.style.position = 'absolute'; 
                            contextMenu.style.zIndex = '1000';
                            contextMenu.innerHTML = '';                            
                            switch(nodeData.type) {
                                case 'track': {
                                    const { trackId, status } = nodeData;
                                    contextMenu.appendChild(createMenuItem(i18n.switchToTrack, 'chronex.track.switchTrack', { entityId: trackId }, trackId === activeTrackId));
                                    contextMenu.appendChild(createMenuSeparator());
                                    contextMenu.appendChild(createMenuItem(i18n.showTrackHistory, 'chronex.track.showTrackHistory', { entityId: trackId }));
                                    contextMenu.appendChild(createMenuSeparator());
                                    contextMenu.appendChild(createMenuItem(i18n.renameTrack, 'chronex.track.renameTrack', { entityId: trackId }));
                                    contextMenu.appendChild(createMenuItem(i18n.cloneTrack, 'chronex.track.cloneTrack', { entityId: trackId }));
                                    contextMenu.appendChild(createMenuItem(i18n.createTrackFromHere, 'chronex.chronicle.createTrack', null));
                                    contextMenu.appendChild(createMenuSeparator());
                                    if (status === 'archived') {
                                        contextMenu.appendChild(createMenuItem(i18n.restoreTrack, 'chronex.track.restoreTrack', { entityId: trackId }));
                                    } else {
                                        contextMenu.appendChild(createMenuItem(i18n.archiveTrack, 'chronex.track.archiveTrack', { entityId: trackId }));
                                    }
                                    break;
                                }
                                case 'file': {
                                    const { trackId, relativePath, status, itemType } = nodeData;
                                    
                                    const openFilePayload = { trackId: trackId, relativePath: relativePath };                    
                                    const genericPayload = { entityId: trackId, relativePath: relativePath, itemType: itemType };

                                    contextMenu.appendChild(createMenuItem(i18n.openFile, 'chronex.track.openTrackFile', openFilePayload));
                                    contextMenu.appendChild(createMenuItem(i18n.showFileHistoryTrack, 'chronex.chronicle.showFileHistory', genericPayload));
                                    contextMenu.appendChild(createMenuSeparator());
                                    contextMenu.appendChild(createMenuItem(i18n.compareWithCurrent, 'chronex.trackfile.compare', genericPayload));
                                    contextMenu.appendChild(createMenuItem(i18n.selectForCompare, 'chronex.trackfile.selectForCompare', genericPayload));
                                    contextMenu.appendChild(createMenuItem(i18n.compareWithSelected, 'chronex.trackfile.compareWithSelected', genericPayload));
                                    contextMenu.appendChild(createMenuSeparator());

                                    const isRestorable = status === 'deleted' || status === 'missing';
                                    contextMenu.appendChild(createMenuItem(
                                        i18n.restoreFile, 
                                        'chronex.trackfile.restore', 
                                        genericPayload,
                                        !isRestorable
                                    ));
                                    break;
                                }
                                case 'checkpoint': {
                                    contextMenu.appendChild(createMenuItem(i18n.noActionsAvailable, '', null, true));
                                    break;
                                }
                                case 'file-event': {
                                    const { trackId, relativePath } = nodeData;
                                    const openFilePayload = { trackId: trackId, relativePath: relativePath };
                                    const genericPayload = { entityId: trackId, relativePath: relativePath };

                                    contextMenu.appendChild(createMenuItem(i18n.openFileReadOnly, 'chronex.track.openTrackFile', openFilePayload));
                                    contextMenu.appendChild(createMenuItem(i18n.showLinearHistory, 'chronex.chronicle.showFileHistory', genericPayload));
                                    contextMenu.appendChild(createMenuSeparator());
                                    contextMenu.appendChild(createMenuItem(i18n.compareWithCurrent, 'chronex.trackfile.compare', genericPayload));
                                    contextMenu.appendChild(createMenuItem(i18n.selectForCompare, 'chronex.trackfile.selectForCompare', genericPayload));
                                    contextMenu.appendChild(createMenuItem(i18n.compareWithSelected, 'chronex.trackfile.compareWithSelected', genericPayload));
                                    break;
                                }
                            }
                            
                            contextMenu.style.display = 'block';
                            contextMenu.style.left = \`\${domPosition.x}px\`;
                            contextMenu.style.top = \`\${domPosition.y}px\`;
                        }


                        network.on('oncontext', function(params) {
                            params.event.preventDefault();

                            const clickPos = params.pointer.canvas;
                            const allNodeIds = newNodes.getIds();
                            let clickedNodeId = null;

                            for (const nodeId of allNodeIds) {
                                try {
                                    const boundingBox = network.getBoundingBox(nodeId);
                                    if (
                                        clickPos.x >= boundingBox.left && clickPos.x <= boundingBox.right &&
                                        clickPos.y >= boundingBox.top && clickPos.y <= boundingBox.bottom
                                    ) {
                                        clickedNodeId = nodeId;
                                        break;
                                    }
                                } catch (e) {
                                    // ignore
                                }
                            }

                            if (!clickedNodeId) {
                                hideContextMenu();
                                network.unselectAll();
                                return;
                            }

                            network.selectNodes([clickedNodeId]);

                            const clickedNode = newNodes.get(clickedNodeId);
                            let data = clickedNode?.chronexData;

                            if (clickedNode && !data) {
                                const parts = clickedNode.id.split('-');
                                if (parts[0] === 'name' || parts[0] === 'ts') {
                                    parts.shift();
                                    const baseId = parts.join('-');
                                    const masterNode = newNodes.get(baseId);
                                    data = masterNode?.chronexData;
                                }
                            }

                            if (data) {
                                showContextMenu(params.pointer.DOM, data);
                            } else {
                                hideContextMenu();
                            }
                        });

                        window.addEventListener('click', (e) => {
                            if (!contextMenu.contains(e.target)) {
                                hideContextMenu();
                            }
                        });

                        contextMenu.addEventListener('click', (e) => {
                            const target = e.target.closest('.context-menu-item');
                            if (!target || target.classList.contains('disabled')) return;
                            const { command, payload } = target.dataset;
                            if (command) {
                                vscode.postMessage({ command, payload: payload ? JSON.parse(payload) : undefined });
                            }
                            hideContextMenu();
                        });

                        window.addEventListener('message', event => {
                            const message = event.data;
                            switch (message.command) {
                                case 'updateData':
                                    // console.log('Received new data, updating graph...');
                                    const currentViewport = {
                                        scale: network.getScale(),
                                        position: network.getViewPosition()
                                    };

                                    rootTrack = message.payload.rootTrack;
                                    activeTrackId = message.payload.activeTrackId;
                                    if (message.payload.mainstreamTrackId !== undefined) {
                                        mainstreamTrackId = message.payload.mainstreamTrackId;
                                    }
                                    if (Array.isArray(message.payload.mainstreamLineageIds)) {
                                        mainstreamLineageIds = new Set(message.payload.mainstreamLineageIds);
                                    }
                                    if (Array.isArray(message.payload.mainstreamPath)) {
                                        mainstreamPath = message.payload.mainstreamPath;
                                    }

                                    allTracks.length = 0; 
                                    collectTracks(rootTrack);
                                    layoutCalculated = false;
                                    rebuildAndRenderAll();

                                    network.moveTo(currentViewport);
                                    break;
                            }
                        });


                        network.on('beforeDrawing', function(ctx) {
                            if (!getYForTimestamp) return;

                            const view = { start: network.canvas.DOMtoCanvas({x: 0, y: 0}), end: network.canvas.DOMtoCanvas({x: container.clientWidth, y: container.clientHeight}) };
                            
                            ctx.save();
                            allTracks.forEach(track => {
                                if (track.activityPeriods && track.activityPeriods.length > 0) {
                                    const activityColor = transformActivityColor(track.color, activityDisplaySettings);
                                    ctx.fillStyle = activityColor;
                                    
                                    track.activityPeriods.forEach(period => {
                                        if (period.endTime) {
                                            const yStart = getYForTimestamp(period.startTime);
                                            const yEnd = getYForTimestamp(period.endTime);
                                            if (yEnd < view.start.y || yStart > view.end.y) return;
                                            const height = Math.max(1, yEnd - yStart);
                                            ctx.fillRect(view.start.x, yStart, view.end.x - view.start.x, height);
                                        }
                                    });
                                }
                            });
                            ctx.restore();
                            
                            if (isCompressionEnabled && timeGaps) {
                                ctx.save();
                                ctx.lineWidth = 0.5;
                                timeGaps.forEach(gap => {
                                    const yStart = getYForTimestamp(gap.start);
                                    const yEnd = getYForTimestamp(gap.end);

                                    if (yEnd < view.start.y || yStart > view.end.y) {
                                        return;
                                    }
                                    
                                    ctx.strokeStyle = 'rgba(255, 100, 100, 0.7)';
                                    ctx.setLineDash([4, 4]);
                                    ctx.beginPath();
                                    ctx.moveTo(view.start.x, yStart);
                                    ctx.lineTo(view.end.x, yStart);
                                    ctx.stroke();

                                    const startLabelText = formatTimestamp(gap.start, false, true);
                                    ctx.fillStyle = 'rgba(255, 150, 150, 0.9)';
                                    ctx.fillText(\`› \${startLabelText}\`, view.start.x + 5, yStart + 13);

                                    ctx.strokeStyle = 'rgba(100, 255, 100, 0.7)';
                                    ctx.setLineDash([4, 4]);
                                    ctx.beginPath();
                                    ctx.moveTo(view.start.x, yEnd);
                                    ctx.lineTo(view.end.x, yEnd);
                                    ctx.stroke();
                                });
                                ctx.restore();
                            }

                            const totalVisibleY = getYForTimestamp(maxTimestamp);
                            if (totalVisibleY <= 0) return;

                            const visibleYStart = view.start.y;
                            const visibleYEnd = view.end.y;
                            const hourInMs = 3600000;
                            
                            let startTsSearch = minTimestamp;
                            let endTsSearch = maxTimestamp;
                            for(let i=0; i<20; i++) { 
                                let midTs = (startTsSearch + endTsSearch) / 2;
                                if (getYForTimestamp(midTs) < visibleYStart) {
                                    startTsSearch = midTs;
                                } else {
                                    endTsSearch = midTs;
                                }
                            }
                            const foundStartTs = startTsSearch;
                            let currentTime = Math.floor(foundStartTs / hourInMs) * hourInMs;
                            let currentGapIndex = timeGaps.findIndex(gap => gap.end > currentTime);
                            if (currentGapIndex === -1) currentGapIndex = timeGaps.length;
                            if (currentTime <= minTimestamp) {
                                currentTime += hourInMs;
                            }

                            ctx.strokeStyle = '#555555';
                            ctx.setLineDash([2, 4]);
                            ctx.lineWidth = 1;
                            ctx.font = '11px var(--vscode-editor-font-family)';
                            ctx.fillStyle = '#888888';
                            const startY = getYForTimestamp(minTimestamp);
                            if (startY >= visibleYStart && startY <= visibleYEnd) {
                                ctx.save();
                                ctx.strokeStyle = '#FFC700';
                                ctx.fillStyle = '#FFC700';
                                ctx.setLineDash([]); 
                                ctx.beginPath();
                                ctx.moveTo(view.start.x, startY);
                                ctx.lineTo(view.end.x, startY);
                                ctx.stroke();
                                const startLabel = formatTimestamp(minTimestamp, false, true);
                                ctx.fillText(startLabel, view.start.x + 5, startY - 5);
                                ctx.restore();
                            }
                            while (true) {
                                const y = getYForTimestamp(currentTime);
                                if (y > visibleYEnd + PIXELS_PER_HOUR) break;
                                
                                if (isCompressionEnabled && timeGaps[currentGapIndex] && currentTime >= timeGaps[currentGapIndex].start) {
                                    const gap = timeGaps[currentGapIndex];
                                    currentTime = gap.end;
                                    currentGapIndex++;
                                    continue; 
                                }
                                
                                if (y >= visibleYStart) {
                                    ctx.beginPath();
                                    ctx.moveTo(view.start.x, y);
                                    ctx.lineTo(view.end.x, y);
                                    ctx.stroke();
                                    const label = formatTimestamp(currentTime, false, true);
                                    ctx.fillText(label, view.start.x + 5, y - 5);
                                }
                                currentTime += hourInMs;
                            }
                            ctx.setLineDash([]);
                        });

                        let lastSelectedFileId = null;
                        let lastNodesWithModifiedColor = [];
                        network.on('select', function (params) {
                            if (lastNodesWithModifiedColor.length > 0) {
                                const nodesToReset = lastNodesWithModifiedColor
                                    .filter(nodeId => newNodes.get(nodeId)) 
                                    .map(nodeId => ({ id: nodeId, font: { color: '#FFFFFF' } }));
                                if (nodesToReset.length > 0) newNodes.update(nodesToReset);
                            }
                            lastNodesWithModifiedColor = [];

                            const selectedNodeId = params.nodes[0];
                            if (!selectedNodeId) {
                                network.unselectAll();
                                return;
                            }

                            const node = newNodes.get(selectedNodeId);
                            let masterNode = node;
                            let baseId = selectedNodeId;

                            if (node && !node.chronexData) {
                                const parts = selectedNodeId.split('-');
                                if (parts[0] === 'name' || parts[0] === 'ts') {
                                    parts.shift();
                                    baseId = parts.join('-');
                                    masterNode = newNodes.get(baseId);
                                }
                            }
                            if (!masterNode || !masterNode.chronexData) return;

                            let nodesToSelect = new Set([selectedNodeId]);
                            let edgesToSelect = new Set();
                            let nodesToUpdateColor = [];
                            const itemType = masterNode.chronexData.itemType || masterNode.chronexData.type;
                            const allEdges = network.body.data.edges.get();

                            if (itemType === 'trackfile' || itemType === 'trackfile-deleted' || itemType === 'file-event') {
                                const isFileNode = itemType === 'trackfile' || itemType === 'trackfile-deleted';
                                const trackId = masterNode.chronexData.trackId;
                                const relativePath = masterNode.chronexData.relativePath;
                                const track = allTracks.find(t => t.id === trackId);

                                const combinedHistoryItems = [
                                    ...(track.checkpoints || []).map(c => ({ id: \`checkpoint-\${c.id}\`, timestamp: c.createdAt, itemType: 'checkpoint', data: c })),
                                    ...(track.events || []).map((e, i) => ({ id: \`event-\${track.id}-\${i}\`, timestamp: e.timestamp, itemType: 'api_event', data: e })),
                                    ...allTracks.filter(t => t.parentId === track.id).map(t => ({ id: \`creation-\${t.id}\`, timestamp: t.createdAt, itemType: 'creation', data: t }))
                                ].sort((a, b) => a.timestamp - b.timestamp);
                                
                                const allRenameEventsInTrack = combinedHistoryItems.filter(item => item.itemType === 'api_event' && item.data.type === 'file_rename').map(item => item.data.details);
                                const allAliases = new Set([relativePath]);
                                let currentPath = relativePath;
                                let foundRename;
                                do {
                                    foundRename = allRenameEventsInTrack.find(e => e.newPath === currentPath);
                                    if (foundRename) {
                                        allAliases.add(foundRename.path);
                                        currentPath = foundRename.path;
                                    }
                                } while (foundRename);

                                const fileHistoryEvents = combinedHistoryItems.filter(item => {
                                    if (item.itemType === 'api_event' && item.data.type.startsWith('file_')) {
                                        const details = item.data.details;
                                        return allAliases.has(details.path) || (details.newPath && allAliases.has(details.newPath));
                                    }
                                    return false;
                                });

                                if (isFileNode) {
                                    nodesToUpdateColor.push({ id: selectedNodeId, font: { color: '#000000' } });
                                    lastNodesWithModifiedColor.push(selectedNodeId);

                                    if (fileHistoryEvents.length > 0) {
                                        const firstEventNameNodeId = \`name-\${fileHistoryEvents[0].id}\`;
                                        const edgeToFile = allEdges.find(e => e.from === selectedNodeId && e.to === firstEventNameNodeId);
                                        if (edgeToFile) edgesToSelect.add(edgeToFile.id);
                                        for (let i = 0; i < fileHistoryEvents.length - 1; i++) {
                                            const fromNameNodeId = \`name-\${fileHistoryEvents[i].id}\`;
                                            const toNameNodeId = \`name-\${fileHistoryEvents[i + 1].id}\`;
                                            const edgeBetween = allEdges.find(e => e.from === fromNameNodeId && e.to === toNameNodeId);
                                            if (edgeBetween) edgesToSelect.add(edgeBetween.id);
                                        }
                                    }
                                    
                                    let currentNodeId = selectedNodeId;
                                    while(true) {
                                        const incomingEdge = allEdges.find(e => e.to === currentNodeId && e.color && e.color.color === '#ff9900');
                                        if (incomingEdge) {
                                            edgesToSelect.add(incomingEdge.id);
                                            const parentNodeId = incomingEdge.from;
                                            nodesToUpdateColor.push({ id: parentNodeId, font: { color: '#000000' } });
                                            lastNodesWithModifiedColor.push(parentNodeId);
                                            currentNodeId = parentNodeId;
                                        } else {
                                            break;
                                        }
                                    }
                                }
                            }
                            
                            network.setSelection({
                                nodes: Array.from(nodesToSelect),
                                edges: Array.from(edgesToSelect)
                            }, {
                                highlightEdges: false
                            });

                            if (nodesToUpdateColor.length > 0) {
                                newNodes.update(nodesToUpdateColor);
                            }
                        });

                        
                        network.on('doubleClick', function(params) {
                            const { nodes: clickedNodeIds } = params;
                            if (!clickedNodeIds || clickedNodeIds.length === 0) {
                                return;
                            }
                            const clickedNodeId = clickedNodeIds[0];
                            const node = newNodes.get(clickedNodeId);
                            if (node && node.chronexData && node.chronexData.type === 'file') {
                                vscode.postMessage({
                                    command: 'chronex.track.openTrackFile',
                                    payload: {
                                        trackId: node.chronexData.trackId,
                                        relativePath: node.chronexData.relativePath
                                    }
                                });
                                return;
                            }

                            if (!clickedNodeId.startsWith('track-')) {
                                return;
                            }

                            const trackId = clickedNodeId.replace('track-', '');
                            const descendantIds = allTracks
                                .filter(t => t.parentId === trackId)
                                .map(t => \`track-\${t.id}\`);

                            const selection = [clickedNodeId, ...descendantIds];
                            network.setSelection({ nodes: selection }, { highlightEdges: false });
                        });
                        
                        let dragContext = null;

                        network.on("dragStart", function (params) {
                            if (!params.nodes || params.nodes.length === 0) {
                                dragContext = null;
                                return;
                            }

                            const allRelatedNodeIds = new Set();
                            let isLaneDrag = false;

                            params.nodes.forEach(nodeId => {
                                if (nodeId.startsWith('track-')) {
                                    isLaneDrag = true;
                                    const trackId = nodeId.replace('track-', '');
                                    const track = allTracks.find(t => t.id === trackId);

                                    if (track) {
                                        allRelatedNodeIds.add(nodeId);
                                        allRelatedNodeIds.add(\`history-\${trackId}\`);
                                        allRelatedNodeIds.add(\`files-\${trackId}\`);
                                        
                                        if (track.parentId) {
                                            allRelatedNodeIds.add(\`ts-creation-\${track.id}\`);
                                        }
                                        
                                        const historyItems = [
                                            ...(track.checkpoints || []).flatMap(c => [\`checkpoint-\${c.id}\`, \`name-checkpoint-\${c.id}\`, \`ts-checkpoint-\${c.id}\`]),
                                            ...(track.events || []).map((e, i) => \`event-\${track.id}-\${i}\`).flatMap(id => [id, \`name-\${id}\`, \`ts-\${id}\`])
                                        ];
                                        historyItems.forEach(id => allRelatedNodeIds.add(id));
                                        
                                        if (track.files) {
                                            track.files.forEach((f, i) => allRelatedNodeIds.add(\`file-\${track.id}-\${i}\`));
                                        }
                                        
                                        const childTracks = allTracks.filter(t => t.parentId === track.id);
                                        childTracks.forEach(child => {
                                            allRelatedNodeIds.add(\`creation-\${child.id}\`);
                                        });
                                    }
                                } else if (nodeId.includes('-checkpoint-') || nodeId.includes('-event-')) {
                                    const isCheckpoint = nodeId.includes('-checkpoint-');
                                    const baseIdWithoutPrefix = isCheckpoint ? nodeId.split('-checkpoint-')[1] : nodeId.split('-event-')[1];
                                    const baseId = isCheckpoint ? \`checkpoint-\${baseIdWithoutPrefix}\` : \`event-\${baseIdWithoutPrefix}\`;
                                    
                                    const nameNodeId = \`name-\${baseId}\`;
                                    const tsNodeId = \`ts-\${baseId}\`;
                                    const iconNodeId = baseId;
                                    
                                    if (nodeId.startsWith('name-')) {
                                        allRelatedNodeIds.add(nameNodeId);
                                        allRelatedNodeIds.add(tsNodeId);
                                    } else if (nodeId.startsWith('ts-')) {
                                        allRelatedNodeIds.add(tsNodeId);
                                    } else {
                                        allRelatedNodeIds.add(iconNodeId);
                                        allRelatedNodeIds.add(nameNodeId);
                                        allRelatedNodeIds.add(tsNodeId);
                                    }
                                }
                            });

                            if (allRelatedNodeIds.size > 0) {
                                dragContext = {
                                    mainNodeId: params.nodes[0],
                                    isLaneDrag: isLaneDrag,
                                    relatedNodeIds: Array.from(allRelatedNodeIds),
                                    initialPositions: network.getPositions(Array.from(allRelatedNodeIds)),
                                    pointer: params.pointer.canvas
                                };
                            } else {
                                dragContext = null;
                            }
                        });

                        network.on("dragging", function (params) {
                            if (dragContext) {
                                const newPointer = params.pointer.canvas;
                                const deltaX = newPointer.x - dragContext.pointer.x;
                                
                                const updatedNodes = dragContext.relatedNodeIds.map(nodeId => {
                                    const initialPos = dragContext.initialPositions[nodeId];
                                    if (initialPos) {
                                        return { id: nodeId, x: initialPos.x + deltaX };
                                    }
                                    return null;
                                }).filter(n => n !== null);

                                if (updatedNodes.length > 0) {
                                    const nodesDataSet = network.body.data.nodes;
                                    nodesDataSet.update(updatedNodes);
                                }
                            }
                        });

                        network.on("dragEnd", function (params) {
                            if (dragContext && dragContext.isLaneDrag) {
                                const finalPosition = network.getPositions([dragContext.mainNodeId])[dragContext.mainNodeId];
                                if (finalPosition) {
                                    const trackId = dragContext.mainNodeId.replace('track-', '');
                                    vscode.postMessage({ command: 'saveNodePosition', trackId: trackId, x: finalPosition.x });
                                }
                            }
                            dragContext = null;
                        });

                        network.on('zoom', saveViewport);
                        network.on('dragEnd', saveViewport);

                        updateGapThresholdUI();
                        const tooltip = document.getElementById('activity-tooltip');
                        let mouseMoveTimer = null;

                        container.addEventListener('wheel', (event) => {
                            
                            if (event.ctrlKey) {
                                event.preventDefault();
                                event.stopImmediatePropagation(); 

                                // console.log(\`[TimeZoom] Delta: \${event.deltaY}, Old Pixels/Hr: \${PIXELS_PER_HOUR}\`);

                                const zoomFactor = 1.1;
                                const direction = event.deltaY > 0 ? -1 : 1;
                                const oldPixels = PIXELS_PER_HOUR;

                                if (direction > 0) {
                                    PIXELS_PER_HOUR *= zoomFactor;
                                } else {
                                    PIXELS_PER_HOUR /= zoomFactor;
                                }

                                if (PIXELS_PER_HOUR < MIN_PIXELS) PIXELS_PER_HOUR = MIN_PIXELS;
                                if (PIXELS_PER_HOUR > MAX_PIXELS) PIXELS_PER_HOUR = MAX_PIXELS;

                                // console.log(\`[TimeZoom] New Pixels/Hr: \${PIXELS_PER_HOUR}\`);

                                if (oldPixels !== PIXELS_PER_HOUR) {
                                    const centerPos = network.getViewPosition();
                                    const centerScale = network.getScale(); 
                                    const centerTimestamp = getTimestampForY(centerPos.y);
                                    rebuildAndRenderAll();
                                    const newY = getYForTimestamp(centerTimestamp);
                                    network.moveTo({
                                        position: { x: centerPos.x, y: newY },
                                        scale: centerScale, 
                                        animation: false
                                    });
                                }
                                return;
                            }

                            if (event.shiftKey) {
                                // console.log('[Shift+Scroll] Detected');
                                // event.preventDefault();
                                // event.stopImmediatePropagation();
                                return;
                            }
                        }, { passive: false, capture: true });

                        container.addEventListener('mousemove', function(event) {
                            tooltip.style.display = 'none'; 
                            clearTimeout(mouseMoveTimer);
                            
                            mouseMoveTimer = setTimeout(() => {
                                const rect = container.getBoundingClientRect();
                                const domX = event.clientX - rect.left;
                                const domY = event.clientY - rect.top;

                                const canvasCoords = network.DOMtoCanvas({ x: domX, y: domY });
                                const timestampAtCursor = getTimestampForY(canvasCoords.y);
                                
                                if (!timestampAtCursor) return;

                                let activeTrackName = null;
                                
                                for (let i = allTracks.length - 1; i >= 0; i--) {
                                    const track = allTracks[i];
                                    if (track.activityPeriods) {
                                        const isTrackActive = track.activityPeriods.some(p => 
                                            p.startTime && p.endTime && 
                                            timestampAtCursor >= p.startTime && timestampAtCursor <= p.endTime
                                        );
                                        
                                        if (isTrackActive) {
                                            activeTrackName = track.name; 
                                            break;
                                        }
                                    }
                                }

                                if (activeTrackName) {
                                    tooltip.innerHTML = \`\${activeTrackName}\`;
                                    tooltip.style.left = (event.clientX + 15) + 'px';
                                    tooltip.style.top = (event.clientY + 10) + 'px';
                                    tooltip.style.display = 'block';
                                }
                            }, 300);
                        });

                        container.addEventListener('mouseleave', function() {
                            clearTimeout(mouseMoveTimer);
                            tooltip.style.display = 'none';
                        });
                        applySavedControlState();
                        rebuildAndRenderAll();
                        applySavedViewport(); 
                    }
                    if (document.readyState === 'loading') {
                        document.addEventListener('DOMContentLoaded', initializeGraph);
                    } else {
                        initializeGraph();
                    }
                </script>
            </body>
        </html>
        `;
    }

}



