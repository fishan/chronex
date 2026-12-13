// src/webview/track-timeline/TrackTimelineManager.ts
/*
 * Copyright (c) 2025 Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * * Free for personal, non-commercial use.
 * Commercial use requires a paid subscription.
 * See LICENSE file for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { HistoryService } from '../../services/HistoryService';
import { TrackService } from '../../services/TrackService';
import { FileHistoryManager } from '../file-history/FileHistoryManager';
import { ITrack, ICheckpoint, IGarlandEvent } from '../../models/chronicle.models';
import { getNonce, convertTrackTreeColors } from '../utils';

export class TrackTimelineManager {
    private readonly context: vscode.ExtensionContext;
    private readonly historyService: HistoryService;
    private readonly trackService: TrackService;
    private readonly fileHistoryManager: FileHistoryManager;
    private readonly SETTINGS_KEY = 'chronexTimelineSettings';
    private selectedForCompare: {
        trackId: string,
        relativePath: string,
        timestamp: number
    } | null = null;

    constructor(
        context: vscode.ExtensionContext,
        historyService: HistoryService,
        trackService: TrackService,
        fileHistoryManager: FileHistoryManager
    ) {
        this.context = context;
        this.historyService = historyService;
        this.trackService = trackService;
        this.fileHistoryManager = fileHistoryManager;
    }

    private _filterNavigationTreeForTrack(rootTrack: ITrack, activeTrackId: string): ITrack | null {
        const allowedIds = new Set<string>();

        const activeTrack = this.trackService.findTrackById(rootTrack, activeTrackId);
        if (!activeTrack) {
            return rootTrack;
        }

        const collectDescendantIds = (track: ITrack) => {
            allowedIds.add(track.id);
            if (track.tracks) {
                for (const child of track.tracks) {
                    collectDescendantIds(child);
                }
            }
        };

        collectDescendantIds(activeTrack);
        let current: ITrack | undefined = activeTrack;
        while (current && current.parentId) {
            const parent = this.trackService.findTrackById(rootTrack, current.parentId);
            if (parent) {
                allowedIds.add(parent.id);
                current = parent;
            } else {
                break;
            }
        }

        const buildFilteredTree = (originalNode: ITrack): ITrack | null => {
            if (!allowedIds.has(originalNode.id)) {
                return null;
            }
            const newNode: ITrack = { ...originalNode, tracks: [] };

            if (originalNode.tracks) {
                for (const child of originalNode.tracks) {
                    const filteredChild = buildFilteredTree(child);
                    if (filteredChild) {
                        newNode.tracks.push(filteredChild);
                    }
                }
            }
            return newNode;
        };

        return buildFilteredTree(rootTrack);
    }


    public async show(trackId: string): Promise<void> {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const rootTrack = this.trackService.getRootTrack();

        if (!rootTrack) {
            vscode.window.showErrorMessage(isRu ? 'Хроника проекта не найдена или не инициализирована.' : 'Project chronicle not found or not initialized.');
            return;
        }

        const track = this.trackService.findTrackById(rootTrack, trackId);
        if (!track) {
            vscode.window.showErrorMessage(isRu ? `Трек с ID "${trackId}" не найден.` : `Track with ID "${trackId}" not found.`);
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            `chronexTrackTimeline::${trackId}`,
            isRu ? `Хронология: ${track.name}` : `Timeline: ${track.name}`,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this.context.extensionUri, 'media')
                ],
            }
        );

        panel.webview.onDidReceiveMessage(
            async (message) => {
                switch (message.command) {
                    case 'requestCommitDataForPeriod': {
                        const { trackId, startTime, endTime } = message.payload;
                        const commits = this.historyService.getCommitsForTrackInTimeRange(trackId, startTime, endTime);
                        panel.webview.postMessage({
                            command: 'receiveCommitData',
                            payload: {
                                startTime,
                                endTime,
                                commits
                            }
                        });
                        break;
                    }
                    case 'saveSetting':
                        if (message.payload && typeof message.payload.key === 'string') {
                            const currentSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {});
                            const newSettings = { ...currentSettings, [message.payload.key]: message.payload.value };
                            this.context.workspaceState.update(this.SETTINGS_KEY, newSettings);
                        }
                        break;
                    case 'openFileAtTime': {
                        const { trackId, relativePath, timestamp } = message.payload;

                        try {
                            const normalizedPath = relativePath.replace(/\\/g, '/');
                            const query = new URLSearchParams({
                                trackId: trackId,
                                relativePath: relativePath,
                                timestamp: timestamp.toString()
                            }).toString();
                            const readonlyUri = vscode.Uri.from({
                                scheme: 'chronex',
                                path: normalizedPath,
                                query: query,
                            });

                            await vscode.commands.executeCommand('vscode.open', readonlyUri);

                        } catch (error: any) {
                            console.error('[WebViewManager] Failed to open read-only editor from timeline:', error);
                            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                            vscode.window.showErrorMessage(isRu ? 'Не удалось открыть редактор только для чтения.' : 'Could not open read-only editor. See dev console for details.');
                        }
                        break;
                    }
                    case 'selectForCompare': {
                        this.selectedForCompare = message.payload;
                        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                        vscode.window.showInformationMessage(isRu ? `Файл "${path.basename(message.payload.relativePath)}" выбран для сравнения.` : `File "${path.basename(message.payload.relativePath)}" selected for comparison.`);
                        break;
                    }
                    case 'compareWithSelected': {
                        if (!this.selectedForCompare) {
                            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                            vscode.window.showErrorMessage(isRu ? 'Файл для сравнения не выбран. Нажмите правой кнопкой мыши на версию файла и выберите "Выбрать для сравнения".' : "No file selected for comparison. Right-click on a file version and select 'Select for Compare'.");
                            return;
                        }
                        const { trackId: currentTrackId, relativePath: currentPath, timestamp: currentTimestamp } = message.payload;
                        const leftDate = new Date(this.selectedForCompare.timestamp);
                        const rightDate = new Date(currentTimestamp);
                        const leftTitle = `${path.basename(this.selectedForCompare.relativePath)} @ ${leftDate.toTimeString().split(' ')[0]}`;
                        const rightTitle = `${path.basename(currentPath)} @ ${rightDate.toTimeString().split(' ')[0]}`;
                        const leftQuery = new URLSearchParams({
                            trackId: this.selectedForCompare.trackId,
                            relativePath: this.selectedForCompare.relativePath,
                            timestamp: this.selectedForCompare.timestamp.toString()
                        }).toString();
                        const rightQuery = new URLSearchParams({
                            trackId: currentTrackId,
                            relativePath: currentPath,
                            timestamp: currentTimestamp.toString()
                        }).toString();
                        const leftUri = vscode.Uri.parse(`chronex:${leftTitle}?${leftQuery}`);
                        const rightUri = vscode.Uri.parse(`chronex:${rightTitle}?${rightQuery}`);
                        await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${leftTitle} ↔ ${rightTitle}`);
                        this.selectedForCompare = null;
                        break;
                    }
                    case 'navigateToTrack': {
                        const { trackId } = message.payload;
                        panel.dispose();
                        this.show(trackId);
                        break;
                    }
                    case 'showFileHistory': {
                        if (message.payload && message.payload.entityId && message.payload.relativePath) {
                            this.fileHistoryManager.show(message.payload.entityId, message.payload.relativePath);
                        }
                        break;
                    }
                    case 'openAttachmentFolder': {
                        if (message.payload && message.payload.checkpointId) {
                            vscode.commands.executeCommand(message.command, message.payload.checkpointId);
                        }
                        break;
                    }
                    case 'getCheckpointDetails': {
                        const checkpoint = await this.historyService.getCheckpointDetails(message.checkpointId);
                        panel.webview.postMessage({ command: 'receiveCheckpointDetails', checkpoint: checkpoint });
                        // console.log('[WebViewManager] Sent checkpoint details to webview:', checkpoint);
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
                    case 'createTrackFromTimestamp': {
                        const { timestamp } = message.payload;
                        if (track && timestamp) {
                            await this.trackService.createTrackFromTimestamp(track.id, timestamp);
                        } else {
                            console.warn('[WebViewManager] createTrackFromTimestamp command received without required payload.');
                        }
                        break;
                    }
                    case 'compareCurrentVersionWithTrackFile': {
                        if (message.payload && message.payload.entityId && message.payload.relativePath) {
                            vscode.commands.executeCommand('chronex.trackfile.compare', {
                                entityId: message.payload.entityId,
                                relativePath: message.payload.relativePath
                            });
                        }
                        break;
                    }
                    case 'compareActivity': {
                        const { trackId, relativePath, startTime, endTime } = message.payload;
                        try {
                            const leftDate = new Date(startTime);
                            const rightDate = new Date(endTime);
                            const filename = path.basename(relativePath);
                            const ext = path.extname(filename);
                            const nameNoExt = path.basename(filename, ext);                            
                            const formatTimeForPath = (d: Date) => d.toTimeString().split(' ')[0].replace(/:/g, '-');
                            const leftFakeName = `${nameNoExt}_at_${formatTimeForPath(leftDate)}${ext}`;
                            const rightFakeName = `${nameNoExt}_at_${formatTimeForPath(rightDate)}${ext}`;                            
                            const title = `${filename}: ${leftDate.toLocaleTimeString()} ↔ ${rightDate.toLocaleTimeString()}`;
                            const leftUri = vscode.Uri.from({
                                scheme: 'chronex',
                                path: path.join(path.dirname(relativePath), leftFakeName),
                                query: new URLSearchParams({
                                    trackId: trackId,
                                    relativePath: relativePath,
                                    timestamp: startTime.toString()
                                }).toString()
                            });

                            const rightUri = vscode.Uri.from({
                                scheme: 'chronex',
                                path: path.join(path.dirname(relativePath), rightFakeName),
                                query: new URLSearchParams({
                                    trackId: trackId,
                                    relativePath: relativePath,
                                    timestamp: endTime.toString()
                                }).toString()
                            });

                            await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
                            
                        } catch (error) {
                            console.error('[Webview] Failed to open activity diff:', error);
                            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                            vscode.window.showErrorMessage(isRu ? 'Не удалось открыть сравнение активности.' : 'Failed to open activity comparison.');
                        }
                        break;
                    }
                }
            },
            undefined,
            this.context.subscriptions
        );

        const trackFiles = track.files.map(f => f.path);
        const projectFilesAtStart: string[] = [];
        if (track.parentId) {
            const parentLineage = this.trackService.getTrackLineage(track.parentId);
            const parentLineageIds = new Set(parentLineage.map(t => t.id));
            const relevantCommits = this.historyService.getAllCommits().filter(commit =>
                parentLineageIds.has(commit[1]) && commit[0] < track.createdAt
            );
            relevantCommits.sort((a, b) => a[0] - b[0]);

            const fileStates = new Map<string, string>();
            for (const commit of relevantCommits) {
                for (const change of commit[2]) {
                    const eventType = change[0];
                    if (eventType === 'RENAME') {
                        const oldPath = change[1];
                        const newPath = change[2];
                        if (fileStates.get(oldPath) === 'present') {
                            fileStates.delete(oldPath);
                            fileStates.set(newPath, 'present');
                        }
                    } else {
                        const path = change[1];
                        const status = (eventType === 'CREATE' || eventType === 'MODIFY' || eventType === 'RESTORE') ? 'present' : 'deleted';
                        fileStates.set(path, status);
                    }
                }
            }

            for (const [path, status] of fileStates.entries()) {
                if (status === 'present') {
                    projectFilesAtStart.push(path);
                }
            }
        }
        const filteredTree = this._filterNavigationTreeForTrack(rootTrack, trackId);
        if (!filteredTree) {
            vscode.window.showErrorMessage('Failed to build the filtered navigation tree.');
            return;
        }
        const navigationTree = convertTrackTreeColors(filteredTree);

        const garlandData = this.trackService.getTrackGarlandData(track);

        // // console.log("Final navigationTree for webview:", JSON.stringify(navigationTree, null, 2));

        panel.webview.html = this.getTrackTimelineWebviewContent(
            panel,
            track,
            navigationTree,
            projectFilesAtStart,
            trackFiles,
            garlandData
        );
    }


    private getTrackTimelineWebviewContent(
        panel: vscode.WebviewPanel,
        track: ITrack,
        navigationTree: ITrack,
        projectFiles: string[],
        trackFiles: string[],
        garlandData: IGarlandEvent[]
    ): string {
        const visNetworkUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vis-network.min.js'));
        const nonce = getNonce();

        const initialData = JSON.stringify({
            track,
            navigationTree,
            projectFiles,
            trackFiles,
            garlandData
        }).replace(/</g, '\\u003c');

        const savedSettings = this.context.workspaceState.get(this.SETTINGS_KEY, {});
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const i18n = {
            trackTimeline: isRu ? 'Хронология трека' : 'Track Timeline',
            trackStart: isRu ? 'Начало трека' : 'Track Start',
            trackEnd: isRu ? 'Конец трека' : 'Track End',
            currentTime: isRu ? 'Текущее время' : 'Current Time',
            trackNavigation: isRu ? 'Навигация по трекам' : 'Track Navigation',
            projectFiles: isRu ? 'Файлы проекта' : 'Project Files',
            trackFiles: isRu ? 'Файлы трека' : 'Track Files',
            deletedTag: isRu ? '(Удален)' : '(Deleted)',
            showFileHistory: isRu ? 'История файла' : 'Show File History',
            compareWithCurrent: isRu ? 'Сравнить с текущей версией' : 'Compare with Current Version',
            lmbDrag: isRu ? 'ЛКМ перетаскивание' : 'LMB Drag',
            moveView: isRu ? 'Перемещение вида' : 'Move View',
            scroll: isRu ? 'Колёсико' : 'Scroll',
            verticalMove: isRu ? 'По вертикали' : 'Vertical Move',
            shiftScroll: isRu ? 'Shift+Колёсико' : 'Shift+Scroll',
            horizontalMove: isRu ? 'По горизонтали' : 'Horizontal Move',
            ctrlScroll: isRu ? 'Ctrl+Колёсико' : 'Ctrl+Scroll',
            timeZoom: isRu ? 'Масштаб времени' : 'Time Zoom',
            altScroll: isRu ? 'Alt+Колёсико' : 'Alt+Scroll',
            canvasZoom: isRu ? 'Масштаб холста' : 'Canvas Zoom',
            doubleClick: isRu ? 'Двойной клик' : 'Double click',
            openFileAtTime: isRu ? 'Открыть файл в этой точке' : 'Open file at this time',
            viewSettings: isRu ? 'Настройки вида' : 'View Settings',
            pastel: isRu ? 'Пастель' : 'Pastel',
            transparency: isRu ? 'Прозрачность' : 'Transparency',
            mixingColor: isRu ? 'Цвет смешивания' : 'Mixing color',
            grey: isRu ? 'Серый' : 'Grey',
            compressGaps: isRu ? 'Сжимать промежутки' : 'Compress Gaps',
            compressHours: isRu ? 'Сжимать > (часов)' : 'Compress > (hours)',
            resetLayout: isRu ? 'Сбросить макет' : 'Reset Layout',
            resetCustomLayout: isRu ? 'Сбросить пользовательский макет' : 'Reset custom layout',
            createTrackFromTimestamp: isRu ? 'Создать трек из этой временной точки' : 'Create Track from this timestamp',
            compareChanges: isRu ? 'Сравнить изменения (Начало ↔ Конец)' : 'Compare Changes (Start ↔ End)',
            openAtStart: isRu ? 'Открыть в начале' : 'Open at Start',
            openAtEnd: isRu ? 'Открыть в конце' : 'Open at End',
            close: isRu ? 'Закрыть' : 'Close',
            edit: isRu ? 'Редактировать' : 'Edit',
            delete: isRu ? 'Удалить' : 'Delete',
            save: isRu ? 'Сохранить' : 'Save',
            cancel: isRu ? 'Отмена' : 'Cancel',
            noComment: isRu ? 'Нет комментария.' : 'No comment.',
            attachments: isRu ? 'Вложения' : 'Attachments',
            none: isRu ? 'Нет' : 'None',
            fileAdded: isRu ? 'Файл добавлен' : 'File Added',
            fileRenamed: isRu ? 'Файл переименован' : 'File Renamed',
            fileDeleted: isRu ? 'Файл удален' : 'File Deleted',
            fileRestored: isRu ? 'Файл восстановлен' : 'File Restored',
            trackArchived: isRu ? 'Трек архивирован' : 'Track Archived',
            mergedFrom: isRu ? 'Слияние из' : 'Merged from',
            trackRestored: isRu ? 'Трек восстановлен' : 'Track Restored',
            trackRenamedTo: isRu ? 'Трек переименован в' : 'Track Renamed to',
            clonedFrom: isRu ? 'Клонирован из' : 'Cloned from',
            checkpoint: isRu ? 'Контрольная точка' : 'Checkpoint',
            trackCreated: isRu ? 'Создан трек' : 'Track Created',
            activityLabel: isRu ? 'Активность' : 'Activity',
            fileNotExist: isRu ? 'Файл не существовал в хронике в этот момент времени.' : '\${i18n.fileNotExist}',
            fileDeletedHistory: isRu ? 'Файл был удален. История недоступна.' : '\${i18n.fileDeletedHistory}'
        };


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
                ">
                <title>${i18n.trackTimeline}: ${track.name}</title>
                <script nonce="${nonce}" src="${visNetworkUri}"></script>
                <style>
                    body, html { margin: 0; padding: 0; height: 100vh; width: 100vw; overflow: hidden; font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background-color: var(--vscode-editor-background); display: flex; }
                    #sidebar { 
                        width: 250px; 
                        min-width: 200px; 
                        height: 100%; 
                        border-right: 1px solid var(--vscode-panel-border); 
                        display: flex; 
                        flex-direction: column; 
                        overflow-y: auto; 
                        user-select: none; 
                        flex-shrink: 0; 
                    }
                    #resizer {
                        width: 5px;
                        cursor: col-resize;
                        height: 100%;
                        background-color: transparent;
                        border-right: 1px solid var(--vscode-panel-border);
                        flex-shrink: 0;
                        z-index: 90;
                        transition: background-color 0.2s;
                    }
                    #resizer:hover, #resizer.active {
                        background-color: var(--vscode-scrollbarSlider-hoverBackground);
                        border-right-color: var(--vscode-focusBorder);
                    }
                    #main-content { flex-grow: 1; height: 100%; position: relative; }
                    #timeline-network { width: 100%; height: 100%; }
                    .sidebar-section details { border-bottom: 1px solid var(--vscode-panel-border); }
                    .sidebar-section summary { padding: 8px; cursor: pointer; background-color: var(--vscode-sideBar-sectionHeaderBackground); border-bottom: 1px solid var(--vscode-sideBar-sectionHeaderBorder); }
                    .sidebar-section ul { list-style: none; padding: 0 0 0px 0; margin: 0; }
                    .sidebar-section li { padding: 4px 4px 4px 15px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                    .sidebar-section li:hover { background-color: var(--vscode-list-hoverBackground); }
                    .sidebar-section li.current-track { color: var(--vscode-list-activeSelectionForeground); background-color: var(--vscode-list-activeSelectionBackground); }                    
                    #settings-panel { position: absolute; top: 5px; right: 5px; z-index: 10; background: var(--vscode-editorWidget-background, #252526); border: 1px solid var(--vscode-editorWidget-border, #454545); padding: 8px; border-radius: 3px; font-size: 13px; color: var(--vscode-editor-foreground); width: 180px; }
                    #settings-header { 
                        cursor: move; 
                        display: flex; 
                        justify-content: space-between; 
                        align-items: center;
                        user-select: none; 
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
                    
                    #cursor-tooltip { display: none; position: absolute; background-color: #2a2d2e; color: #cccccc; border: 1px solid #444; padding: 5px 10px; border-radius: 3px; font-size: 12px; z-index: 100; pointer-events: none; white-space: nowrap; }
                    #event-tooltip { display: none; position: absolute; background-color: var(--vscode-menu-background, #252526); color: var(--vscode-menu-foreground, #cccccc); border: 1px solid var(--vscode-menu-border, #454545); padding: 5px 10px; border-radius: 4px; font-size: 13px; z-index: 101; pointer-events: none; white-space: pre-wrap; max-width: 300px; box-shadow: 0 4px 8px var(--vscode-widget-shadow); }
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
                    #sidebar-context-menu {
                        display: none;
                        position: absolute;
                        z-index: 1000;
                        background-color: var(--vscode-menu-background);
                        border: 1px solid var(--vscode-menu-border);
                        border-radius: 4px;
                        padding: 4px 0;
                        box-shadow: 0 4px 8px var(--vscode-widget-shadow);
                        font-size: 13px;
                    }
                    .sidebar-menu-item {
                        padding: 6px 12px;
                        cursor: pointer;
                        color: var(--vscode-menu-foreground);
                        user-select: none;
                    }
                    .sidebar-menu-item:hover {
                        background-color: var(--vscode-menu-selectionBackground);
                        color: var(--vscode-menu-selectionForeground);
                    }
                    #activity-tooltip {
                        display: none;
                        position: absolute;
                        background-color: var(--vscode-editor-background);
                        color: var(--vscode-editor-foreground);
                        border: 1px solid var(--vscode-panel-border);
                        padding: 5px 10px;
                        border-radius: 4px;
                        font-size: 12px;
                        z-index: 102;
                        pointer-events: none;
                        white-space: pre-wrap;
                        box-shadow: 0 4px 8px var(--vscode-widget-shadow);
                    }
                    #activity-context-menu {
                        display: none;
                        position: absolute;
                        z-index: 1000;
                        background-color: var(--vscode-menu-background);
                        border: 1px solid var(--vscode-menu-border);
                        border-radius: 4px;
                        padding: 4px 0;
                        box-shadow: 0 4px 8px var(--vscode-widget-shadow);
                        font-size: 13px;
                        min-width: 180px;
                    }
                    .menu-separator {
                        height: 1px;
                        background-color: var(--vscode-menu-separatorBackground);
                        margin: 4px 10px;
                    }
                    .ruler-menu-item {
                        padding: 6px 12px;
                        cursor: pointer;
                        color: var(--vscode-menu-foreground);
                        user-select: none;
                    }
                    .ruler-menu-item:hover {
                        background-color: var(--vscode-menu-selectionBackground);
                        color: var(--vscode-menu-selectionForeground);
                    }
                    .file-item {
                        padding: 4px 4px 4px 15px; 
                        cursor: pointer; 
                        white-space: nowrap; 
                        overflow: hidden; 
                        text-overflow: ellipsis;
                        transition: background-color 0.15s ease;
                    }

                    .file-item:hover {
                        background-color: var(--vscode-list-hoverBackground);
                    }

                    .file-item:active {
                        background-color: var(--vscode-list-activeSelectionBackground);
                        color: var(--vscode-list-activeSelectionForeground);
                    }
                    .deleted-file {
                        color: var(--vscode-list-errorForeground, #f85850);
                        opacity: 0.7;
                    }

                    .deleted-file:hover {
                        background-color: var(--vscode-list-errorHoverBackground, var(--vscode-list-hoverBackground));
                    }
                    .sidebar-section li:not(.file-item) { 
                        padding: 4px 4px 4px 15px; 
                        cursor: pointer; 
                        white-space: nowrap; 
                        overflow: hidden; 
                        text-overflow: ellipsis; 
                    }

                    .sidebar-section li:not(.file-item):hover { 
                        background-color: var(--vscode-list-hoverBackground); 
                    }
                    #checkpoint-details {
                        display: none;
                        position: fixed;
                        z-index: 1000;
                        bottom: 5px;
                        flex-shrink: 0;
                        padding: 10px;
                        border: 1px solid #555;
                        background-color: var(--vscode-editorWidget-background, #252526);
                        color: #fff;
                        margin: 10px;
                        width: calc(100% - 292px);
                        max-height: 300px;
                        overflow-y: auto;
                    }
                    .checkpoint-content { display: flex; flex-direction: row; font-size: 14px; }
                    .checkpoint-info { flex: 70%; padding-right: 10px; }
                    .checkpoint-attachments { flex: 30%; border-left: 1px solid #555; padding-left: 10px; }
                    #checkpoint-details h3, #checkpoint-details h4 { margin-top: 0; }
                    #checkpoint-details ul { padding-left: 20px; margin: 0; }
                    #checkpoint-details li { margin-bottom: 5px; }
                    ul.track-tree {
                        list-style: none;
                        margin: 0;
                        position: relative;
                    }
                    
                    ul.track-tree li {
                        position: relative;
                        padding-left: 10px !important;
                        margin: 0;
                    }

                    ul.track-tree::before {
                        content: '';
                        position: absolute;
                        top: 0;
                        bottom: 12px; 
                        left: 0px;  
                        width: 1px;
                        background-color: var(--tree-line-color, #555);
                        opacity: 0.5;
                    }

                    ul.track-tree li::before {
                        content: '';
                        position: absolute;
                        top: 0.8em;  
                        left: -20px; 
                        width: 18px; 
                        height: 1px;
                        background-color: var(--tree-line-color, #555);
                        opacity: 0.5;
                    }
                    
                    ul.track-tree > li:last-child {
                       /* Здесь сложно обрезать css-ом при такой вложенности, 
                          но bottom: 12px у ul::before обычно хватает */
                    }

                    #nav-tree {
                        padding-left: 5px;
                        margin: 0;
                        list-style: none;
                    }
                    #nav-tree > li {
                        padding-left: 5px !important;
                    }
                    #nav-tree > li::before {
                        display: none;
                    }
    
                </style>
            </head>
            <body>
                <div id="sidebar"></div>
                <div id="resizer"></div>
                <div id="sidebar-context-menu"></div>
                <div id="main-content">                
                    <div id="timeline-network"></div>
                    <div id="info-panel">
                        <div class="info-row"><span class="info-key">${i18n.lmbDrag}</span><span class="info-desc">${i18n.moveView}</span></div>
                        <div class="info-row"><span class="info-key">${i18n.scroll}</span><span class="info-desc">${i18n.verticalMove}</span></div>
                        <div class="info-row"><span class="info-key">${i18n.shiftScroll}</span><span class="info-desc">${i18n.horizontalMove}</span></div>
                        <div class="info-row"><span class="info-key">${i18n.ctrlScroll}</span><span class="info-desc">${i18n.timeZoom}</span></div>
                        <div class="info-row"><span class="info-key">${i18n.altScroll}</span><span class="info-desc">${i18n.canvasZoom}</span></div>
                        <div class="info-row"><span class="info-key">${i18n.doubleClick}</span><span class="info-desc">${i18n.openFileAtTime}</span></div>
                    </div>
                    <div id="checkpoint-details"></div>                
                    <div id="settings-panel">
                        <div id="settings-header"><strong>${i18n.viewSettings}</strong><span id="settings-toggle" style="font-family: monospace; font-weight: bold;">[-]</span></div>
                        <div id="settings-body">
                            <hr style="border-color: var(--vscode-editorWidget-border, #454545); margin: 10px 0;">
                            <div style="margin-bottom: 10px;">
                                <label>${i18n.pastel} <span id="blend-value" style="float: right;">30%</span></label>
                                <input type="range" id="blend-slider" min="0" max="100" value="30" style="width: 100%;">
                            </div>
                            <div style="margin-bottom: 10px;">
                                <label>${i18n.transparency} <span id="opacity-value" style="float: right;">75%</span></label>
                                <input type="range" id="opacity-slider" min="0" max="100" value="75" style="width: 100%;">
                            </div>
                            <div style="margin-bottom: 15px;">
                                <label>${i18n.mixingColor} <span id="gray-value" style="float: right;">${i18n.grey}</span></label>
                                <input type="range" id="gray-slider" min="0" max="255" value="130" style="width: 100%;">
                            </div>
                            <hr style="border-color: var(--vscode-editorWidget-border, #454545); margin: 10px 0;">
                            <div style="margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center;"><label for="compress-toggle" style="cursor: pointer;">${i18n.compressGaps}</label><input type="checkbox" id="compress-toggle" checked></div>
                            <div id="gap-threshold-container" style="margin-bottom: 15px;"><label for="gap-threshold-input" style="display: block; margin-bottom: 5px;">${i18n.compressHours}</label><input type="number" id="gap-threshold-input" value="8" min="1" style="width: 100%; box-sizing: border-box; background-color: var(--vscode-input-background); border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); border-radius: 2px; padding: 4px;"></div>
                            <hr style="border-color: var(--vscode-editorWidget-border, #454545); border-style: solid; border-width: 1px 0 0 0; margin: 10px 0;">
                            <div class="button-group">
                                <button id="reset-button" title="${i18n.resetCustomLayout}">${i18n.resetLayout}</button>
                            </div>
                        </div>
                    </div>
                    <div id="cursor-tooltip"></div>
                    <div id="event-tooltip"></div>
                    <div id="activity-tooltip"></div>
                    <div id="ruler-context-menu" style="display: none; position: absolute; z-index: 1000; background-color: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border); border-radius: 4px; padding: 4px 0; box-shadow: 0 4px 8px var(--vscode-widget-shadow); font-size: 12px !important; min-width: 200px;">
                        <div class="ruler-menu-item" data-action="createTrack">${i18n.createTrackFromTimestamp}</div>
                    </div>
                    <div id="activity-context-menu">
                        <div class="sidebar-menu-item" data-action="compare">${i18n.compareChanges}</div>
                        <div class="menu-separator"></div>
                        <div class="sidebar-menu-item" data-action="openStart">${i18n.openAtStart}</div>
                        <div class="sidebar-menu-item" data-action="openEnd">${i18n.openAtEnd}</div>
                    </div>
                </div>
                
                <script nonce="${nonce}">
                    const vscode = acquireVsCodeApi();
                    const i18n = ${JSON.stringify(i18n)};
                    const initialData = ${initialData};
                    const savedSettings = ${JSON.stringify(savedSettings)};
                    const track = initialData.track;
                    const fileLifecycle = new Map();
                    const garlandData = initialData.garlandData;
                    const navigationTree = initialData.navigationTree; 
                    const checkpointDetailsView = document.getElementById('checkpoint-details');
                    const resetButton = document.getElementById('reset-button');
                    const settingsPanel = document.getElementById('settings-panel');
                    const settingsHeader = document.getElementById('settings-header');
                    let isDraggingSettings = false;
                    let wasDragged = false;
                    let settingsDragOffset = { x: 0, y: 0 };
                    const activityContextMenu = document.getElementById('activity-context-menu');
                    let currentActivityContext = null;         
                    const resizer = document.getElementById('resizer');
                    let isResizingSidebar = false;

                    let rulerState = { timestamp: null, isDragging: false };
                    const rulerHitRadius = 10;

                    const eventVisuals = {
                        'file_add': { icon: '▲', color: '#61d87d', tooltip: d => \`\${i18n.fileAdded}: \${d.path}\` },
                        'file_rename': { icon: 'R', color: '#007bff', tooltip: d => \`\${i18n.fileRenamed}: \${d.path} -> \${d.newPath}\` },
                        'file_delete': { icon: '▼', color: '#f85850', tooltip: d => \`\${i18n.fileDeleted}: \${d.path}\` },
                        'file_restore': { icon: '⟳', color: '#fbea2e', tooltip: d => \`\${i18n.fileRestored}: \${d.path}\` },
                        'track_archive': { icon: '■', color: '#eb3333', tooltip: d => i18n.trackArchived },
                        'track_merge': { icon: 'M', color: '#6f42c1', tooltip: d => \`\${i18n.mergedFrom}: \${d.sourceTrackName}\` },
                        'track_restore': { icon: '□', color: '#fced4b', tooltip: d => i18n.trackRestored },
                        'track_rename': { icon: 'R', color: '#007bff', tooltip: d => \`\${i18n.trackRenamedTo}: \${d.newName}\` },
                        'track_clone': { icon: 'C', color: '#20c997', tooltip: d => \`\${i18n.clonedFrom}: \${d.sourceTrackName}\` }
                    };

                    let commitsByFile = new Map();
                    let activityRectsByFile = new Map();

                    const themeColorToHexMap = new Map([
                        ['charts.blue', '#3FB8EF'],
                        ['charts.green', '#A6E22E'],
                        ['charts.yellow', '#f1c40f'],
                        ['charts.purple', '#A176F1'],
                        ['charts.orange', '#FC9621'],
                        ['charts.red', '#F8265B'], 
                        ['charts.gray', '#7f8c8d']
                    ]);

                    function getTrackColorHex(trackColor) {
                        if (!trackColor) {return '#4A90E2';}
                        return themeColorToHexMap.get(trackColor) || trackColor;
                    }
                    
                    function findTrackInTree(node, trackId) {
                        if (node.id === trackId) {
                            return node;
                        }
                        if (node.tracks) {
                            for (const child of node.tracks) {
                                const found = findTrackInTree(child, trackId);
                                if (found) {
                                    return found;
                                }
                            }
                        }
                        return null;
                    }

                    function calculateActivityRects(commits) {
                        if (!commits || commits.length === 0) return [];
                        
                        const sortedCommits = [...commits].sort((a, b) => a.timestamp - b.timestamp);
                        const tenMinutes = 10 * 60 * 1000;
                        const rects = [];
                        
                        if (sortedCommits.length === 0) return [];

                        let currentRect = {
                            startTime: sortedCommits[0].timestamp,
                            endTime: sortedCommits[0].timestamp
                        };

                        for (let i = 1; i < sortedCommits.length; i++) {
                            const prevCommitTime = sortedCommits[i-1].timestamp;
                            const currentCommitTime = sortedCommits[i].timestamp;

                            if ((currentCommitTime - prevCommitTime) < tenMinutes) {
                                currentRect.endTime = currentCommitTime;
                            } else {
                                rects.push(currentRect);
                                currentRect = { startTime: currentCommitTime, endTime: currentCommitTime };
                            }
                        }
                        rects.push(currentRect);
                        return rects;
                    }

                    function initializeTimeline() {
                        const container = document.getElementById('timeline-network');
                        const sidebar = document.getElementById('sidebar');
                        const cursorTooltip = document.getElementById('cursor-tooltip');
                        const eventTooltip = document.getElementById('event-tooltip');
                        const activityTooltip = document.getElementById('activity-tooltip'); 

                        const computedStyles = getComputedStyle(document.documentElement);
                        const rulerColor = computedStyles.getPropertyValue('--vscode-charts-yellow').trim() || '#f1c40f';
                        const rulerLabelBackgroundColor = computedStyles.getPropertyValue('--vscode-editor-background').trim() || '#252526';
                        const rulerLabelTextColor = rulerColor;
                        let isInitialFitPerformed = false;
                        const sidebarContextMenu = document.getElementById('sidebar-context-menu');

                        
                        const nodes = new vis.DataSet();
                        const edges = new vis.DataSet();

                        const options = {
                            physics: false,
                            interaction: { 
                                dragNodes: false, 
                                dragView: true, 
                                zoomView: false,
                                navigationButtons: true
                            },
                            edges: { smooth: false }
                        };
                        const network = new vis.Network(container, { nodes, edges }, options);
                        
                        let PIXELS_PER_HOUR = 120;
                        const MIN_PIXELS = 20;
                        const MAX_PIXELS = 3000;
                        const COMPRESSED_GAP_HEIGHT = 30;
                        const COLUMN_WIDTH = 100;
                        const ICON_HIT_RADIUS = 10;

                        let getYForTimestamp, getTimestampForY;
                        let timeGaps = [];
                        let minTimestamp = 0, maxTimestamp = 0;
                        const fileColumns = new Map();
                        
                        let activityDisplaySettings = { blendFactor: 0.3, opacity: 0.75, grayLevel: 130 };

                        function formatTimestamp(ms, formatType = 'full') {
                            const date = new Date(ms);
                            const pad = (n) => n.toString().padStart(2, '0');
                            const h = pad(date.getHours());
                            const min = pad(date.getMinutes());
                            const d = pad(date.getDate());
                            const m = pad(date.getMonth() + 1);
                            const y = date.getFullYear();

                            switch (formatType) {
                                case 'full':
                                    const s = pad(date.getSeconds());
                                    return \`\${d}.\${m}.\${y} \${h}:\${min}:\${s}\`;
                                case 'gapLabel':
                                    return \`\${d}.\${m} \${h}:\${min}\`;
                                case 'gridLabel':
                                    return \`\${d}.\${m}.\${y} \${h}:\${min}\`;
                                default:
                                    return \`\${h}:\${min}\`;
                            }
                        }
                        
                        function transformActivityColor(hex, settings) {
                            const { blendFactor = 0.8, opacity = 1.0, grayLevel = 255 } = settings;
                            if (!hex || !/^#([A-Fa-f0-9]{3}){1,2}$/.test(hex)) {
                                return \`rgba(\${grayLevel}, \${grayLevel}, \${grayLevel}, \${opacity})\`;
                            }
                            let c = hex.substring(1).split('');
                            if (c.length === 3) { c = [c[0], c[0], c[1], c[1], c[2], c[2]]; }
                            c = '0x' + c.join('');
                            let r = Math.round(((c >> 16) & 255) * (1 - blendFactor) + grayLevel * blendFactor);
                            let g = Math.round(((c >> 8) & 255) * (1 - blendFactor) + grayLevel * blendFactor);
                            let b = Math.round((c & 255) * (1 - blendFactor) + grayLevel * blendFactor);
                            return \`rgba(\${r}, \${g}, \${b}, \${opacity})\`;
                        }

                        const settingsHeader = document.getElementById('settings-header');
                        const settingsBody = document.getElementById('settings-body');
                        const settingsToggle = document.getElementById('settings-toggle');
                        const compressToggle = document.getElementById('compress-toggle');
                        const gapThresholdContainer = document.getElementById('gap-threshold-container');
                        const gapThresholdInput = document.getElementById('gap-threshold-input');
                        const blendSlider = document.getElementById('blend-slider');
                        const blendValueSpan = document.getElementById('blend-value');
                        const opacitySlider = document.getElementById('opacity-slider');
                        const opacityValueSpan = document.getElementById('opacity-value');
                        const graySlider = document.getElementById('gray-slider');
                        const grayValueSpan = document.getElementById('gray-value');

                        let isCompressionEnabled = true;
                        let gapThresholdHours = 8;
                        
                        function saveSetting(key, value) { vscode.postMessage({ command: 'saveSetting', payload: { key, value } }); }

                        function applySavedControlState() {
                            if (typeof savedSettings.blendFactor === 'number') activityDisplaySettings.blendFactor = savedSettings.blendFactor;
                            if (typeof savedSettings.opacity === 'number') activityDisplaySettings.opacity = savedSettings.opacity;
                            if (typeof savedSettings.grayLevel === 'number') activityDisplaySettings.grayLevel = savedSettings.grayLevel;
                            if (typeof savedSettings.compressionEnabled === 'boolean') isCompressionEnabled = savedSettings.compressionEnabled;
                            if (typeof savedSettings.gapThreshold === 'number') gapThresholdHours = savedSettings.gapThreshold;
                            
                            blendSlider.value = activityDisplaySettings.blendFactor * 100;
                            blendValueSpan.textContent = \`\${Math.round(activityDisplaySettings.blendFactor * 100)}%\`;
                            opacitySlider.value = activityDisplaySettings.opacity * 100;
                            opacityValueSpan.textContent = \`\${Math.round(activityDisplaySettings.opacity * 100)}%\`;
                            graySlider.value = activityDisplaySettings.grayLevel;
                            grayValueSpan.textContent = activityDisplaySettings.grayLevel > 120 && activityDisplaySettings.grayLevel < 140 ? (i18n.grey || 'Grey') : \`\${activityDisplaySettings.grayLevel}\`;
                            compressToggle.checked = isCompressionEnabled;
                            gapThresholdInput.value = gapThresholdHours;
                            updateGapThresholdUI();
                        }

                        function updateGapThresholdUI() {
                            gapThresholdContainer.style.display = isCompressionEnabled ? 'block' : 'none';
                        }

                        document.addEventListener('mousemove', (e) => {
                            if (!isResizingSidebar) return;                            
                            const newWidth = e.clientX;
                            if (newWidth >= 150 && newWidth <= window.innerWidth * 0.5) {
                                sidebar.style.width = newWidth + 'px';
                            }
                        });

                        document.addEventListener('mouseup', () => {
                            if (isResizingSidebar) {
                                isResizingSidebar = false;
                                resizer.classList.remove('active');
                                document.body.style.cursor = '';                                
                                network.setSize('100%', '100%');
                                network.redraw();
                            }
                        });

                        resizer.addEventListener('mousedown', (e) => {
                            isResizingSidebar = true;
                            resizer.classList.add('active');
                            document.body.style.cursor = 'col-resize';
                            e.preventDefault();
                        });
                        
                        settingsHeader.addEventListener('click', () => {
                        if (wasDragged) return;
                            const isHidden = settingsBody.style.display === 'none';
                            settingsBody.style.display = isHidden ? 'block' : 'none';
                            settingsToggle.textContent = isHidden ? '[-]' : '[+]';
                        });
                        settingsHeader.addEventListener('mousedown', (e) => {
                            isDraggingSettings = true;
                            wasDragged = false;
                            settingsDragOffset.x = e.clientX - settingsPanel.offsetLeft;
                            settingsDragOffset.y = e.clientY - settingsPanel.offsetTop;
                        });

                        window.addEventListener('mousemove', (e) => {
                            if (isDraggingSettings) {
                                e.preventDefault();
                                wasDragged = true;
                                let newX = e.clientX - settingsDragOffset.x;
                                let newY = e.clientY - settingsDragOffset.y;
                                const maxX = window.innerWidth - settingsPanel.offsetWidth;
                                const maxY = window.innerHeight - settingsPanel.offsetHeight;
                                
                                newX = Math.max(0, Math.min(newX, maxX));
                                newY = Math.max(0, Math.min(newY, maxY));

                                settingsPanel.style.left = newX + 'px';
                                settingsPanel.style.top = newY + 'px';
                                settingsPanel.style.right = 'auto';
                                settingsPanel.style.bottom = 'auto';
                            }
                        });

                        window.addEventListener('mouseup', () => {
                            isDraggingSettings = false;
                        });

                        function hideAllMenus() {
                            hideRulerMenu();
                            if (activityContextMenu) activityContextMenu.style.display = 'none';
                            if (sidebarContextMenu) sidebarContextMenu.style.display = 'none';
                        }

                        activityContextMenu.addEventListener('click', (e) => {
                            const action = e.target.dataset.action;
                            if (action && currentActivityContext) {
                                if (action === 'compare') {
                                    vscode.postMessage({
                                        command: 'compareActivity',
                                        payload: currentActivityContext
                                    });
                                } else if (action === 'openStart') {
                                    vscode.postMessage({
                                        command: 'openFileAtTime',
                                        payload: {
                                            trackId: track.id,
                                            relativePath: currentActivityContext.relativePath,
                                            timestamp: currentActivityContext.startTime
                                        }
                                    });
                                } else if (action === 'openEnd') {
                                    vscode.postMessage({
                                        command: 'openFileAtTime',
                                        payload: {
                                            trackId: track.id,
                                            relativePath: currentActivityContext.relativePath,
                                            timestamp: currentActivityContext.endTime
                                        }
                                    });
                                }
                            }
                            hideAllMenus();
                        });

                        resetButton.addEventListener('click', () => {
                            if (!getYForTimestamp) return;
                            const yStart = getYForTimestamp(minTimestamp);
                            const headerHeight = 30;
                            const defaultY = yStart + headerHeight + (container.clientHeight * 0.3);
                            const defaultX = (container.clientWidth / 2) - 200;
                            const defaultState = {
                                scale: 1.0,
                                position: { x: defaultX, y: defaultY }
                            };                            

                            network.moveTo({
                                position: defaultState.position,
                                scale: defaultState.scale,
                                animation: false
                            });

                            lastViewportState = defaultState;
                            PIXELS_PER_HOUR = 120;
                            saveSetting(TIMELINE_SETTINGS_KEY, defaultState);
                        });

                        const rebuildAndRedraw = () => {
                            const currentPosition = network.getViewPosition();
                            const currentScale = network.getScale();
                            const timestampAtCenter = getTimestampForY ? getTimestampForY(currentPosition.y) : minTimestamp;
                            
                            setupCoordinateSystem();

                            const newY = getYForTimestamp(timestampAtCenter);
                            network.moveTo({
                                position: { x: currentPosition.x, y: newY },
                                scale: currentScale,
                                animation: false
                            });
                            network.redraw();
                        };
                        
                        const TIMELINE_SETTINGS_KEY = \`timelineViewport_\${track.id}\`;
                        let lastViewportState = savedSettings[TIMELINE_SETTINGS_KEY] || { scale: 1, position: { x: 0, y: 0 } };
                        function saveViewport() {
                            const currentScale = network.getScale();
                            const currentPosition = network.getViewPosition();
                            if (currentScale > 0 && currentScale < 100) { 
                                lastViewportState = {
                                    scale: currentScale,
                                    position: currentPosition
                                };
                                saveSetting(TIMELINE_SETTINGS_KEY, lastViewportState);
                            }
                        }

                        function applySavedViewport() {
                            if (lastViewportState && lastViewportState.position && lastViewportState.scale) {
                                network.moveTo({
                                    position: lastViewportState.position,
                                    scale: lastViewportState.scale,
                                    animation: false
                                });
                                return true;
                            }
                            return false;
                        }

                        network.on('resize', function(params) {
                            if (lastViewportState && lastViewportState.scale) {
                                const currentViewPos = network.getViewPosition();                                
                                network.moveTo({
                                    scale: lastViewportState.scale,
                                    position: currentViewPos,
                                    animation: false
                                });
                            }
                        });
                        
                        network.on('dragEnd', saveViewport);
                        network.on('zoom', saveViewport);

                        blendSlider.addEventListener('input', (e) => { 
                            activityDisplaySettings.blendFactor = parseInt(e.target.value, 10) / 100; 
                            blendValueSpan.textContent = \`\${e.target.value}%\`;
                            network.redraw(); 
                        });
                        blendSlider.addEventListener('change', (e) => saveSetting('blendFactor', parseInt(e.target.value, 10) / 100));
                        
                        opacitySlider.addEventListener('input', (e) => { 
                            activityDisplaySettings.opacity = parseInt(e.target.value, 10) / 100; 
                            opacityValueSpan.textContent = \`\${e.target.value}%\`;
                            network.redraw(); 
                        });
                        opacitySlider.addEventListener('change', (e) => saveSetting('opacity', parseInt(e.target.value, 10) / 100));

                        graySlider.addEventListener('input', (e) => { 
                            activityDisplaySettings.grayLevel = parseInt(e.target.value, 10);
                            const val = e.target.value;
                            grayValueSpan.textContent = val > 120 && val < 140 ? (i18n.grey || 'Grey') : val;
                            network.redraw(); 
                        });
                        graySlider.addEventListener('change', (e) => saveSetting('grayLevel', parseInt(e.target.value, 10)));

                        compressToggle.addEventListener('change', () => {
                            isCompressionEnabled = compressToggle.checked;
                            updateGapThresholdUI();
                            saveSetting('compressionEnabled', isCompressionEnabled);
                            rebuildAndRedraw();
                        });

                        gapThresholdInput.addEventListener('change', () => { 
                            const hours = parseInt(gapThresholdInput.value, 10);
                            if (!isNaN(hours) && hours > 0) {
                                gapThresholdHours = hours;
                                saveSetting('gapThreshold', gapThresholdHours);
                                rebuildAndRedraw();
                            }
                        });

                        container.addEventListener('wheel', (event) => {
                            event.preventDefault();
                            if (event.altKey) {
                                const scale = network.getScale();
                                const newScale = scale * (event.deltaY < 0 ? 1.1 : 0.9);
                                network.moveTo({ scale: newScale });
                            } else if (event.ctrlKey) {
                                event.preventDefault();                                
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

                                if (oldPixels !== PIXELS_PER_HOUR) {
                                    const centerPos = network.getViewPosition();
                                    const centerTimestamp = getTimestampForY(centerPos.y);

                                    rebuildAndRedraw();
                                    const newY = getYForTimestamp(centerTimestamp);
                                    network.moveTo({ position: { x: centerPos.x, y: newY }, animation: false });
                                }
                            } else {
                                const position = network.getViewPosition();
                                const newPos = {
                                    x: position.x - (event.shiftKey ? event.deltaY : 0),
                                    y: position.y - (event.shiftKey ? 0 : -event.deltaY)
                                };
                                network.moveTo({ position: newPos });
                            }
                        }, { passive: false });
                        
                        function buildTrackTree(parentElement, trackNode, currentTrackId) {
                            const li = document.createElement('li');                            
                            const contentSpan = document.createElement('span');
                            contentSpan.textContent = trackNode.name;
                            contentSpan.title = \`ID: \${trackNode.id}\`;
                            li.appendChild(contentSpan);
                            
                            if (trackNode.color) {
                                const hex = getTrackColorHex(trackNode.color);
                                li.style.color = hex;
                            }

                            if (trackNode.id === currentTrackId) {
                                li.className = 'current-track';
                            }

                            contentSpan.onclick = (e) => {
                                e.stopPropagation();
                                if(trackNode.id !== currentTrackId) {
                                    vscode.postMessage({ command: 'navigateToTrack', payload: { trackId: trackNode.id }});
                                }
                            };
                            contentSpan.style.cursor = 'pointer';

                            parentElement.appendChild(li);

                            if (trackNode.tracks && trackNode.tracks.length > 0) {
                                const ul = document.createElement('ul');
                                ul.className = 'track-tree';
                                
                                if (trackNode.color) {
                                    const parentColor = getTrackColorHex(trackNode.color);
                                    ul.style.setProperty('--tree-line-color', parentColor);
                                }

                                li.appendChild(ul);
                                
                                trackNode.tracks.forEach(childTrack => buildTrackTree(ul, childTrack, currentTrackId));
                            }
                        }

                        function buildSidebar() {
                            const sidebar = document.getElementById('sidebar');
                            sidebar.innerHTML = \`
                                <div class="sidebar-section">
                                    <details open><summary>${i18n.trackNavigation}</summary><ul id="nav-tree"></ul></details>
                                </div>
                                <div class="sidebar-section">
                                    <details open><summary>${i18n.projectFiles}</summary><ul id="project-files-list"></ul></details>
                                    <details open><summary>${i18n.trackFiles}</summary><ul id="track-files-list"></ul></details>
                                </div>
                            \`;
                            
                            buildTrackTree(document.getElementById('nav-tree'), initialData.navigationTree, track.id);
                            
                            const projectFilesList = document.getElementById('project-files-list');
                            projectFilesList.innerHTML = initialData.projectFiles.map(f => 
                                \`<li class="file-item" data-file-path="\${f}" data-file-type="project" title="\${f}">\${f.split(/[\\\\/]/).pop()}</li>\`
                            ).join('');
                            
                            const trackFilesList = document.getElementById('track-files-list');
                            const lastPeriod = track.activityPeriods && track.activityPeriods.length > 0 
                                ? track.activityPeriods[track.activityPeriods.length - 1] 
                                : null;
                            const currentTimestamp = lastPeriod ? (lastPeriod.endTime || Date.now()) : Date.now();

                            trackFilesList.innerHTML = initialData.trackFiles.map(f => {
                                const fileInfo = initialData.track.files.find(trackFile => trackFile.path === f);
                                const isDeleted = fileInfo ? fileInfo.status === 'deleted' : false;

                                const displayName = f.split(/[\\\\/]/).pop();
                                const deletedMark = isDeleted ? ' <span style="color: #F8265B; font-weight: bold;">' + i18n.deletedTag + '</span>' : '';
                                const isActiveTrack = track.status === 'active';
                                
                                return \`<li class="file-item \${isDeleted ? 'deleted-file' : ''}" 
                                        data-file-path="\${f}" 
                                        data-file-type="track" 
                                        data-is-deleted="\${isDeleted}" 
                                        data-is-active-track="\${isActiveTrack}" 
                                        title="\${f}">\${displayName}\${deletedMark}</li>\`;
                            }).join('');
                            
                            document.querySelectorAll('.file-item').forEach(item => {
                                item.addEventListener('click', handleFileClick);
                                item.addEventListener('contextmenu', handleFileContextMenu);
                            });
                        }

                        function handleFileClick(event) {
                            const filePath = event.target.dataset.filePath;
                            const fileType = event.target.dataset.fileType;
                            const isDeleted = event.target.dataset.isDeleted === 'true';
                            
                            if (fileType === 'project') {
                                vscode.postMessage({
                                    command: 'openFileAtTime',
                                    payload: {
                                        trackId: track.id,
                                        relativePath: filePath,
                                        timestamp: minTimestamp
                                    }
                                });
                            } else if (fileType === 'track') {
                                if (isDeleted) {
                                    const lastValidTime = getLastValidTimestampForFile(filePath);
                                    const lastValidTimeStr = formatTimestamp(lastValidTime, 'full');
                                    
                                    if (confirm(\`File "\${filePath.split(/[\\\\/]/).pop()}" is deleted in this track.\n\nWould you like to open the last version before deletion?\nLast valid version: \${lastValidTimeStr}\`)) {
                                        vscode.postMessage({
                                            command: 'openFileAtTime',
                                            payload: {
                                                trackId: track.id,
                                                relativePath: filePath,
                                                timestamp: lastValidTime
                                            }
                                        });
                                    }
                                } else {
                                    const lastPeriod = track.activityPeriods && track.activityPeriods.length > 0 
                                        ? track.activityPeriods[track.activityPeriods.length - 1] 
                                        : null;
                                    const lastTimestamp = lastPeriod ? (lastPeriod.endTime || Date.now()) : Date.now();
                                    
                                    vscode.postMessage({
                                        command: 'openFileAtTime',
                                        payload: {
                                            trackId: track.id,
                                            relativePath: filePath,
                                            timestamp: lastTimestamp
                                        }
                                    });
                                }
                            }
                        }                    
                        
                        function setupCoordinateSystem() {
                            const allTimestamps = (track.activityPeriods || []).flatMap(p => [p.startTime, p.endTime || Date.now()]);
                            if (track.checkpoints) track.checkpoints.forEach(c => allTimestamps.push(c.createdAt));
                            if (track.events) track.events.forEach(e => allTimestamps.push(e.timestamp));
                            allTimestamps.push(track.createdAt);
                            
                            const validTimestamps = allTimestamps.filter(t => t);
                            if (validTimestamps.length === 0) { 
                                minTimestamp = track.createdAt; 
                                maxTimestamp = Date.now(); 
                            } else { 
                                minTimestamp = Math.min(...validTimestamps); 
                                maxTimestamp = Math.max(...validTimestamps); 
                            }
                            if (minTimestamp === maxTimestamp) minTimestamp -= 3600000;
                            
                            timeGaps = [];
                            if (!isCompressionEnabled) {
                                getYForTimestamp = (ts) => ((ts - minTimestamp) / 3600000) * PIXELS_PER_HOUR;
                                getTimestampForY = (y) => minTimestamp + (y / PIXELS_PER_HOUR) * 3600000;
                                return;
                            }
                            
                            const thresholdMs = gapThresholdHours * 3600000;
                            const activeHours = new Set();
                            validTimestamps.forEach(ts => {
                                const date = new Date(ts);
                                date.setMinutes(0, 0, 0);
                                activeHours.add(date.getTime());
                            });
                            
                            for (const rects of activityRectsByFile.values()) {
                                rects.forEach(rect => {
                                    let currentTime = new Date(rect.startTime);
                                    currentTime.setMinutes(0,0,0);
                                    const endTime = new Date(rect.endTime);
                                    endTime.setMinutes(0,0,0);
                                    while(currentTime <= endTime) {
                                        activeHours.add(currentTime.getTime());
                                        currentTime.setHours(currentTime.getHours() + 1);
                                    }
                                });
                            }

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

                            getTimestampForY = function(y) {
                                if (y <= 0) return minTimestamp;
                                let lastY = 0;
                                let lastTs = minTimestamp;
                                for (const gap of timeGaps) {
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
                        }

                        function closeCheckpointDetails() {
                            checkpointDetailsView.style.display = 'none';
                            currentCheckpointId = null;
                            updateTimelineSelection();
                        }

                        function handleFileContextMenu(event) {
                            event.preventDefault(); 
                            const target = event.currentTarget;
                            const filePath = target.dataset.filePath;
                            const isActiveTrack = target.dataset.isActiveTrack === 'true';
                            if (!filePath) return;
                            sidebarContextMenu.innerHTML = '';
                            const showHistoryItem = document.createElement('div');
                            showHistoryItem.className = 'sidebar-menu-item';
                            showHistoryItem.textContent = i18n.showFileHistory;
                            showHistoryItem.onclick = () => {
                                vscode.postMessage({
                                    command: 'showFileHistory',
                                    payload: { entityId: track.id, relativePath: filePath }
                                });
                                sidebarContextMenu.style.display = 'none';
                            };
                            sidebarContextMenu.appendChild(showHistoryItem);

                            if (!isActiveTrack) {
                                const compareItem = document.createElement('div');
                                compareItem.className = 'sidebar-menu-item';
                                compareItem.textContent = i18n.compareWithCurrent;
                                compareItem.onclick = () => {
                                    vscode.postMessage({
                                        command: 'compareCurrentVersionWithTrackFile',
                                        payload: { entityId: track.id, relativePath: filePath }
                                    });
                                    sidebarContextMenu.style.display = 'none';
                                };
                                sidebarContextMenu.appendChild(compareItem);
                            }
                            sidebarContextMenu.style.left = \`\${event.clientX}px\`;
                            sidebarContextMenu.style.top = \`\${event.clientY}px\`;
                            sidebarContextMenu.style.display = 'block';
                        }

                        window.addEventListener('click', (e) => {
                            if (!sidebarContextMenu.contains(e.target)) {
                                sidebarContextMenu.style.display = 'none';
                            }
                            if (rulerContextMenu && !rulerContextMenu.contains(event.target)) {
                            hideRulerMenu();
                            }
                            if (!activityContextMenu.contains(event.target)) {
                                activityContextMenu.style.display = 'none';
                            }
                        });

                        network.on('beforeDrawing', function(ctx) {
                            let lastPeriod = null;
                            let finalTimestamp = maxTimestamp;
                            let trackColorHex = '#7f8c8d';

                            try {
                                if (track && track.color) {
                                    trackColorHex = getTrackColorHex(track.color);
                                }
                                if (track && track.activityPeriods && track.activityPeriods.length > 0) {
                                    lastPeriod = track.activityPeriods[track.activityPeriods.length - 1];
                                    finalTimestamp = lastPeriod.endTime || Date.now();
                                }

                                const headerHeight = 30;
                                const limitY = -headerHeight;                                
                                const currentPosition = network.getViewPosition();
                                const scale = network.getScale();
                                const canvasHeight = container.clientHeight / scale;
                                const topOfViewY = currentPosition.y - (canvasHeight / 2);

                                if (topOfViewY < limitY) {
                                    const targetCenterY = limitY + (canvasHeight / 2);
                                    if (Math.abs(currentPosition.y - targetCenterY) > 0.1) {
                                        network.moveTo({
                                            position: { x: currentPosition.x, y: targetCenterY },
                                            animation: false
                                        });
                                    }
                                } 
                                else if (getYForTimestamp) {
                                    const bottomPadding = 50; 
                                    const contentBottomY = getYForTimestamp(finalTimestamp);
                                    let maxAllowedCenterY = contentBottomY + bottomPadding - (canvasHeight / 2);
                                    const minAllowedCenterY = limitY + (canvasHeight / 2);
                                    
                                    if (maxAllowedCenterY < minAllowedCenterY) {
                                        maxAllowedCenterY = minAllowedCenterY;
                                    }

                                    if (currentPosition.y > maxAllowedCenterY) {
                                        if (Math.abs(currentPosition.y - maxAllowedCenterY) > 0.1) {
                                            network.moveTo({
                                                position: { x: currentPosition.x, y: maxAllowedCenterY },
                                                animation: false
                                            });
                                        }
                                    }
                                }

                                if (!getYForTimestamp) return;

                                const view = { start: network.canvas.DOMtoCanvas({x: 0, y: 0}), end: network.canvas.DOMtoCanvas({x: container.clientWidth, y: container.clientHeight}) };
                                
                                ctx.save();
                                try {
                                    if (track.activityPeriods && track.activityPeriods.length > 0) {
                                        const inactiveBgColor = 'rgba(50, 50, 50, 0.3)';
                                        ctx.fillStyle = inactiveBgColor;
                                        ctx.fillRect(view.start.x, view.start.y, view.end.x - view.start.x, view.end.y - view.start.y);
                                        
                                        const activeBgColor = transformActivityColor(trackColorHex, {
                                            ...activityDisplaySettings,
                                            opacity: activityDisplaySettings.opacity * 0.3 
                                        });
                                        
                                        track.activityPeriods.forEach(period => {
                                            const yStart = getYForTimestamp(period.startTime);
                                            const yEnd = getYForTimestamp(period.endTime || Date.now());
                                            
                                            if (yEnd >= view.start.y && yStart <= view.end.y) {
                                                const clampedYStart = Math.max(yStart, view.start.y);
                                                const clampedYEnd = Math.min(yEnd, view.end.y);
                                                
                                                ctx.fillStyle = activeBgColor;
                                                ctx.fillRect(view.start.x, clampedYStart, view.end.x - view.start.x, clampedYEnd - clampedYStart);
                                            }
                                        });
                                    } else {
                                        const baseBgColor = transformActivityColor(trackColorHex, {
                                            blendFactor: 0.7,
                                            opacity: 0.15,
                                            grayLevel: 80
                                        });
                                        ctx.fillStyle = baseBgColor;
                                        ctx.fillRect(view.start.x, view.start.y, view.end.x - view.start.x, view.end.y - view.start.y);
                                    }
                                    
                                    const alternateBgColor = 'rgba(0, 0, 0, 0.05)';
                                    if (initialData.trackFiles.length > 0) {
                                        const firstColumn = fileColumns.get(initialData.trackFiles[0]);
                                        if (firstColumn) {
                                            ctx.fillStyle = alternateBgColor;
                                            ctx.fillRect(view.start.x, view.start.y, firstColumn.x - view.start.x, view.end.y - view.start.y);
                                        }
                                    }
                                    let isAlternate = false;
                                    for (const [path, column] of fileColumns.entries()) {
                                        if (isAlternate) {
                                            ctx.fillStyle = alternateBgColor;
                                            ctx.fillRect(column.x, view.start.y, COLUMN_WIDTH, view.end.y - view.start.y);
                                        }
                                        isAlternate = !isAlternate;
                                    }
                                    if (isAlternate) {
                                        const lastFilePath = initialData.trackFiles[initialData.trackFiles.length - 1];
                                        const lastColumn = fileColumns.get(lastFilePath);
                                        if (lastColumn) {
                                            ctx.fillStyle = alternateBgColor;
                                            const startX = lastColumn.x + COLUMN_WIDTH;
                                            ctx.fillRect(startX, view.start.y, view.end.x - startX, view.end.y - view.start.y);
                                        }
                                    }
                                } finally {
                                    ctx.restore();
                                }

                                ctx.save();
                                try {
                                    const orangeHex = getTrackColorHex('charts.orange');
                                    const redHex = getTrackColorHex('charts.red');
                                    const greenHex = getTrackColorHex('charts.green');

                                    const nonExistentOrDeletedColor = transformActivityColor(redHex, {
                                        ...activityDisplaySettings,
                                        opacity: activityDisplaySettings.opacity * 0.7 
                                    });
                                    const presentUnmodifiedColor = transformActivityColor(greenHex, {
                                        ...activityDisplaySettings,
                                        opacity: activityDisplaySettings.opacity * 0.7
                                    });
                                    const activityFileColor = transformActivityColor('#003cff', {
                                        ...activityDisplaySettings,
                                        opacity: activityDisplaySettings.opacity * 1.0 
                                    });

                                    for (const [path, column] of fileColumns.entries()) {
                                        const periods = fileLifecycle.get(path);
                                        if (!periods) continue;
                                        
                                        periods.forEach(period => {
                                            const yStart = getYForTimestamp(period.start);
                                            const yEnd = getYForTimestamp(period.end);
                                            if (yEnd < view.start.y || yStart > view.end.y) return;
                                            
                                            switch (period.status) {
                                                case 'non-existent':
                                                case 'deleted':
                                                    ctx.fillStyle = nonExistentOrDeletedColor;
                                                    ctx.fillRect(column.x + 3, yStart, COLUMN_WIDTH - 6, yEnd - yStart);
                                                    break;
                                                case 'present-unmodified':
                                                case 'present': 
                                                    ctx.fillStyle = presentUnmodifiedColor;
                                                    ctx.fillRect(column.x + 3, yStart, COLUMN_WIDTH - 6, yEnd - yStart);
                                                    break;
                                            }
                                        });
                                    }

                                    for (const [path, rects] of activityRectsByFile.entries()) {
                                        const column = fileColumns.get(path);
                                        if (!column) continue;
                                        rects.forEach(rect => {
                                            const yStart = getYForTimestamp(rect.startTime);
                                            const yEnd = getYForTimestamp(rect.endTime);
                                            if (yEnd < view.start.y || yStart > view.end.y) return;
                                            const height = Math.max(5, yEnd - yStart);
                                            ctx.fillStyle = activityFileColor; 
                                            ctx.fillRect(column.x + 10, yStart, COLUMN_WIDTH - 20, height);
                                        });
                                    }
                                } finally {
                                    ctx.restore();
                                }

                                if (isCompressionEnabled && timeGaps) {
                                    ctx.save();
                                    try {
                                        ctx.font = '11px var(--vscode-editor-font-family)';
                                        timeGaps.forEach(gap => {
                                            const yStart = getYForTimestamp(gap.start);
                                            const yEnd = getYForTimestamp(gap.end);
                                            if (yEnd < view.start.y || yStart > view.end.y) return;
                                            
                                            ctx.fillStyle = 'rgba(128, 128, 128, 0.1)';
                                            ctx.fillRect(view.start.x, yStart, view.end.x - view.start.x, yEnd - yStart);
                                            ctx.strokeStyle = 'rgba(255, 100, 100, 0.7)';
                                            ctx.setLineDash([4, 4]);
                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, yStart);
                                            ctx.lineTo(view.end.x, yStart);
                                            ctx.stroke();
                                            ctx.fillStyle = 'rgba(255, 150, 150, 0.9)';
                                            ctx.fillText(\`›\${formatTimestamp(gap.start, 'gridLabel')}\`, view.start.x + 5, yStart - 5);
                                            ctx.strokeStyle = 'rgba(100, 255, 100, 0.7)';
                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, yEnd);
                                            ctx.lineTo(view.end.x, yEnd);
                                            ctx.stroke();
                                            ctx.fillStyle = 'rgba(150, 255, 150, 0.9)';
                                        });
                                    } finally {
                                        ctx.restore();
                                    }
                                }

                                ctx.save();
                                try {
                                    ctx.font = '11px var(--vscode-editor-font-family)';
                                    ctx.lineWidth = 1.5;

                                    if (track.activityPeriods) {
                                        track.activityPeriods.forEach((period, index) => {
                                            if (period.endTime) {
                                                const yEnd = getYForTimestamp(period.endTime);
                                                if (yEnd >= view.start.y && yEnd <= view.end.y) {
                                                    ctx.strokeStyle = 'rgba(230, 126, 34, 0.7)'; 
                                                    ctx.fillStyle = 'rgba(230, 126, 34, 0.9)';
                                                    ctx.beginPath();
                                                    ctx.moveTo(view.start.x, yEnd);
                                                    ctx.lineTo(view.end.x, yEnd);
                                                    ctx.stroke();
                                                    const endLabel = \`Session End: \${formatTimestamp(period.endTime, 'gridLabel')}\`;
                                                    ctx.fillText(endLabel, view.start.x + 5, yEnd + 13);
                                                }
                                            }

                                            if (index > 0) {
                                                    const yStart = getYForTimestamp(period.startTime);
                                                    if (yStart >= view.start.y && yStart <= view.end.y) {
                                                    ctx.strokeStyle = 'rgba(46, 204, 113, 0.7)'; 
                                                    ctx.fillStyle = 'rgba(46, 204, 113, 0.9)';
                                                    ctx.beginPath();
                                                    ctx.moveTo(view.start.x, yStart);
                                                    ctx.lineTo(view.end.x, yStart);
                                                    ctx.stroke();
                                                    const startLabel = \`Session Start: \${formatTimestamp(period.startTime, 'gridLabel')}\`;
                                                    ctx.fillText(startLabel, view.start.x + 5, yStart - 5);
                                                    }
                                            }
                                        });
                                    }
                                } finally {
                                    ctx.restore();
                                }

                                ctx.save();
                                try {
                                    const hourInMs = 3600000;
                                    const viewStartTs = getTimestampForY(view.start.y);
                                    let currentTime = Math.floor(viewStartTs / hourInMs) * hourInMs;
                                    let currentGapIndex = timeGaps.findIndex(gap => gap.end > currentTime);
                                    if (currentGapIndex === -1) currentGapIndex = timeGaps.length;

                                    ctx.strokeStyle = '#555555';
                                    ctx.setLineDash([2, 4]);
                                    ctx.lineWidth = 1;
                                    ctx.font = '11px var(--vscode-editor-font-family)';
                                    ctx.fillStyle = '#888888';

                                    const startY = getYForTimestamp(minTimestamp);
                                    if (startY >= view.start.y && startY <= view.end.y) {
                                        ctx.save();
                                        try {
                                            ctx.strokeStyle = '#FFC700';
                                            ctx.fillStyle = '#FFC700';
                                            ctx.setLineDash([]);
                                            ctx.lineWidth = 1.5;
                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, startY);
                                            ctx.lineTo(view.end.x, startY);
                                            ctx.stroke();
                                            const startLabel = formatTimestamp(minTimestamp, 'gridLabel');
                                            ctx.fillText(\`\${i18n.trackStart}: \${startLabel}\`, view.start.x + 5, startY - 5);
                                        } finally {
                                            ctx.restore();
                                        }
                                    }

                                    let loopGuard = 0;
                                    const MAX_LOOPS = 5000;
                                    while (currentTime <= finalTimestamp + hourInMs) {
                                        if (++loopGuard > MAX_LOOPS) break;

                                        const y = getYForTimestamp(currentTime);
                                        if (y > view.end.y + 120) break;
                                        
                                        if (isCompressionEnabled && timeGaps[currentGapIndex] && currentTime >= timeGaps[currentGapIndex].start) {
                                            currentTime = timeGaps[currentGapIndex].end;
                                            currentGapIndex++;
                                            continue; 
                                        }
                                        
                                        if (y >= view.start.y && Math.abs(y - startY) > 20) {
                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, y);
                                            ctx.lineTo(view.end.x, y);
                                            ctx.stroke();
                                            const label = formatTimestamp(currentTime, 'gridLabel');
                                            ctx.fillText(label, view.start.x + 5, y - 5);
                                        }
                                        currentTime += hourInMs;
                                    }
                                } finally {
                                    ctx.restore();
                                }

                                ctx.save();
                                try {
                                    ctx.strokeStyle = 'rgba(128, 128, 128, 0.2)';
                                    ctx.lineWidth = 1;
                                    for (const [path, column] of fileColumns.entries()) {
                                        ctx.beginPath();
                                        ctx.moveTo(column.x + COLUMN_WIDTH, view.start.y);
                                        ctx.lineTo(column.x + COLUMN_WIDTH, view.end.y);
                                        ctx.stroke();
                                    }
                                } finally {
                                    ctx.restore();
                                }
                                
                                ctx.save();
                                try {
                                    const ICON_RADIUS = 9;
                                    ctx.textAlign = 'center';
                                    ctx.textBaseline = 'middle';

                                    if(track.events) {
                                        ctx.font = 'bold 12px var(--vscode-editor-font-family)';
                                        track.events.forEach(event => {
                                            const y = getYForTimestamp(event.timestamp);
                                            if (y < view.start.y || y > view.end.y) return;
                                            
                                            const visual = eventVisuals[event.type];
                                            const column = fileColumns.get(event.details.path);
                                            
                                            if (visual && column) {
                                                const x = column.x + (COLUMN_WIDTH / 2);
                                                
                                                ctx.fillStyle = visual.color;
                                                ctx.beginPath();
                                                ctx.arc(x, y, ICON_RADIUS, 0, 2 * Math.PI, false);
                                                ctx.fill();
                                                
                                                ctx.fillStyle = '#FFFFFF';
                                                ctx.fillText(visual.icon, x, y + 1); 
                                            }
                                        });
                                    }

                                    const garlandEventVisuals = {
                                        checkpoint: { color: '#FC9621' },
                                        track: { color: '#A176F1' }
                                    };
                                    const labelPadding = 10;
                                    const labelHeight = 22;

                                    garlandData.forEach(event => {
                                        const y = getYForTimestamp(event.timestamp);
                                        if (y < view.start.y - labelHeight || y > view.end.y) return;
                                        
                                        let eventColor = '#FC9621'; 
                                        if (garlandEventVisuals[event.type]) {
                                             eventColor = garlandEventVisuals[event.type].color;
                                        }

                                        if (event.type === 'track') {
                                            const childTrack = findTrackInTree(navigationTree, event.entityId);
                                            if (childTrack && childTrack.color) {
                                                eventColor = getTrackColorHex(childTrack.color);
                                            }
                                        }
                                        
                                        ctx.strokeStyle = eventColor;
                                        ctx.lineWidth = 2;
                                        ctx.setLineDash([]);
                                        ctx.beginPath();
                                        ctx.moveTo(view.start.x, y);
                                        ctx.lineTo(view.end.x, y);
                                        ctx.stroke();

                                        ctx.font = '12px var(--vscode-editor-font-family)';
                                        ctx.textAlign = 'right';
                                        let localizedLabel = event.label;
                                         if (event.type === 'checkpoint') {
                                             const rawName = event.name || (event.label.startsWith("Checkpoint: '") ? event.label.slice(13, -1) : event.label.replace(/^Checkpoint:\s*/, ''));
                                              localizedLabel = i18n.checkpoint + ": '" + rawName + "'";
                                         } else if (event.type === 'track') {
                                             const rawName = event.name || (event.label.startsWith("Track Created: '") ? event.label.slice(15, -1) : event.label.replace(/^Track Created:\s*/, ''));
                                              localizedLabel = i18n.trackCreated + ": '" + rawName + "'";
                                         }
                                         const labelText = \`\${localizedLabel} [\${formatTimestamp(event.timestamp, 'full')}]\`;
                                        const textMetrics = ctx.measureText(labelText);
                                        
                                        const labelX = view.end.x - labelPadding;
                                        const labelY = y - labelHeight / 2;

                                        ctx.fillStyle = eventColor;
                                        ctx.globalAlpha = 0.8;
                                        ctx.fillRect(labelX - textMetrics.width - (labelPadding * 2), labelY, textMetrics.width + (labelPadding * 2), labelHeight);
                                        ctx.globalAlpha = 1.0;

                                        ctx.fillStyle = '#000000';
                                        ctx.fillText(labelText, labelX - labelPadding, y);

                                    });
                                } finally {
                                    ctx.restore();
                                }
                                
                                ctx.save();
                                try {
                                    ctx.font = '11px var(--vscode-editor-font-family)';
                                    if (lastPeriod) {
                                        const isFinished = !!lastPeriod.endTime;
                                        const endY = getYForTimestamp(finalTimestamp);

                                        if (endY >= view.start.y && endY <= view.end.y) {
                                            const color = isFinished ? '#aaaaaa' : '#5eeb34';
                                            const labelText = isFinished ? i18n.trackEnd : i18n.currentTime;
                                            
                                            ctx.strokeStyle = color;
                                            ctx.fillStyle = color;
                                            ctx.setLineDash(isFinished ? [] : [8, 3]);
                                            ctx.lineWidth = isFinished ? 1.5 : 1;

                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, endY);
                                            ctx.lineTo(view.end.x, endY);
                                            ctx.stroke();
                                            
                                            const endLabel = formatTimestamp(finalTimestamp, 'gridLabel');
                                            ctx.fillText(\`\${labelText}: \${endLabel}\`, view.start.x + 5, endY - 5);
                                        }
                                    }
                                } finally {
                                    ctx.restore();
                                }

                                if (cursorTooltip.style.display === 'block') {
                                    if (cursorTooltip.dataset && cursorTooltip.dataset.y) {
                                        const pointerY = network.DOMtoCanvas({x:0, y: parseFloat(cursorTooltip.dataset.y) - container.getBoundingClientRect().top}).y;
                                        ctx.save();
                                        try {
                                            ctx.strokeStyle = 'rgba(94, 235, 52, 0.7)';
                                            ctx.lineWidth = 1;
                                            ctx.beginPath();
                                            ctx.moveTo(view.start.x, pointerY);
                                            ctx.lineTo(view.end.x, pointerY);
                                            ctx.stroke();
                                        } finally {
                                            ctx.restore();
                                        }
                                    }
                                }
                            } catch (e) {
                                console.error("[Webview] CRITICAL GLOBAL ERROR in beforeDrawing:", e);
                                ctx.restore(); 
                            }
                        });

                        network.on('afterDrawing', function(ctx) {
                            try {
                                const view = { start: network.canvas.DOMtoCanvas({x: 0, y: 0}), end: network.canvas.DOMtoCanvas({x: container.clientWidth, y: container.clientHeight}) };
                                const headerHeight = 30; 
                                const headerY = view.start.y;

                                const bgColor = '#4A4A4A';
                                const textColor = '#FFFFFF';
                                const borderColor = '#333333';
                                
                                ctx.save();
                                try {
                                    ctx.font = '14px var(--vscode-editor-font-family)';
                                    ctx.textAlign = 'center';
                                    ctx.textBaseline = 'middle';

                                    for (const [path, column] of fileColumns.entries()) {
                                        if (column.x + COLUMN_WIDTH > view.start.x && column.x < view.end.x) {
                                            const label = path.split(/[\\\\/]/).pop();

                                            ctx.fillStyle = bgColor;
                                            ctx.fillRect(column.x, headerY, COLUMN_WIDTH, headerHeight);

                                            const maxTextWidth = COLUMN_WIDTH - 10;
                                            ctx.fillStyle = textColor;
                                            ctx.fillText(
                                                label,
                                                column.x + COLUMN_WIDTH / 2,
                                                headerY + headerHeight / 2,
                                                maxTextWidth
                                            );
                                        }
                                    }
                                    
                                    ctx.strokeStyle = borderColor;
                                    ctx.lineWidth = 1;
                                    ctx.beginPath();
                                    ctx.moveTo(view.start.x, headerY + headerHeight);
                                    ctx.lineTo(view.end.x, headerY + headerHeight);
                                    ctx.stroke();
                                } finally {
                                    ctx.restore();
                                }

                                if (rulerState.timestamp === null) return;
                                const y = getYForTimestamp(rulerState.timestamp);
                                if (y < view.start.y || y > view.end.y) return;
                                
                                ctx.save();
                                try {
                                    ctx.strokeStyle = rulerColor;
                                    ctx.lineWidth = 1.5;
                                    ctx.setLineDash([5, 3]);
                                    ctx.beginPath();
                                    ctx.moveTo(view.start.x, y);
                                    ctx.lineTo(view.end.x, y);
                                    ctx.stroke();
                                } finally {
                                    ctx.restore();
                                }

                                ctx.save();
                                try {
                                    const labelText = formatTimestamp(rulerState.timestamp, 'full');
                                    const scale = network.getScale();
                                    const desiredFontSize = 11; 
                                    const compensatedFontSize = desiredFontSize / scale;
                                    ctx.font = \`\${compensatedFontSize}px var(--vscode-editor-font-family)\`;
                                    ctx.fillStyle = rulerLabelBackgroundColor;
                                    const textMetrics = ctx.measureText(labelText);
                                    const textWidth = textMetrics.width;
                                    const textHeight = (desiredFontSize + 7) / scale; 
                                    const padding = 5 / scale;
                                    ctx.fillRect(view.start.x, y - textHeight / 2, textWidth + (2 * padding), textHeight);
                                    ctx.fillStyle = rulerLabelTextColor;
                                    ctx.textAlign = 'left';
                                    ctx.textBaseline = 'middle';
                                    ctx.fillText(labelText, view.start.x + padding, y);
                                } finally {
                                    ctx.restore();
                                }
                            } catch (e) {
                                console.error("[Webview] Critical error in afterDrawing:", e);
                            }
                        });
                        if (track.activityPeriods) {
                            track.activityPeriods.forEach(period => {
                                vscode.postMessage({ 
                                    command: 'requestCommitDataForPeriod', 
                                    payload: { 
                                        trackId: track.id, 
                                        startTime: period.startTime, 
                                        endTime: period.endTime || Date.now() 
                                    } 
                                });
                            });
                        }

                        window.addEventListener('message', event => {
                            const message = event.data;
                            
                            switch (message.command) {
                                case 'receiveCommitData':
                                    if (message.payload && message.payload.commits) {
                                        message.payload.commits.forEach(commit => {
                                            if (!commit[2] || commit[2].length === 0) return;

                                            const commitData = {
                                                timestamp: commit[0],
                                                hash: commit[1],
                                                changes: commit[2]
                                            };
                                            commitData.changes.forEach(change => {
                                                const filePath = change[1];
                                                if (!commitsByFile.has(filePath)) {
                                                    commitsByFile.set(filePath, []);
                                                }
                                                if (!commitsByFile.get(filePath).some(c => c.timestamp === commitData.timestamp)) {
                                                    commitsByFile.get(filePath).push(commitData);
                                                }
                                            });
                                        });

                                        for (const [path, commits] of commitsByFile.entries()) {
                                            activityRectsByFile.set(path, calculateActivityRects(commits));
                                        }
                                        processAndBuildLifecycles();
                                        rebuildAndRedraw();

                                        if (!isInitialFitPerformed) {
                                            isInitialFitPerformed = true;
                                            
                                            setTimeout(() => {
                                                if (!applySavedViewport()) {
                                                    const yStart = getYForTimestamp(minTimestamp);
                                                    const headerHeight = 30;
                                                    const targetCenterY = yStart + headerHeight + (container.clientHeight * 0.3 / network.getScale());
                                                    const targetCenterX = (container.clientWidth / 2) - 200;
                                                    network.moveTo({
                                                        position: { x: targetCenterX, y: targetCenterY },
                                                        scale: 1.0,
                                                        animation: false
                                                    });
                                                    
                                                    // console.log('--- [CHRONEX-DEBUG] End Initial Position Setup ---');
                                                }
                                                
                                                saveViewport();
                                            }, 200);
                                        }
                                    }
                                    break;

                                case 'receiveCheckpointDetails': {
                                    const cp = message.checkpoint;
                                    if (cp) {
                                        currentCheckpointId = cp.id;

                                        const attachmentsHtml = cp.attachments.length > 0 
                                            ? cp.attachments.map(a => \`<li><a href="#" class="attachment-link" data-checkpoint-id="\${cp.id}">\${a.storedFile}</a></li>\`).join('') 
                                            : '<li>' + i18n.none + '</li>';
                                        checkpointDetailsView.innerHTML = \`
                                            <button id="close-checkpoint-btn" title="${i18n.close}" style="position: absolute; top: 10px; right: 10px; cursor: pointer; background: transparent; border: none; color: #ccc; font-size: 20px; line-height: 1;">×</button>
                                            <div class="checkpoint-content">
                                                <div class="checkpoint-info">
                                                    <div style="display: flex; align-items: center; justify-content: space-between;">
                                                        <div style="flex-grow: 1;">
                                                        <div style="font-size: 11px; text-transform: uppercase; color: #FC9621; font-weight: bold; margin-bottom: 2px;">${i18n.checkpoint}</div>
                                                        <h3 id="checkpoint-name" style="margin: 0;">\${cp.name}</h3>
                                                    </div>
                                                        <div id="checkpoint-edit-form" style="display: none; width: 100%;">
                                                            <input type="text" id="checkpoint-name-input" value="\${cp.name}" style="width: 98%; font-size: 18px; margin-bottom: 5px;"/>
                                                        </div>
                                                        <div style="display: flex; gap: 5px; padding-bottom: 5px; padding-left: 5px;">
                                                            <button id="edit-checkpoint-btn" title="${i18n.edit}">✏️</button>
                                                            <button id="delete-checkpoint-btn" title="${i18n.delete}">🗑️</button>
                                                            <button id="save-checkpoint-btn" title="${i18n.save}" style="display: none;">✔️</button>
                                                            <button id="cancel-edit-btn" title="${i18n.cancel}" style="display: none;">❌</button>
                                                        </div>
                                                    </div>
                                                    
                                                    <div id="checkpoint-comment-display" style="white-space: pre-wrap; margin-top: 5px; width: 100%;">\${cp.comment || i18n.noComment}</div>
                                                    <div id="checkpoint-comment-edit" style="display: none;">
                                                        <textarea id="checkpoint-comment-textarea" style="width: calc(100% - 5px); font-size: 16px;" rows="3">\${cp.comment || ''}</textarea>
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

                                default:
                                    // console.log('[DEBUG] Неизвестная команда:', message.command);
                            }
                        });

                        function closeCheckpointDetails() {
                            checkpointDetailsView.style.display = 'none';
                            currentCheckpointId = null;
                            updateTimelineSelection();
                        }
                        
                        buildSidebar();
                        applySavedControlState();
                        setupCoordinateSystem();

                        const inheritedFileStatus = new Map();

                        function processAndBuildLifecycles() {
                            initialData.trackFiles.forEach(path => {
                                const fileCommits = (commitsByFile.get(path) || []).sort((a,b) => a.timestamp - b.timestamp);
                                const firstCommitInTrack = fileCommits[0];
                                
                                let isInherited = false;
                                if (firstCommitInTrack) {
                                    const firstChange = firstCommitInTrack.changes.find(c => c[1] === path && c[0] === 'MODIFY');
                                    if (firstChange && firstChange[3] > 0) {
                                        isInherited = true;
                                    }
                                }
                                inheritedFileStatus.set(path, isInherited);
                            });

                            initialData.trackFiles.forEach(path => {
                                const isInherited = inheritedFileStatus.get(path);

                                const relevantEvents = (track.events || [])
                                    .filter(e => ['file_add', 'file_delete', 'file_restore'].includes(e.type) && e.details.path === path)
                                    .sort((a, b) => a.timestamp - b.timestamp);
                                
                                const addEventTimestamp = relevantEvents.find(e => e.type === 'file_add')?.timestamp;
                                const periods = [];
                                let lastStatus = isInherited ? 'present' : 'non-existent';
                                let lastTimestamp = minTimestamp;
                                if (!isInherited && addEventTimestamp) {
                                    periods.push({ status: 'non-existent', start: minTimestamp, end: addEventTimestamp });
                                    lastStatus = 'present';
                                    lastTimestamp = addEventTimestamp;
                                }
                                
                                relevantEvents.forEach(event => {
                                    if (event.timestamp > lastTimestamp) {
                                        periods.push({ status: lastStatus, start: lastTimestamp, end: event.timestamp });
                                    }
                                    lastStatus = (event.type === 'file_delete') ? 'deleted' : 'present';
                                    lastTimestamp = event.timestamp;
                                });
                                
                                if (lastTimestamp < maxTimestamp) {
                                    periods.push({ status: lastStatus, start: lastTimestamp, end: maxTimestamp });
                                }
                                
                                fileLifecycle.set(path, periods);
                            });
                        }

                        function getFileStatusAtTime(filePath, timestamp) {
                            const periods = fileLifecycle.get(filePath);
                            if (!periods) return 'unknown';
                            
                            for (const period of periods) {
                                if (timestamp >= period.start && timestamp < period.end) {
                                    return period.status;
                                }
                            }
                            const lastPeriod = periods[periods.length - 1];
                            if (lastPeriod && timestamp >= lastPeriod.start && timestamp <= lastPeriod.end) {
                                return lastPeriod.status;
                            }
                            return 'unknown';
                        }

                        function getLastValidTimestampForFile(filePath) {
                            const deleteEvents = (track.events || [])
                                .filter(e => e.type === 'file_delete' && e.details.path === filePath)
                                .sort((a, b) => b.timestamp - a.timestamp);
                            
                            if (deleteEvents.length > 0) {
                                return deleteEvents[0].timestamp - 1;
                            }
                            
                            const lastPeriod = track.activityPeriods && track.activityPeriods.length > 0 
                                ? track.activityPeriods[track.activityPeriods.length - 1] 
                                : null;
                            return lastPeriod ? (lastPeriod.endTime || Date.now()) : Date.now();
                        }

                        initialData.trackFiles.forEach((file, index) => {
                            const xPos = (index * COLUMN_WIDTH) + (COLUMN_WIDTH / 2);
                            fileColumns.set(file, { x: index * COLUMN_WIDTH, index });
                        });
                        
                        network.on('doubleClick', function(params) {
                            // console.log('[DEBUG] Double-click at:', params.pointer.canvas);
                            const { pointer } = params;
                            const canvasPos = pointer.canvas;
                            const timestamp = getTimestampForY(canvasPos.y);
                            // console.log('[DEBUG] Click timestamp:', formatTimestamp(timestamp, 'full'));
                            const CLICK_THRESHOLD_Y = 10; 

                            for (const event of garlandData) {
                                const eventY = getYForTimestamp(event.timestamp);
                                // console.log('[DEBUG] Checking event:', event.type, event.entityId, 'at Y:', eventY);
                                if (Math.abs(canvasPos.y - eventY) < CLICK_THRESHOLD_Y) {
                                    if (event.type === 'checkpoint') {
                                        // console.log('[DEBUG] Sending getCheckpointDetails for checkpointId:', event.entityId);
                                        vscode.postMessage({ command: 'getCheckpointDetails', checkpointId: event.entityId });
                                        return;
                                    }
                                    if (event.type === 'track') {
                                        vscode.postMessage({ command: 'navigateToTrack', payload: { trackId: event.entityId }});
                                        return; 
                                    }
                                }
                            }

                            let clickedFilePath = null;
                            for (const [path, column] of fileColumns.entries()) {
                                if (canvasPos.x >= column.x && canvasPos.x <= column.x + COLUMN_WIDTH) {
                                    clickedFilePath = path;
                                    break;
                                }
                            }

                            if (clickedFilePath) {
                                // console.log('[DEBUG] Opening file:', clickedFilePath, 'at timestamp:', timestamp);
                                vscode.postMessage({
                                    command: 'openFileAtTime',
                                    payload: {
                                        trackId: track.id,
                                        relativePath: clickedFilePath,
                                        timestamp: timestamp
                                    }
                                });
                            }
                        });

                        container.addEventListener('mousemove', (event) => {
                            if (rulerState.isDragging) {
                                cursorTooltip.style.display = 'none';
                                return;
                            }
                            const rect = container.getBoundingClientRect();
                            const domPos = { x: event.clientX - rect.left, y: event.clientY - rect.top };
                            const canvasPos = network.DOMtoCanvas(domPos);
                            const timestamp = getTimestampForY(canvasPos.y);
                            eventTooltip.style.display = 'none';
                            activityTooltip.style.display = 'none';

                            if (!timestamp) {
                                cursorTooltip.style.display = 'none';
                                return;
                            }

                            let hoveredFileName = null;
                            let hoveredFilePath = null;
                            for (const [path, column] of fileColumns.entries()) {
                                if (canvasPos.x >= column.x && canvasPos.x <= column.x + COLUMN_WIDTH) {
                                    hoveredFilePath = path;
                                    hoveredFileName = path.split(/[\\\\/]/).pop();
                                    break;
                                }
                            }
                            
                            let finalTooltipHtml = formatTimestamp(timestamp, 'full');

                            if (hoveredFilePath) {
                                const status = getFileStatusAtTime(hoveredFilePath, timestamp);
                                if (status === 'non-existent' || status === 'deleted') {
                                    if (status === 'non-existent') {
                                        finalTooltipHtml = \`<strong>\${hoveredFileName}</strong><br>File did not exist in chronicle at this time.\`;
                                    } else if (status === 'deleted') {
                                        finalTooltipHtml = \`<strong>\${hoveredFileName}</strong><br>File was deleted. No history available.\`;
                                    }
                                } else {
                                    finalTooltipHtml = \`<strong>\${hoveredFileName}</strong><br>\${finalTooltipHtml}\`;                                    
                                    let hoveredActivity = null;
                                    const activityRects = activityRectsByFile.get(hoveredFilePath);
                                    if (activityRects) {
                                        for (const rect of activityRects) {
                                            const yStart = getYForTimestamp(rect.startTime);
                                            const yEnd = getYForTimestamp(rect.endTime);
                                            const visibleHeight = Math.max(5, yEnd - yStart);
                                            if (canvasPos.y >= yStart && canvasPos.y <= yStart + visibleHeight) {
                                                hoveredActivity = rect;
                                                break;
                                            }
                                        }
                                    }
                                    
                                    if (hoveredActivity) {
                                        finalTooltipHtml += \`<hr style="border-color: #555; margin: 4px 0;">
                                            <div style="color: #ccc; font-size: 11px;">
                                                \${i18n.activityLabel}: \${formatTimestamp(hoveredActivity.startTime, 'time')} – \${formatTimestamp(hoveredActivity.endTime, 'time')}
                                            </div>\`;
                                    }
                                }
                            }
                            
                            cursorTooltip.innerHTML = finalTooltipHtml;
                            cursorTooltip.style.display = 'block';
                            
                            const tooltipHeight = cursorTooltip.offsetHeight;
                            const tooltipWidth = cursorTooltip.offsetWidth;
                            
                            cursorTooltip.style.left = \`\${event.clientX -225}px\`;
                            cursorTooltip.style.top = \`\${event.clientY}px\`;
                            
                            cursorTooltip.dataset.y = event.clientY;
                            
                            network.redraw();
                        });

                        container.addEventListener('mouseleave', () => { 
                            cursorTooltip.style.display = 'none';
                            eventTooltip.style.display = 'none';
                            if (rulerState.isDragging) {
                                rulerState.isDragging = false;
                                network.setOptions({ interaction: { dragView: true } });
                            }
                            network.redraw();
                        });

                        const rulerContextMenu = document.getElementById('ruler-context-menu');

                        function hideRulerMenu() {
                            if (rulerContextMenu) rulerContextMenu.style.display = 'none';
                        };
                        
                        container.addEventListener('mousedown', e => {
                            if (e.button !== 0 || rulerState.isDragging) return;

                            if (rulerState.timestamp !== null) {
                                const clickPos = network.DOMtoCanvas({ x: e.offsetX, y: e.offsetY });
                                const rulerY = getYForTimestamp(rulerState.timestamp);
                                if (Math.abs(clickPos.y - rulerY) < rulerHitRadius) {
                                    rulerState.isDragging = true;
                                    network.setOptions({ interaction: { dragView: false } });
                                    e.stopImmediatePropagation();
                                }
                            }
                        });

                        window.addEventListener('mousemove', e => {
                            if (!rulerState.isDragging) return;

                            const rect = container.getBoundingClientRect();
                            const domPos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                            const movePos = network.DOMtoCanvas(domPos);
                            const timestamp = getTimestampForY(movePos.y);

                            if (timestamp) {
                                rulerState.timestamp = timestamp;
                                network.redraw();
                            }
                        });

                        window.addEventListener('mouseup', e => {
                            if (e.button !== 0) return;
                            if (rulerState.isDragging) {
                                rulerState.isDragging = false;
                                network.setOptions({ interaction: { dragView: true } });
                            }
                        });
                        network.on('click', function(params) {
                            hideRulerMenu();

                            if (params.nodes.length === 0 && params.edges.length === 0) {
                                const timestamp = getTimestampForY(params.pointer.canvas.y);
                                if (timestamp) {
                                    rulerState.timestamp = timestamp;
                                    network.redraw();
                                }
                            }
                        });

                        network.on('oncontext', function(params) {
                            params.event.preventDefault();
                            hideAllMenus();
                            
                            const clickX = params.pointer.canvas.x;
                            const clickY = params.pointer.canvas.y;                            
                            let clickedFile = null;
                            for (const [path, column] of fileColumns.entries()) {
                                if (clickX >= column.x && clickX <= column.x + COLUMN_WIDTH) {
                                    clickedFile = path;
                                    break;
                                }
                            }

                            if (clickedFile) {
                                const rects = activityRectsByFile.get(clickedFile);
                                let clickedActivity = null;

                                if (rects && getYForTimestamp) {
                                    for (const rect of rects) {
                                        const yStart = getYForTimestamp(rect.startTime);
                                        const yEnd = getYForTimestamp(rect.endTime);
                                        const visualHeight = Math.max(5, yEnd - yStart);
                                        if (clickY >= yStart - 2 && clickY <= yStart + visualHeight + 2) {
                                            clickedActivity = rect;
                                            break;
                                        }
                                    }
                                }

                                if (clickedActivity) {
                                    currentActivityContext = {
                                        trackId: track.id,
                                        relativePath: clickedFile,
                                        startTime: clickedActivity.startTime,
                                        endTime: clickedActivity.endTime
                                    };

                                    activityContextMenu.style.left = \`\${params.pointer.DOM.x + 5}px\`;
                                    activityContextMenu.style.top = \`\${params.pointer.DOM.y + 5}px\`;
                                    activityContextMenu.style.display = 'block';
                                    return;
                                }
                            }

                            if (rulerState.timestamp !== null && getYForTimestamp) {
                                const rulerY = getYForTimestamp(rulerState.timestamp);
                                if (Math.abs(clickY - rulerY) < rulerHitRadius) {
                                    const rulerMenu = document.getElementById('ruler-context-menu');
                                    if (rulerMenu) {
                                        rulerMenu.style.left = \`\${params.pointer.DOM.x + 5}px\`;
                                        rulerMenu.style.top = \`\${params.pointer.DOM.y + 5}px\`;
                                        rulerMenu.style.display = 'block';
                                    }
                                }
                            }
                        });

                        
                        
                        rulerContextMenu.addEventListener('click', function(event) {
                            const action = event.target.dataset.action;
                            if (action === 'createTrack') {
                                if (rulerState.timestamp !== null) {
                                    vscode.postMessage({
                                        command: 'createTrackFromTimestamp',
                                        payload: {
                                            timestamp: rulerState.timestamp
                                        }
                                    });
                                }
                            }
                            hideRulerMenu();
                        });

                    }
                    if (document.readyState === 'loading') {
                        document.addEventListener('DOMContentLoaded', initializeTimeline);
                    } else {
                        initializeTimeline();
                    }
                </script>
            </body>
            </html>
        `;
    }
}









