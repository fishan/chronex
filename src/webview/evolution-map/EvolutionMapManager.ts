// src/webview/evolution-map/EvolutionMapManager.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { CdiffService, CdiffOptions } from '@fishan/cdiff';
import { HistoryService } from '../../services/HistoryService';
import { TrackService } from '../../services/TrackService';
import { IWorkEpisode, IEvolutionMapNode, IEpisodeFile, IEpisodeManifest } from '../../models/chronicle.models';
import { getNonce } from '../utils';
import { resolveSafeSubpath, isChronexInternalPath } from '../../utils';
import { buildCallFlowGraph } from './callGraph';

const CdiffOptions: CdiffOptions = {
    debug: true,
    compress: false,
    granularity: 'lines',
    mode: 'text',
    diffStrategyName: 'preserveStructure',
    deletionStrategy: 'safe',
    validationLevel: 'none'
};

export class EvolutionMapManager {

    /** Манифест последней сборки: нужен, чтобы знать границы эпизода при подгрузке по клику. */
    private manifestEpisodes: IEpisodeManifest[] | null = null;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly historyService: HistoryService,
        private readonly trackService: TrackService
    ) { }

    /**
     * Уточнение сущностей добавленных файлов по записям индекса — та же логика, что раньше
     * считалась для всей карты сразу, теперь только для открытого эпизода.
     */
    private async enrichEpisodeFiles(
        files: IEpisodeFile[],
        episodeTrackId: string,
        episodeStart: number,
        episodeEnd: number,
        onProgress?: (done: number, total: number) => void
    ): Promise<void> {
        const recordsCache = new Map<string, any[]>();
        const addedFiles = files.filter(f => f.changeType === 'added');
        const total = addedFiles.length;
        let done = 0;
        for (const file of addedFiles) {
            let fileHistoryRecords: any[] = [];
            if (recordsCache.has(file.filePath)) {
                fileHistoryRecords = recordsCache.get(file.filePath)!;
            } else {
                try {
                    fileHistoryRecords = await this.historyService.getRecordsForFile(file.filePath);
                    recordsCache.set(file.filePath, fileHistoryRecords);
                } catch (e) {
                    console.error(`[EvolutionMapManager] Failed to load records for file ${file.filePath}`, e);
                }
            }
            done++;
            if (done % 5 === 0 || done === total) {
                onProgress?.(done, total);
                await new Promise(resolve => setImmediate(resolve));
            }
            if (fileHistoryRecords.length === 0) { continue; }

            const labelCounts = new Map<string, number>();
            for (const entity of file.entities) {
                const currentCount = labelCounts.get(entity.label) || 0;
                labelCounts.set(entity.label, currentCount + 1);

                if (entity.changeType === 'modified' || entity.changeType === 'renamed' || entity.type === 'plaintext') { continue; }

                const matchedRecords = fileHistoryRecords.filter((rec: any) =>
                    rec.names.some((n: any) => n.name === entity.label)
                ).sort((a: any, b: any) => {
                    const lastA = a.versions[a.versions.length - 1];
                    const lastB = b.versions[b.versions.length - 1];
                    return (lastA?.startLine || 0) - (lastB?.startLine || 0);
                });

                const record = matchedRecords[currentCount];
                if (!record || !record.versions) { continue; }

                const versionsInEpisode = record.versions.filter((v: any) =>
                    v.trackId === episodeTrackId && v.timestamp >= episodeStart && v.timestamp <= episodeEnd
                );
                if (versionsInEpisode.length > 1) {
                    const lastVersion = versionsInEpisode[versionsInEpisode.length - 1];
                    const firstVersionTimestamp = versionsInEpisode[0].timestamp;
                    if (lastVersion.changeType === 'modified') {
                        entity.changeType = 'modified';
                        const originalVersion = versionsInEpisode.find((v: any) => v.timestamp === firstVersionTimestamp);
                        entity.contentBefore = originalVersion?.content || '';
                    } else if (lastVersion.changeType === 'renamed') {
                        entity.changeType = 'renamed';
                    }
                }
            }
        }
    }

    public async show(): Promise<void> {
        try {
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const panel = vscode.window.createWebviewPanel(
                'chronexEvolutionMap',
                vscode.l10n.t("Evolution Map"),
                vscode.ViewColumn.One,
                {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [
                        vscode.Uri.joinPath(this.context.extensionUri, 'media')
                    ],
                }
            );

            const savedSettings = this.context.workspaceState.get('evolutionMapSettings', {});

            // Сообщения в вебвью копятся, пока он не сказал «готов»: всё, что отправлено раньше,
            // теряется — страница ещё не загрузилась и слушателя нет.
            let webviewReady = false;
            let dataDeliveredToReadyWebview = false;
            const pendingMessages: unknown[] = [];
            // последние данные панели: храним всегда, чтобы даже при долгом старте вебвью (>1.5с)
            // после сигнала «готов» данные гарантированно дошли и панель не зависла на загрузке
            let latestDataMessage: unknown = null;
            let fallbackFlushTimer: NodeJS.Timeout | null = null;
            const flushPending = (isExplicitReady: boolean) => {
                if (isExplicitReady) {
                    webviewReady = true;
                    if (fallbackFlushTimer) {
                        clearTimeout(fallbackFlushTimer);
                        fallbackFlushTimer = null;
                    }
                }
                while (pendingMessages.length > 0) {
                    panel.webview.postMessage(pendingMessages.shift());
                }
                if (latestDataMessage && (!isExplicitReady || !dataDeliveredToReadyWebview)) {
                    panel.webview.postMessage(latestDataMessage);
                    if (isExplicitReady) {
                        dataDeliveredToReadyWebview = true;
                    }
                }
            };
            const post = (message: unknown) => {
                if (webviewReady) { panel.webview.postMessage(message); }
                else { pendingMessages.push(message); }
            };

            const startedAt = Date.now();
            const report = (stage: string, done: number, total: number) => {
                post({ command: 'loadingProgress', payload: { stage, done, total, elapsedMs: Date.now() - startedAt } });
            };

            // Слушатель «страница готова» вешается ДО тяжёлой сборки: страница загружается за доли секунды,
            // её сообщение приходит, пока хост занят, а основной обработчик регистрируется только после сборки —
            // без этого слушателя сообщение терялось и очередь не отправлялась никогда.
            panel.webview.onDidReceiveMessage(message => {
                if (message && message.command === 'evolutionMap:ready') {
                    flushPending(true);
                }
            });

            const fetchFreshData = async () => {
                // отдать очередь событий: страница успевает загрузиться и сказать «готов» до блокирующей сборки
                await new Promise(resolve => setTimeout(resolve, 0));
                console.log('[EvolutionMapManager] fetchFreshData: Starting...');
                report('index', 0, 1);
                this.trackService.loadIndex();
                this.historyService.clearBranchDeltaCache();
                report('manifest', 0, 1);
                // Только манифест: пути и характер изменений. Текст файлов и разбор сущностей
                // считаются по клику на эпизод (getEpisodeFiles) — иначе хост встаёт на секунды.
                const { episodes: manifestEpisodes, mapNodes } = this.historyService.getEvolutionManifest(
                    (stage, done, total) => report(stage, done, total)
                );
                for (const ep of manifestEpisodes) {
                    if (Array.isArray(ep.files)) {
                        ep.files = ep.files.filter(f => !isChronexInternalPath(f.filePath));
                    }
                }
                this.manifestEpisodes = manifestEpisodes;

                const activeTrackId = this.trackService.getActiveTrackId();
                const activeTrackLineage = activeTrackId
                    ? this.trackService.getTrackLineage(activeTrackId)
                    : [];
                const activeTrackLineageIds = activeTrackLineage.map(track => track.id);

                const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                const mainstreamLineage = this.trackService.getMainstreamLineage();
                const mainstreamLineageIds = mainstreamLineage.map(track => track.id);
                const mainstreamPath = mainstreamLineage.map(track => ({ id: track.id, name: track.name }));

                return { manifestEpisodes, mapNodes, activeTrackId, activeTrackLineageIds, mainstreamTrackId, mainstreamLineageIds, mainstreamPath };
            };

            // Оболочка с индикатором выводится сразу: иначе окно стоит пустым всё время сборки,
            // а на большой истории сборка идёт секундами и выглядит как зависание.
            panel.webview.html = this.getEvolutionMapWebviewContent(
                panel, [], [], savedSettings, null, [], null, [], [], true
            );

            // Сбой сборки не должен оставлять панель молча висеть на индикаторе:
            // ошибка уходит в страницу и видна в статусе вместо «Сбор истории…».
            let fetchError: string | null = null;
            let freshData;
            try {
                freshData = await fetchFreshData();
            } catch (error: any) {
                fetchError = error instanceof Error ? error.message : String(error);
                console.error('[EvolutionMapManager] fetchFreshData failed:', error);
                freshData = {
                    episodes: [] as IWorkEpisode[], manifestEpisodes: [] as any[], mapNodes: [] as IEvolutionMapNode[],
                    activeTrackId: null, activeTrackLineageIds: [] as string[],
                    mainstreamTrackId: null, mainstreamLineageIds: [] as string[], mainstreamPath: [] as Array<{ id: string; name: string }>
                };
            }

            if (fetchError) {
                flushPending(false);
                panel.webview.postMessage({ command: 'loadingError', payload: { message: fetchError } });
            }

            const dataMessage = {
                command: 'updateData',
                payload: {
                    mapNodes: freshData.mapNodes,
                    episodes: freshData.manifestEpisodes,
                    activeTrackId: freshData.activeTrackId,
                    activeTrackLineageIds: freshData.activeTrackLineageIds,
                    mainstreamTrackId: freshData.mainstreamTrackId,
                    mainstreamLineageIds: freshData.mainstreamLineageIds,
                    mainstreamPath: freshData.mainstreamPath
                }
            };
            if (!fetchError) {
                latestDataMessage = dataMessage;
                dataDeliveredToReadyWebview = false;
                if (webviewReady) {
                    panel.webview.postMessage(dataMessage);
                    dataDeliveredToReadyWebview = true;
                }
            }

            // страховка: если сигнал «готов» задержится, пробуем отправить данные, не сбрасывая latestDataMessage
            fallbackFlushTimer = setTimeout(() => {
                fallbackFlushTimer = null;
                if (!webviewReady) { flushPending(false); }
            }, 1500);

            const tracksChangeSub = this.trackService.onDidTracksChange(async () => {
                if (panel.visible) {
                    const freshData = await fetchFreshData();
                    const updatedMsg = {
                        command: 'updateData',
                        payload: {
                            mapNodes: freshData.mapNodes,
                            episodes: freshData.manifestEpisodes,
                            activeTrackId: freshData.activeTrackId,
                            activeTrackLineageIds: freshData.activeTrackLineageIds,
                            mainstreamTrackId: freshData.mainstreamTrackId,
                            mainstreamLineageIds: freshData.mainstreamLineageIds,
                            mainstreamPath: freshData.mainstreamPath
                        }
                    };
                    latestDataMessage = updatedMsg;
                    panel.webview.postMessage(updatedMsg);
                }
            });
            panel.onDidDispose(() => {
                if (fallbackFlushTimer) { clearTimeout(fallbackFlushTimer); fallbackFlushTimer = null; }
                tracksChangeSub.dispose();
                this.manifestEpisodes = null;
            });

            if (freshData.manifestEpisodes.length === 0) {
                vscode.window.showInformationMessage(vscode.l10n.t("No episode data to display on the map."));
            }

            panel.webview.onDidReceiveMessage(
                async message => {
                    switch (message.command) {
                        case 'evolutionMap:loadEpisode': {
                            // клик по эпизоду: состояние трека проигрывается до него, файлы разбираются
                            const index = message.payload?.index;
                            const onlyChanges = message.payload?.onlyChanges !== false;
                            if (!Number.isInteger(index)) { break; }
                            const epStartedAt = Date.now();
                            const sendEpProgress = (stage: string, done: number, total: number) => {
                                post({
                                    command: 'episodeLoadProgress',
                                    payload: { index, stage, done, total, elapsedMs: Date.now() - epStartedAt }
                                });
                            };
                            try {
                                sendEpProgress('replay', 0, 1);
                                const rawFiles = await this.historyService.getEpisodeFiles(
                                    index,
                                    onlyChanges,
                                    (stage, done, total) => sendEpProgress(stage, done, total)
                                );
                                const files = rawFiles.filter(f => !isChronexInternalPath(f.filePath));
                                const manifestEpisode = this.manifestEpisodes?.[index];
                                if (manifestEpisode) {
                                    sendEpProgress('enrich', 0, Math.max(1, files.length));
                                    await this.enrichEpisodeFiles(
                                        files,
                                        manifestEpisode.trackId,
                                        manifestEpisode.startTime,
                                        manifestEpisode.endTime,
                                        (done, total) => sendEpProgress('enrich', done, total)
                                    );
                                }
                                post({ command: 'episodeData', payload: { index, files, entities: [] } });
                            } catch (error: any) {
                                console.error('[EvolutionMapManager] loadEpisode failed:', error);
                                post({ command: 'episodeData', payload: { index, files: [], error: String(error?.message || error) } });
                            }
                            break;
                        }
                        case 'evolutionMap:refresh': {
                            // console.log('[EvolutionMap] Refresh requested. Fetching fresh data...');

                            const freshData = await fetchFreshData();

                            panel.webview.postMessage({
                                command: 'updateData',
                                payload: {
                                    mapNodes: freshData.mapNodes,
                                    episodes: freshData.manifestEpisodes,
                                    activeTrackId: freshData.activeTrackId,
                                    activeTrackLineageIds: freshData.activeTrackLineageIds,
                                    mainstreamTrackId: freshData.mainstreamTrackId,
                                    mainstreamLineageIds: freshData.mainstreamLineageIds,
                                    mainstreamPath: freshData.mainstreamPath
                                }
                            });
                            break;
                        }
                        case 'chronex:evolutionMap.openExternal': {
                            if (message.payload && typeof message.payload.url === 'string') {
                                try {
                                    const parsed = vscode.Uri.parse(message.payload.url, true);
                                    if (parsed.scheme === 'https' || parsed.scheme === 'http') {
                                        vscode.env.openExternal(parsed);
                                    } else {
                                        console.warn(`[EvolutionMap] Blocked openExternal with disallowed URI scheme: ${parsed.scheme}`);
                                    }
                                } catch {
                                    console.warn('[EvolutionMap] Ignored malformed external URL.');
                                }
                            }
                            break;
                        }
                        case 'evolutionMap:saveSetting': {
                            if (!message.payload) { return; }
                            const currentSettings = this.context.workspaceState.get<Record<string, any>>('evolutionMapSettings', {});
                            let newSettings: Record<string, any>;
                            if (message.payload.patch && typeof message.payload.patch === 'object') {
                                newSettings = { ...currentSettings, ...message.payload.patch };
                            } else {
                                const { key, value } = message.payload;
                                newSettings = { ...currentSettings, [key]: value };
                            }
                            await this.context.workspaceState.update('evolutionMapSettings', newSettings);
                            break;
                        }
                        case 'evolutionMap:performSearch': {
                            const query = message.payload.query;
                            if (query) {
                                const results = await this.historyService.performSearch(query);
                                panel.webview.postMessage({
                                    command: 'receiveSearchResults',
                                    payload: { query, results }
                                });
                            }
                            break;
                        }
                        case 'evolutionMap:getElementHistory': {
                            const { filePath, entitySignature, entityLabel, occurrenceIndex } = message.payload;
                            console.log(`[EvolutionMapManager] Request history. Label: "${entityLabel}", Sig: "${entitySignature}", Index: ${occurrenceIndex}`);
                            const identifier = entityLabel || entitySignature;

                            if (filePath && identifier) {
                                try {
                                    const versions = await this.historyService.getElementHistory(filePath, identifier, occurrenceIndex || 0);

                                    console.log(`[EvolutionMapManager] Found ${versions.length} versions for "${identifier}"`);

                                    panel.webview.postMessage({
                                        command: 'receiveElementHistory',
                                        payload: { versions, entitySignature, filePath }
                                    });
                                } catch (e) {
                                    console.error(`[EvolutionMapManager] Error getting history:`, e);
                                    vscode.window.showErrorMessage(`Failed to get history: ${e}`);
                                }
                            } else {
                                console.error(`[EvolutionMapManager] Missing identifier. File: ${filePath}, Label: ${entityLabel}`);
                            }
                            break;
                        }
                        case 'chronex:evolutionMap.openFileAtLine': {
                            if (!message.payload) { break; }
                            const { filePath, lineNumber, episodeIndex } = message.payload;
                            if (typeof filePath !== 'string' || typeof lineNumber !== 'number' || typeof episodeIndex !== 'number') { break; }

                            try {
                                const currentEpisodes = await this.historyService.getWorkEpisodes();
                                const episode = currentEpisodes[episodeIndex];
                                if (!episode) {
                                    vscode.window.showErrorMessage('Could not find the specified episode for file navigation.');
                                    break;
                                }
                                const endTime = episode.endTime;
                                const trackId = episode.files[0]?.trackId;
                                if (!trackId) {
                                    vscode.window.showErrorMessage('Could not determine trackId for the episode.');
                                    break;
                                }

                                const normalizedPath = filePath.replace(/\\/g, '/');
                                const query = new URLSearchParams({
                                    trackId: trackId,
                                    relativePath: filePath,
                                    timestamp: endTime.toString()
                                }).toString();

                                const readonlyUri = vscode.Uri.from({
                                    scheme: 'chronex',
                                    path: normalizedPath,
                                    query: query,
                                });

                                const line = Math.max(0, lineNumber - 1);
                                const position = new vscode.Position(line, 0);
                                const selection = new vscode.Selection(position, position);

                                await vscode.window.showTextDocument(readonlyUri, {
                                    viewColumn: vscode.ViewColumn.One,
                                    selection: selection,
                                    preview: false
                                });

                            } catch (error: any) {
                                vscode.window.showErrorMessage(`Failed to open file at line: ${error.message}`);
                                console.error('Error opening file at line from Evolution Map:', error);
                            }
                            break;
                        }
                        case 'evolutionMap:computeDiff': {
                            // console.log('[EvolutionMap] Received computeDiff request.');
                            const { contentBefore, contentAfter, requestId } = message.payload;
                            // console.log(`[EvolutionMap] Request #${requestId}. Before length: ${contentBefore?.length}, After length: ${contentAfter?.length}`);
                            try {
                                const patchLines = CdiffService.createPatch(contentBefore || '', contentAfter || '', CdiffOptions);
                                // console.log(`[EvolutionMap] Patch generated successfully. Lines count: ${patchLines.length}`);
                                // console.log(`[EvolutionMap] Patch sample:`, patchLines.slice(0, 3));
                                panel.webview.postMessage({
                                    command: 'receiveDiffResult',
                                    payload: { requestId, patchLines }
                                });
                            } catch (error: any) {
                                console.error('[EvolutionMap] Diff generation failed:', error);
                                panel.webview.postMessage({
                                    command: 'receiveDiffResult',
                                    payload: { requestId, error: error.message || 'Diff calculation failed' }
                                });
                            }
                            break;
                        }
                        case 'evolutionMap:getCheckpointDetails': {
                            if (message.payload?.checkpointId) {
                                const checkpoint = await this.historyService.getCheckpointDetails(message.payload.checkpointId);
                                panel.webview.postMessage({
                                    command: 'receiveCheckpointDetails',
                                    payload: { checkpoint }
                                });
                            }
                            break;
                        }
                        case 'evolutionMap:openAttachmentFolder': {
                            if (message.payload?.checkpointId) {
                                this.openAttachmentFolder(message.payload.checkpointId);
                            }
                            break;
                        }
                        case 'chronex:evolutionMap.openFile':
                        case 'chronex:evolutionMap.showHistory':
                            if (message.payload) {
                                vscode.commands.executeCommand(message.command, message.payload);
                            }
                            break;
                    }
                },
                undefined,
                this.context.subscriptions
            );



        } catch (error: any) {
            vscode.window.showErrorMessage(`Failed to show evolution map: ${error.message}`);
            console.error('Error in showEvolutionMap:', error);
        }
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
            vscode.window.showWarningMessage(`Attachments folder for this checkpoint does not exist. It might be empty.`);
        }
    }

    private getEvolutionMapWebviewContent(
        panel: vscode.WebviewPanel,
        episodes: IWorkEpisode[],
        mapNodes: IEvolutionMapNode[],
        settings: any,
        activeTrackId: string | null,
        activeTrackLineageIds: string[],
        mainstreamTrackId: string | null = null,
        mainstreamLineageIds: string[] = [],
        mainstreamPath: Array<{ id: string; name: string }> = [],
        isLoading: boolean = false
    ): string {
        const nonce = getNonce();
        const escapeForScriptTemplate = (val: any): string =>
            JSON.stringify(val)
                .replace(/\\/g, '\\\\')
                .replace(/`/g, '\\`')
                .replace(/\$/g, '\\$')
                .replace(/</g, '\\u003c')
                .replace(/>/g, '\\u003e');
        const escapeForScriptLiteral = (val: any): string =>
            JSON.stringify(val)
                .replace(/</g, '\\u003c')
                .replace(/>/g, '\\u003e');
        const episodesJson = escapeForScriptTemplate(episodes);
        const mapNodesJson = escapeForScriptTemplate(mapNodes);
        const activeTrackIdJson = escapeForScriptLiteral(activeTrackId);
        const activeTrackLineageIdsJson = escapeForScriptLiteral(activeTrackLineageIds);
        const mainstreamTrackIdJson = escapeForScriptLiteral(mainstreamTrackId);
        const mainstreamLineageIdsJson = escapeForScriptLiteral(mainstreamLineageIds);
        const mainstreamPathJson = escapeForScriptTemplate(mainstreamPath);
        const evoIconUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'evo.svg'));
        const panZoomUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'panzoom.min.js'));
        const highlightJsUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'highlight.min.js'));
        const stylesDirUri = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'styles');
        const stylesDir = stylesDirUri.fsPath;

        let availableThemes: string[] = [];
        const themeUris: { [key: string]: string } = {};

        try {
            if (fs.existsSync(stylesDir)) {
                const files = fs.readdirSync(stylesDir);
                files.forEach(file => {
                    if (file.endsWith('.css')) {
                        const themeName = path.basename(file, '.css');
                        availableThemes.push(themeName);
                        const uri = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'styles', file));
                        themeUris[themeName] = uri.toString();
                    }
                });
            }
        } catch (e) {
            console.error('Error reading styles directory:', e);
            availableThemes = ['monokai'];
            themeUris['monokai'] = panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'monokai-sublime.css')).toString();
        }
        availableThemes.sort();
        const currentSyntaxTheme = settings.syntaxTheme || 'monokai';
        const activeThemeName = themeUris[currentSyntaxTheme] ? currentSyntaxTheme : availableThemes[0];
        const activeThemeUri = themeUris[activeThemeName];
        const settingsJson = escapeForScriptTemplate(settings || {});
        const themeUrisJson = escapeForScriptTemplate(themeUris);
        const availableThemesJson = escapeForScriptTemplate(availableThemes);
        const activeThemeNameJson = escapeForScriptLiteral(activeThemeName || '');
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const i18n = {
            evolutionMap: vscode.l10n.t("Evolution Map"),
            searchEvolution: vscode.l10n.t("Search evolution..."),
            supportChronex: vscode.l10n.t("Support Chronex"),
            refreshData: vscode.l10n.t("Refresh Data"),
            functionalSettings: vscode.l10n.t("Functional Settings"),
            initialEpisodePosition: vscode.l10n.t("Initial Episode Position"),
            resumeLastViewed: vscode.l10n.t("Resume Last Viewed"),
            startFromFirst: vscode.l10n.t("Start from First"),
            startFromLast: vscode.l10n.t("Start from Last"),
            defocusBehavior: vscode.l10n.t("Defocus Behavior (from Elements List)"),
            keepAsPreview: vscode.l10n.t("Keep as Preview"),
            returnToHeaderOnly: vscode.l10n.t("Return to Header Only"),
            autoDisplayContent: vscode.l10n.t("Auto-Display Content"),
            showForAddedFiles: vscode.l10n.t("Show for Added Files"),
            showForModifiedFiles: vscode.l10n.t("Show for Modified Files"),
            titleOnlyClickAction: vscode.l10n.t("Title-Only Click Action"),
            expandToElements: vscode.l10n.t("Expand to Elements List"),
            expandToPreview: vscode.l10n.t("Expand to Preview"),
            expandToFull: vscode.l10n.t("Expand to Full Content"),
            globalSettings: vscode.l10n.t("Global Settings"),
            syntaxTheme: vscode.l10n.t("Syntax Highlight Theme"),
            displayMode: vscode.l10n.t("Display Mode"),
            titleOnly: vscode.l10n.t("Title Only"),
            elementsList: vscode.l10n.t("Elements List"),
            preview: vscode.l10n.t("Preview"),
            fullContent: vscode.l10n.t("Full Content"),
            inheritFromFolder: vscode.l10n.t("Inherit from Folder"),
            inheritFromGlobal: vscode.l10n.t("Inherit from Global"),
            fileSortingGlobal: vscode.l10n.t("File Sorting (Global)"),
            byTimeAdded: vscode.l10n.t("By Time Added"),
            byTimeModified: vscode.l10n.t("By Time Modified"),
            byName: vscode.l10n.t("By Name"),
            elementsSorting: vscode.l10n.t("Elements Sorting (Inside File)"),
            byPositionDefault: vscode.l10n.t("By Position (Default)"),
            byStatusLastChanged: vscode.l10n.t("By Status (Last Changed)"),
            groupByType: vscode.l10n.t("Group by Type"),
            prevEvent: vscode.l10n.t("Previous Event"),
            nextEvent: vscode.l10n.t("Next Event"),
            toggleNavigator: vscode.l10n.t("Toggle Navigator"),
            toggleDetails: vscode.l10n.t("Toggle Details"),
            episodeDetails: vscode.l10n.t("Episode Details"),
            resetView: vscode.l10n.t("Reset View"),
            fitToScreen: vscode.l10n.t("Fit All to Screen"),
            zoomIn: vscode.l10n.t("Zoom In"),
            zoomOut: vscode.l10n.t("Zoom Out"),
            collapseAllFolders: vscode.l10n.t("Collapse Folders"),
            expandAllFolders: vscode.l10n.t("Expand Folders"),
            toggleFolderCollapse: vscode.l10n.t("Collapse / Expand Folder"),
            filesShort: vscode.l10n.t("files"),
            changedShort: vscode.l10n.t("changed"),
            loadingEpisodeReplay: vscode.l10n.t("Replaying history"),
            loadingEpisodeParse: vscode.l10n.t("Parsing files"),
            loadingEpisodeEnrich: vscode.l10n.t("Analyzing elements"),
            flowOverlay: vscode.l10n.t("Overlay"),
            flowIsolate: vscode.l10n.t("Isolate Flow"),
            flowBoth: vscode.l10n.t("Both"),
            flowCallers: vscode.l10n.t("Callers"),
            flowCallees: vscode.l10n.t("Callees"),
            flowDepth1: vscode.l10n.t("1 hop"),
            flowDepth2: vscode.l10n.t("2 hops"),
            flowDepthChain: vscode.l10n.t("Chain"),
            flowBack: vscode.l10n.t("Back"),
            flowClear: vscode.l10n.t("Exit Flow"),
            flowTargetCol: vscode.l10n.t("Focus Target"),
            flowNoCallers: vscode.l10n.t("No callers in this episode"),
            flowNoCallees: vscode.l10n.t("No outgoing calls in this episode"),
            elementDetails: vscode.l10n.t("Element Details"),
            elementActions: vscode.l10n.t("Element Actions"),
            copyContent: vscode.l10n.t("Copy Content"),
            openAtElement: vscode.l10n.t("Open at Element"),
            collectVersions: vscode.l10n.t("Collect Versions"),
            focusRelated: vscode.l10n.t("Focus Related Elements"),
            fileActions: vscode.l10n.t("File Actions"),
            openInEditor: vscode.l10n.t("Open in Editor"),
            openToSide: vscode.l10n.t("Open to the Side"),
            showFileHistory: vscode.l10n.t("Show File History"),
            filterElements: vscode.l10n.t("Filter Elements"),
            showElements: vscode.l10n.t("Show Elements"),
            cardSettings: vscode.l10n.t("Card Settings"),
            folderSettings: vscode.l10n.t("Folder Settings"),
            projectRoot: vscode.l10n.t("Project Root"),
            sorting: vscode.l10n.t("Sorting"),
            centerOnFile: vscode.l10n.t("Center on File"),
            actions: vscode.l10n.t("Actions"),
            noFilesChangedInEpisode: vscode.l10n.t("No files changed in this episode"),
            noHistoryAvailable: vscode.l10n.t("No evolution history available."),
            noActiveTrack: vscode.l10n.t("No active track"),
            loadingDiff: vscode.l10n.t("Loading diff..."),
            errorLoadingDiff: vscode.l10n.t("Error loading diff"),
            noRecordedHistory: vscode.l10n.t("No recorded history for this element."),
            showChanges: vscode.l10n.t("Show Changes"),
            diffNoChanges: vscode.l10n.t("No differences"),
            filesModeChanges: vscode.l10n.t("Changes only"),
            filesModeAll: vscode.l10n.t("All files"),
            filesModeTooltip: vscode.l10n.t("Episode file view: changed/added/deleted files only, or all files"),
            legendRmbDrag: vscode.l10n.t("RMB Drag"),
            legendMoveCanvas: vscode.l10n.t("Move View"),
            legendScroll: vscode.l10n.t("Scroll"),
            legendZoom: vscode.l10n.t("Canvas Zoom"),
            legendAltScroll: vscode.l10n.t("Alt + Scroll"),
            legendScrollDiff: vscode.l10n.t("Scroll open diff"),
            navDragKey: vscode.l10n.t("Drag"),
            navDragDesc: vscode.l10n.t("Pan timeline"),
            navScrollKey: vscode.l10n.t("Scroll"),
            navScrollDesc: vscode.l10n.t("Scroll timeline"),
            navZoomKey: vscode.l10n.t("Ctrl + Scroll"),
            navZoomDesc: vscode.l10n.t("Zoom timeline"),
            navCenterActive: vscode.l10n.t("Center on active node"),
            navZoomIn: vscode.l10n.t("Zoom in timeline"),
            navZoomOut: vscode.l10n.t("Zoom out timeline"),
            navResetZoom: vscode.l10n.t("Reset timeline zoom"),
            track: vscode.l10n.t("Track"),
            period: vscode.l10n.t("Period"),
            event: vscode.l10n.t("Event"),
            time: vscode.l10n.t("Time"),
            episodeWord: vscode.l10n.t("Episode"),
            badgeAdded: vscode.l10n.t("added"),
            badgeModified: vscode.l10n.t("modified"),
            badgeDeleted: vscode.l10n.t("deleted"),
            badgeRenamed: vscode.l10n.t("renamed"),
            badgeRestored: vscode.l10n.t("restored"),
            badgeUnchanged: vscode.l10n.t("unchanged"),
            attachments: vscode.l10n.t("Attachments"),
            openAttachmentsFolder: vscode.l10n.t("Open Attachments Folder"),
            noAttachments: vscode.l10n.t("No attachments."),
            checkpoint: vscode.l10n.t("Checkpoint"),
            createdAt: vscode.l10n.t("Created at"),
            comment: vscode.l10n.t("Comment"),
            noComment: vscode.l10n.t("No comment."),
            history: vscode.l10n.t("History"),
            unknownTrack: vscode.l10n.t("Unknown Track"),
            welcomeTitle: vscode.l10n.t("Welcome to the Evolution Map"),
            welcomeSubtitle: vscode.l10n.t("At this starting point, the track has just been created and no files have been added yet. Select a work episode on the navigation timeline on the left to view files and their changes on the canvas."),
            welcomeColorsTitle: vscode.l10n.t("Canvas Color Coding"),
            welcomeAddedTitle: vscode.l10n.t("Green Border — Added"),
            welcomeAddedDesc: vscode.l10n.t("Files and code elements created specifically in the currently selected episode."),
            welcomeModifiedTitle: vscode.l10n.t("Orange Border — Modified"),
            welcomeModifiedDesc: vscode.l10n.t("Files and elements edited in this episode. The diff icon opens a line-by-line comparison."),
            welcomeDeletedTitle: vscode.l10n.t("Red Border — Deleted"),
            welcomeDeletedDesc: vscode.l10n.t("Files and struck-through elements removed in the selected episode."),
            welcomeUnchangedTitle: vscode.l10n.t("Neutral Border — Unchanged"),
            welcomeUnchangedDesc: vscode.l10n.t("Files and elements added in previous episodes that were not modified in the current step."),
            welcomeFeaturesTitle: vscode.l10n.t("Canvas Features & Controls"),
            welcomeNavTitle: vscode.l10n.t("Timeline Navigator"),
            welcomeNavDesc: vscode.l10n.t("Switch between track starts, work episodes, and checkpoints across time."),
            welcomeModesTitle: vscode.l10n.t("Display Mode Hierarchy"),
            welcomeModesDesc: vscode.l10n.t("Control card detail levels (Title Only, Elements List, Preview, Full Content) across three levels: Global → Folder → File."),
            welcomeFocusTitle: vscode.l10n.t("Focus on Related Elements"),
            welcomeFocusDesc: vscode.l10n.t("Click the target icon ◎ on an element to highlight all related calls and imports on the canvas (active focus is highlighted in yellow)."),
            welcomeHistoryTitle: vscode.l10n.t("Filters & Version History"),
            welcomeHistoryDesc: vscode.l10n.t("Filter element types inside cards and collect the full modification history of any function or class via the ⋮ menu."),
            goToFirstEpisode: vscode.l10n.t("Go to First Episode"),
            mainstreamLabel: vscode.l10n.t("Mainstream"),
            mainstreamTooltip: vscode.l10n.t("Path from root to current Mainstream branch (editable in Chronicle Explorer)"),
            filterNames: {
                imports: vscode.l10n.t("Imports"),
                classes: vscode.l10n.t("Classes"),
                functions: vscode.l10n.t("Functions"),
                variables: vscode.l10n.t("Variables"),
                comments: vscode.l10n.t("Comments"),
                logs: vscode.l10n.t("Logs"),
                markdown_headers: vscode.l10n.t("Markdown Headers")
            }
        };
        return `
        <!DOCTYPE HTML>
        <html>
        <head>
            <meta charset="UTF-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${panel.webview.cspSource}; script-src 'nonce-${nonce}' ${panel.webview.cspSource}; img-src ${panel.webview.cspSource} data:; font-src ${panel.webview.cspSource} data:;">
            <title>Evolution Map</title>
            <script nonce="${nonce}" src="${panZoomUri}"></script>
            <link nonce="${nonce}" id="highlight-theme-link" rel="stylesheet" href="${activeThemeUri}">
            <script nonce="${nonce}" src="${highlightJsUri}"></script>
            <style>
                :root {
                    --navigator-width: 320px;
                    --navigator-collapsed-width: 80px;
                    --track-line-color-1: var(--vscode-charts-blue);
                    --track-line-color-2: var(--vscode-charts-green);
                    --track-line-color-3: var(--vscode-charts-yellow);
                    --track-line-color-4: var(--vscode-charts-orange);
                    --track-line-color-5: var(--vscode-charts-red);
                    --track-line-color-6: var(--vscode-charts-purple);
                }
                *, *::before, *::after {
                    box-sizing: border-box;
                }

                body, html {
                    font-family: var(--vscode-font-family);
                    color: var(--vscode-editor-foreground);
                    background-color: var(--vscode-editor-background);
                    width: 100vw;
                    height: 100vh;
                    margin: 0; padding: 0;
                    overflow: hidden;
                    position: fixed;
                    top: 0;
                    left: 0;
                    display: flex;
                    flex-direction: column;
                }
                
                #header {
                    padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); flex-shrink: 0;
                    background-color: var(--vscode-side-bar-background); display: flex; align-items: center;
                    gap: 20px; height: 50px; box-sizing: border-box; width: 100%;
                    position: relative; z-index: 1000;
                }
                #header .search-input {
                    width: 250px;
                    margin-left: auto;
                }
                .header-title { font-size: 16px; font-weight: 300; display: flex; align-items: center; gap: 8px; }
                .episode-info-container { flex: 1; display: flex; align-items: center; justify-content: center; text-align: center; }
                .episode-info { min-width: 220px; font-size: 13px; }
                #episode-time { font-size: 11px; color: var(--vscode-description-foreground); margin-top: 2px; }                
                #main-container { display: flex; flex-grow: 1; height: calc(100% - 50px); overflow: hidden; }
                #navigator-panel {
                    position: relative; 
                    width: var(--navigator-width, 320px);
                    height: 100%;
                    background-color: var(--vscode-side-bar-background);
                    border-right: 1px solid var(--vscode-panel-border);
                    display: flex;
                    flex-direction: column;
                    flex-shrink: 0;
                    transition: width 0.2s ease-in-out;                    
                }
                #navigator-panel.collapsed { width: var(--navigator-collapsed-width); }
                #navigator-header {
                    padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border);
                    flex-shrink: 0; display: flex; align-items: center; justify-content: center; gap: 8px;
                }
                .search-input {
                    width: 100%; background-color: var(--vscode-input-background); border: 1px solid var(--vscode-input-border);
                    color: var(--vscode-input-foreground); padding: 4px 8px; border-radius: 4px;
                    display: block;
                }
                #navigator-panel.collapsed #navigator-header {
                    justify-content: center;
                }
                #mainstream-path-bar {
                    padding: 6px 10px;
                    border-bottom: 1px solid var(--vscode-panel-border);
                    background: rgba(255, 215, 0, 0.06);
                    font-size: 11px;
                    display: flex;
                    flex-wrap: wrap;
                    align-items: center;
                    gap: 4px;
                    flex-shrink: 0;
                }
                #navigator-panel.collapsed #mainstream-path-bar {
                    display: none;
                }
                .mainstream-bar-title {
                    color: #ffd700;
                    font-weight: 600;
                    margin-right: 4px;
                    white-space: nowrap;
                }
                .mainstream-step {
                    background: rgba(255, 215, 0, 0.14);
                    color: var(--vscode-editor-foreground);
                    border: 1px solid rgba(255, 215, 0, 0.35);
                    border-radius: 3px;
                    padding: 1px 5px;
                    cursor: pointer;
                    font-size: 11px;
                    transition: background 0.15s ease;
                }
                .mainstream-step:hover {
                    background: rgba(255, 215, 0, 0.28);
                }
                .mainstream-step.head {
                    background: rgba(255, 215, 0, 0.25);
                    border-color: #ffd700;
                    font-weight: 600;
                }
                .mainstream-arrow {
                    color: var(--vscode-description-foreground);
                    font-size: 10px;
                }
                .metro-node.mainstream-head .node-icon {
                    box-shadow: 0 0 0 2px #ffd700;
                }
                .metro-node.mainstream-path .node-label {
                    color: #ffd700;
                    font-weight: 500;
                }
                .nav-buttons { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; }
                .nav-btn {
                    background: none; border: 1px solid transparent; color: var(--vscode-foreground); cursor: pointer;
                    padding: 4px; border-radius: 4px; display: flex; align-items: center; justify-content: center;
                    font-size: 12px; min-width: 24px; height: 24px;
                }
                .nav-btn:hover { background-color: var(--vscode-toolbar-hoverBackground); }
                .nav-zoom-group {
                    display: inline-flex;
                    align-items: center;
                    gap: 1px;
                    margin-left: auto;
                }
                .nav-zoom-percent {
                    font-size: 10.5px;
                    color: var(--vscode-descriptionForeground);
                    min-width: 34px;
                    text-align: center;
                    cursor: pointer;
                    user-select: none;
                    padding: 2px 3px;
                    border-radius: 3px;
                }
                .nav-zoom-percent:hover {
                    background-color: var(--vscode-toolbar-hoverBackground);
                    color: var(--vscode-editor-foreground);
                }
                #navigator-panel.collapsed .nav-buttons { 
                    flex-direction: column; 
                }
                #navigator-panel.collapsed .nav-zoom-group,
                #navigator-panel.collapsed #navigator-legend {
                    display: none;
                }
                
                #navigator-content {
                    flex: 1 1 0%;
                    min-height: 60px;
                    overflow: hidden;
                    position: relative;
                    cursor: grab;
                    user-select: none;
                }
                #navigator-content.nav-panning {
                    cursor: grabbing;
                }
                #navigator-legend {
                    flex-shrink: 0;
                    padding: 5px 10px;
                    border-top: 1px solid var(--vscode-panel-border);
                    background: var(--vscode-editorWidget-background, rgba(37, 37, 38, 0.7));
                    font-size: 10.5px;
                    line-height: 1.4;
                    display: flex;
                    flex-direction: column;
                    gap: 2px;
                    user-select: none;
                }
                .nav-legend-row {
                    display: flex;
                    justify-content: space-between;
                    gap: 8px;
                }
                .nav-legend-key {
                    color: var(--vscode-textPreformat-foreground, #ce9178);
                    white-space: nowrap;
                }
                .nav-legend-desc {
                    color: var(--vscode-descriptionForeground, #cccccc);
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                
                #navigator-resizer {
                    width: 5px;
                    height: 100%;
                    cursor: col-resize;
                    position: absolute;
                    top: 0;
                    right: -2px;
                    z-index: 100;
                }

                #metro-map-container {
                    position: absolute;
                    top: 0;
                    left: 0;
                    min-width: 100%;
                    box-sizing: border-box;
                    transform-origin: 0 0;
                    will-change: transform;
                }
                #metro-map-container.nav-smooth {
                    transition: transform 0.2s ease-out;
                }
                .track-line-container {
                    position: absolute;
                    top: 0;
                    height: 100%;
                    width: 2px;
                }

                .track-line {
                    display: flex; flex-direction: column; align-items: center;
                    position: relative; flex-shrink: 0;
                }
                .track-line::before {
                    content: ''; position: absolute; top: 0; left: 7px;
                    width: 2px; height: 100%; background-color: var(--track-color, #888); z-index: -1;
                }

                .track-line-container {
                    position: absolute;
                    width: 2px;
                    border-left: 2px solid var(--track-color, #888);
                }

                .track-branch-line {
                    position: absolute;
                    height: 2px;
                    background-color: var(--track-color, #888);
                    z-index: 0;
                }
                .metro-node {
                    position: absolute;
                    cursor: pointer;
                    display: flex;
                    align-items: center;
                    transform: translateY(-50%);
                }
                .node-icon {
                    width: 12px;
                    height: 12px;
                    border-radius: 50%;
                    background-color: var(--track-color, #888);
                    border: 2px solid var(--vscode-side-bar-background);
                    flex-shrink: 0;
                    z-index: 1;
                    transition: transform 0.2s ease, box-shadow 0.2s ease;
                    margin-left: -5px;
                }
                .metro-node.CHECKPOINT .node-icon {
                    border-radius: 3px;
                    transform: rotate(45deg) translateX(2px);
                    background-color: var(--vscode-charts-orange);
                }
                .metro-node.active .node-icon {
                    transform: scale(1.5);
                    box-shadow: 0 0 0 2px var(--vscode-focusBorder);
                }
                .metro-node.active.CHECKPOINT .node-icon {
                    transform: scale(1.5) rotate(45deg);
                }
                .node-label {
                    font-size: 13px;
                    margin-left: 8px;
                    white-space: nowrap;
                    background: var(--vscode-side-bar-background);
                    padding: 2px 5px;
                    border-radius: 3px;
                }
                #navigator-panel.collapsed .node-label { display: none; }                
                #main-content-panel { flex-grow: 1; display: flex; flex-direction: column; min-width: 0; position: relative; }
                #main-canvas-container { flex-grow: 1; position: relative; overflow: hidden; width: 100%; height: 100%; }
                #main-canvas { position: absolute; top: 0; left: 0; min-width: 100%; min-height: 100%; width: 100%; height: 100%; }
                .canvas-layer { position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: none; }
                .canvas-layer.active { display: block; will-change: transform; }
                .episode-loading-overlay {
                    position: absolute;
                    inset: 0;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    background: rgba(15, 17, 21, 0.45);
                    pointer-events: none;
                    z-index: 600;
                }
                .episode-loading-overlay.hidden {
                    display: none;
                }
                .episode-loading-card {
                    background: var(--vscode-editorWidget-background, #252526);
                    border: 1px solid var(--vscode-panel-border, #3c3c3c);
                    border-radius: 10px;
                    padding: 22px 28px;
                    min-width: 280px;
                    max-width: 380px;
                    text-align: center;
                    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45);
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    gap: 10px;
                }
                .episode-loading-spinner {
                    width: 26px;
                    height: 26px;
                    border: 3px solid rgba(128, 128, 128, 0.25);
                    border-top-color: var(--vscode-progressBar-background, #0e70c0);
                    border-radius: 50%;
                    animation: evo-spin 0.85s linear infinite;
                }
                .episode-loading-stage {
                    font-size: 13px;
                    font-weight: 500;
                    color: var(--vscode-editor-foreground);
                }
                .episode-loading-bar-wrap {
                    width: 100%;
                    height: 5px;
                    background: rgba(128, 128, 128, 0.2);
                    border-radius: 3px;
                    overflow: hidden;
                }
                .episode-loading-bar {
                    height: 100%;
                    width: 12%;
                    background: var(--vscode-progressBar-background, #0e70c0);
                    border-radius: 3px;
                    transition: width 0.2s ease;
                }
                .episode-loading-meta {
                    font-size: 11px;
                    color: var(--vscode-descriptionForeground);
                }                
                .file-group { position: absolute; border: 1px solid var(--vscode-panel-border); border-radius: 3px; background-color: var(--vscode-side-bar-background); width: 350px !important; box-shadow: 0 2px 8px rgba(0,0,0,0.3); transition: border-color 0.3s ease; }
                .file-group:hover { border-color: var(--vscode-focus-border); }
                .file-group.modified { border-color: #e3b341; } .file-group.added { border-color: #3fb950; } .file-group.deleted { border-color: #f85149; } .file-group.restored  { border-color: #ffffff; } 
                .file-group.restored { border-color: var(--vscode-charts-blue); }
                .change-badge.restored { background: #1f6feb; color: #ffffff; }
                .change-badge.renamed { background: #843fb9; color: #ffffff; }                
                .file-group.display-title-only .entities-container { display: none; }
                .file-header { display: flex; justify-content: space-between; align-items: center; font-weight: normal; padding: 8px 12px; border-bottom: 1px solid var(--vscode-panel-border); }
                .file-title { color: var(--vscode-editor-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 150px; flex-shrink: 0; }
                .change-badge { flex-shrink: 0; font-size: 12px; padding: 2px 6px; border-radius: 10px; margin: 0 8px;  font-weight: normal; flex-shrink: 0; }
                .change-badge.modified { background: #9e6a03; color: #ffffff; } .change-badge.added { background: #2ea043; color: #ffffff; } .change-badge.deleted { background: #da3633; color: #ff8182; } .change-badge.last-modified { background: #1f6feb; color: #c8e1ff;} .change-badge.restored { background: #ffffff; color: #000000; }
                .file-date { font-size: 11px; color: var(--vscode-description-foreground); margin-top: 2px; opacity: 0.8; }
                .entities-container { padding: 5px 12px; position: relative; }
                .entity-item { padding: 4px 0; margin: 0; border-bottom: 1px solid var(--vscode-panel-border); position: relative; }
                .entity-item:last-child { border-bottom: none; padding-bottom: 0; }
                .entity-item.modified { border: 1px solid #e3b341; border-radius: 3px; margin: 2px 0; padding: 2px 4px; }
                .entity-item.added { border: 1px solid #3fb950; border-radius: 3px; margin: 2px 0; padding: 2px 4px; }
                .entity-item.deleted .entity-header { text-decoration: line-through;}
                #main-canvas.neutral-view .file-group { border-color: var(--vscode-panel-border) !important; }
                #main-canvas.neutral-view .change-badge { display: none !important; }
                #main-canvas.neutral-view .entity-item { border: none !important; border-bottom: 1px solid var(--vscode-panel-border) !important; margin: 0 !important; padding: 4px 0 !important; }
                #main-canvas.neutral-view .entity-item:last-child { border-bottom: none !important; }
                #main-canvas.neutral-view .entity-diff-btn { display: none !important; }
                .entity-header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 4px; padding: 2px; background-color: var(--vscode-menu-background); min-width: 0; }
                .entity-label { font-weight: 400; font-size: 13px; color: var(--vscode-editor-foreground); display: flex; align-items: center; }
                .entity-type { font-size: 11px; color: var(--vscode-description-foreground); margin-left: 8px; }
                .entity-content { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre-wrap; word-break: break-all; border-radius: 3px; max-height: 250px; overflow-y: auto; cursor: text; padding: 0; background-color: transparent; }
                .entity-diff-btn { margin-left: 8px; cursor: pointer; }
                .entity-label-container { 
                    font-weight: 400; 
                    font-size: 13px; 
                    color: var(--vscode-editor-foreground); 
                    display: flex; 
                    align-items: center; 
                    min-width: 0;
                    flex: 1;
                    margin-right: 8px;
                }
                .entity-name-text {
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    direction: rtl;
                    text-align: left;
                    unicode-bidi: plaintext;
                    min-width: 0;
                    flex: 1;
                }
                .entity-meta-group {
                    display: flex;
                    align-items: center;
                    gap: 4px;
                    flex-shrink: 0;
                }
                .original-content-container pre{
                    background-color: transparent;
                    padding: 0;
                    margin: 0;
                }

                .hljs {
                    padding: 8px;
                    background-color: transparent;
                }

                pre { margin: 0; padding: 0;}
                
                .diff-view { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre; overflow: auto; max-height: 250px; border-radius: 3px; padding: 8px; }

                .diff-line { display: block; } .diff-add { background-color: rgba(63, 185, 80, 0.2); } .diff-remove { background-color: rgba(248, 81, 73, 0.2); }
                .entity-content > code.hljs { padding: 8px; border-radius: 3px; }
                .entity-item { transition: box-shadow 0.15s ease-in-out; }
                .entity-item.focused {
                    width: 720px !important;
                    max-width: none !important;
                    position: relative;
                    padding: 8px 10px !important;
                    box-shadow: 0 12px 36px rgba(0,0,0,0.68);
                    z-index: 1030;
                    border: 1.5px solid var(--vscode-focusBorder, #58a6ff) !important;
                    border-radius: 6px;
                    background-color: var(--vscode-editor-background, #1e1e1e) !important;
                }
                .entity-item.focused .entity-content {
                    max-height: 70vh;
                    overflow: auto;
                    white-space: pre;
                    word-break: normal;
                    overflow-wrap: normal;
                }
                .folder-container:has(.entity-item.focused),
                .file-group:has(.entity-item.focused),
                .flow-isolate-card:has(.entity-item.focused),
                .flow-column:has(.entity-item.focused) {
                    z-index: 1025 !important;
                }
                .zoom-controls {
                    position: absolute;
                    bottom: 20px;
                    right: 20px;
                    display: flex;
                    align-items: center;
                    gap: 4px;
                    padding: 4px;
                    background: var(--vscode-editorWidget-background, #252526);
                    border: 1px solid var(--vscode-panel-border, #30363d);
                    border-radius: 8px;
                    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.4);
                    z-index: 1000;
                }
                .zoom-percent {
                    min-width: 44px;
                    text-align: center;
                    font-size: 11px;
                    font-weight: 600;
                    color: var(--vscode-editor-foreground);
                    user-select: none;
                    padding: 0 4px;
                }
                #info-panel {
                    position: absolute;
                    top: 10px;
                    right: 12px;
                    z-index: 900;
                    background: var(--vscode-editorWidget-background, #252526);
                    border: 1px solid var(--vscode-editorWidget-border, #454545);
                    padding: 6px 10px;
                    border-radius: 3px;
                    font-size: 11px;
                    line-height: 1.45;
                    pointer-events: none;
                    box-shadow: 0 2px 6px rgba(0,0,0,0.35);
                }
                .info-row { display: flex; justify-content: space-between; margin-bottom: 2px; }
                .info-row:last-child { margin-bottom: 0; }
                .info-key { font-weight: normal; margin-right: 14px; color: var(--vscode-textPreformat-foreground, #ce9178); white-space: nowrap; }
                .info-desc { color: var(--vscode-descriptionForeground, #cccccc); white-space: nowrap; }
                .zoom-btn { width: 32px; height: 32px; border: 1px solid #30363d; border-radius: 4px; background: var(--vscode-editor-background); color: #c9d1d9; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 16px; }
                .settings-menu-container { position: relative; } .menu-icon { cursor: pointer; padding: 4px; border-radius: 4px; display: flex; align-items: center; gap: 4px; }
                .menu-icon-label { font-size: 11px; white-space: nowrap; }
                .menu-icon:hover { background-color: #30363d; }
                .header-toggle-btn {
                    background: var(--vscode-button-secondaryBackground, #3a3d41);
                    color: var(--vscode-button-secondaryForeground, #e6edf3);
                    border: 1px solid var(--vscode-panel-border, #484f58);
                    border-radius: 4px;
                    padding: 4px 10px;
                    font-size: 11.5px;
                    font-family: inherit;
                    font-weight: 500;
                    cursor: pointer;
                    white-space: nowrap;
                    line-height: 1.3;
                    transition: background-color 0.15s ease, border-color 0.15s ease;
                }
                .header-toggle-btn:hover {
                    background: var(--vscode-button-secondaryHoverBackground, #45494e);
                    border-color: var(--vscode-focusBorder, #58a6ff);
                }
                .dropdown-menu { display: none; position: absolute; top: 100%; right: 0; background-color: var(--vscode-menu-background, #252526); border: 1px solid var(--vscode-panel-border); border-radius: 6px; z-index: 1001; min-width: 200px; padding: 5px; box-shadow: 0 8px 24px var(--vscode-widget-shadow); }
                .dropdown-menu.show { display: block; } 
                .menu-item { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; cursor: pointer; font-size: 13px; border-radius: 4px; gap: 8px; user-select: none; box-sizing: border-box; }
                .menu-item .menu-check { opacity: 0; font-size: 13px; font-weight: bold; color: var(--vscode-menu-selectionForeground, #58a6ff); margin-left: auto; pointer-events: none; }
                .menu-item.selected .menu-check, .menu-item.active .menu-check { opacity: 1; }
                .menu-item.selected, .menu-item.active { font-weight: 600; color: var(--vscode-menu-selectionForeground, #58a6ff); }
                .dropdown-menu.visible {
                    display: block !important;
                    animation: fadeIn 0.1s ease-out;
                }
                @keyframes fadeIn {
                    from { opacity: 0; transform: translateY(-5px); }
                    to { opacity: 1; transform: translateY(0); }
                }
                .menu-item:hover { background-color: var(--vscode-list-activeSelectionBackground); color: #fff; }
                .menu-item.disabled {
                    color: var(--vscode-disabledForeground);
                    background-color: transparent !important;
                    cursor: not-allowed;
                    pointer-events: none;
                }
                .menu-separator { height: 1px; background-color: #30363d; margin: 5px 0; }
                .menu-header { padding: 8px 12px; font-size: 11px; font-weight: 300; color: #8b949e; }
                .folder-container {
                    position: absolute;
                    border: 1px dashed #8b949e;
                    border-radius: 12px;
                    background-color: var(--vscode-menu-background, #252526);
                    padding: 20px;
                    padding-top: 25px;
                    box-sizing: border-box;
                    width: max-content;
                    min-width: 390px;
                }
                .folder-container.folder-dragging {
                    transition: none !important;
                    will-change: left, top;
                    z-index: 1010;
                    box-shadow: 0 10px 30px rgba(0,0,0,0.45);
                }
                /* --- Collapsible Class Container (folder-like inside file card) --- */
                .class-container {
                    border: 1px solid rgba(88, 166, 255, 0.35);
                    border-left: 3px solid #58a6ff;
                    border-radius: 6px;
                    background: rgba(88, 166, 255, 0.04);
                    margin: 6px 0;
                    padding: 4px 6px 6px 8px;
                }
                .class-container.added { border-left-color: #3fb950; border-color: rgba(63, 185, 80, 0.45); }
                .class-container.modified { border-left-color: #e3b341; border-color: rgba(227, 179, 65, 0.45); }
                .class-container.deleted { border-left-color: #f85149; border-color: rgba(248, 81, 73, 0.45); }
                .class-container.renamed { border-left-color: #a371f7; border-color: rgba(163, 113, 247, 0.45); }
                .class-header-row {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    padding: 3px 4px;
                    border-radius: 4px;
                    cursor: pointer;
                    user-select: none;
                    background: rgba(88, 166, 255, 0.08);
                }
                .class-header-row:hover {
                    background: rgba(88, 166, 255, 0.16);
                }
                .class-title-text {
                    font-size: 13px;
                    font-weight: 600;
                    color: var(--vscode-editor-foreground);
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    flex: 1;
                    min-width: 0;
                }
                .class-type-pill {
                    font-size: 10px;
                    color: #58a6ff;
                    opacity: 0.85;
                    flex-shrink: 0;
                }
                .class-collapse-btn {
                    background: transparent;
                    border: none;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    cursor: pointer;
                    font-size: 12px;
                    line-height: 1;
                    padding: 2px 5px;
                    border-radius: 4px;
                    flex-shrink: 0;
                }
                .class-collapse-btn:hover {
                    background: rgba(139, 148, 158, 0.22);
                    color: var(--vscode-editor-foreground, #fff);
                }
                .class-count-badge {
                    font-size: 10px;
                    font-weight: 500;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    background: rgba(139, 148, 158, 0.16);
                    padding: 1px 6px;
                    border-radius: 10px;
                    margin-left: 4px;
                    flex-shrink: 0;
                }
                .class-count-badge.has-changes {
                    color: #e3b341;
                    background: rgba(227, 179, 65, 0.18);
                }
                .class-members {
                    margin-top: 4px;
                    padding-left: 8px;
                    border-left: 1px dashed rgba(139, 148, 158, 0.35);
                }
                .class-container.class-collapsed .class-members {
                    display: none;
                }
                .class-collapsed-summary {
                    display: none;
                    font-size: 11px;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    padding: 3px 6px 1px 22px;
                    cursor: pointer;
                }
                .class-container.class-collapsed .class-collapsed-summary {
                    display: block;
                }
                .class-collapsed-summary:hover {
                    color: var(--vscode-editor-foreground);
                }
                .folders-masonry-container { position: relative; width: 100%; }
                .folder-label {
                    position: absolute;
                    top: -12px;
                    left: 16px;
                    color: #c9d1d9;
                    font-size: 12px;
                    font-weight: 600;
                    background-color: var(--vscode-editor-background);
                    padding: 2px 8px 2px 4px;
                    border: 1px solid rgba(139, 148, 158, 0.35);
                    border-radius: 6px;
                    cursor: grab;
                    display: inline-flex;
                    align-items: center;
                    gap: 6px;
                    user-select: none;
                }
                .folder-collapse-btn {
                    background: transparent;
                    border: none;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    cursor: pointer;
                    font-size: 12px;
                    line-height: 1;
                    padding: 2px 4px;
                    border-radius: 4px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                }
                .folder-collapse-btn:hover {
                    background: rgba(139, 148, 158, 0.2);
                    color: var(--vscode-editor-foreground, #ffffff);
                }
                .folder-count-badge {
                    font-size: 10px;
                    font-weight: 500;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    background: rgba(139, 148, 158, 0.16);
                    padding: 1px 6px;
                    border-radius: 10px;
                }
                .folder-count-badge.has-changes {
                    color: #e3b341;
                    background: rgba(227, 179, 65, 0.16);
                }
                .folder-container.folder-collapsed {
                    min-width: 260px;
                    padding: 18px 16px 12px 16px;
                    border-style: solid;
                    border-color: rgba(139, 148, 158, 0.45);
                }
                .folder-collapsed-summary {
                    font-size: 11.5px;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    cursor: pointer;
                    padding-top: 2px;
                }
                .folder-collapsed-summary:hover {
                    color: var(--vscode-editor-foreground);
                }

                /* --- Interactive Call & Dependency Flow UI --- */
                #call-flow-bar {
                    position: absolute;
                    top: 12px;
                    left: 16px;
                    z-index: 1050;
                    box-sizing: border-box;
                    display: flex;
                    align-items: stretch;
                    padding: 6px 15px 6px 10px;
                    background: var(--vscode-editorWidget-background, #1f242c);
                    border: 1px solid #ffc700;
                    border-radius: 8px;
                    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
                    font-size: 12px;
                    user-select: none;
                    cursor: grab;
                }
                #call-flow-bar.dragging { cursor: grabbing; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.65); }
                #call-flow-bar.resizing { cursor: ew-resize; }
                #call-flow-bar.hidden { display: none; }
                .flow-bar-inner {
                    display: flex;
                    flex-wrap: wrap;
                    align-items: center;
                    gap: 6px 8px;
                    width: 100%;
                    min-width: 0;
                }
                .flow-bar-section {
                    display: inline-flex;
                    flex-wrap: nowrap;
                    align-items: center;
                    gap: 6px;
                    flex-shrink: 0;
                }
                .flow-bar-drag-handle {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    color: var(--vscode-descriptionForeground, #8b949e);
                    opacity: 0.65;
                    font-size: 13px;
                    letter-spacing: -2px;
                    padding: 0 3px 0 0;
                    cursor: grab;
                    line-height: 1;
                }
                #call-flow-bar:hover .flow-bar-drag-handle { opacity: 1; color: #ffc700; }
                .flow-bar-resize-handle {
                    position: absolute;
                    top: 0;
                    bottom: 0;
                    cursor: ew-resize;
                    z-index: 2;
                }
                .flow-bar-resize-handle.resize-w {
                    left: -3px;
                    width: 8px;
                }
                .flow-bar-resize-handle.resize-e {
                    right: -2px;
                    width: 12px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                }
                .flow-bar-resize-handle.resize-e::after {
                    content: '';
                    width: 3px;
                    height: 18px;
                    border-radius: 2px;
                    background: rgba(255, 255, 255, 0.22);
                    transition: background 0.15s, height 0.15s;
                }
                .flow-bar-resize-handle.resize-e:hover::after,
                #call-flow-bar.resizing .flow-bar-resize-handle.resize-e::after {
                    background: #ffc700;
                    height: 24px;
                }
                .flow-bar-title {
                    font-weight: 600;
                    color: #ffc700;
                    display: inline-flex;
                    align-items: center;
                    gap: 5px;
                    white-space: nowrap;
                    max-width: 190px;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                .flow-bar-stats {
                    font-size: 11px;
                    color: var(--vscode-descriptionForeground);
                    white-space: nowrap;
                }
                .flow-pill-group {
                    display: inline-flex;
                    flex-shrink: 0;
                    background: rgba(0, 0, 0, 0.25);
                    border: 1px solid var(--vscode-panel-border, #30363d);
                    border-radius: 5px;
                    overflow: hidden;
                }
                .flow-pill-btn {
                    background: transparent;
                    border: none;
                    color: var(--vscode-descriptionForeground, #c9d1d9);
                    padding: 3px 8px;
                    font-size: 11px;
                    cursor: pointer;
                    font-family: inherit;
                    white-space: nowrap;
                }
                .flow-pill-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
                .flow-pill-btn.active { background: #1f6feb; color: #ffffff; font-weight: 600; }
                .flow-bar-btn {
                    background: var(--vscode-button-secondaryBackground, #30363d);
                    color: var(--vscode-button-secondaryForeground, #e6edf3);
                    border: 1px solid var(--vscode-panel-border, #484f58);
                    border-radius: 5px;
                    padding: 3px 8px;
                    font-size: 11px;
                    cursor: pointer;
                    font-family: inherit;
                    white-space: nowrap;
                    flex-shrink: 0;
                }
                .flow-bar-btn:hover:not(:disabled) { border-color: #58a6ff; }
                .flow-bar-btn:disabled { opacity: 0.4; cursor: default; }
                .flow-role-badge {
                    font-size: 10px;
                    font-weight: 600;
                    padding: 1px 6px;
                    border-radius: 9px;
                    margin-left: 6px;
                    flex-shrink: 0;
                    letter-spacing: 0.2px;
                }
                .flow-role-badge.role-target { background: rgba(255, 199, 0, 0.22); color: #ffc700; border: 1px solid rgba(255, 199, 0, 0.6); }
                .flow-role-badge.role-caller { background: rgba(56, 139, 253, 0.22); color: #58a6ff; border: 1px solid rgba(56, 139, 253, 0.6); }
                .flow-role-badge.role-callee { background: rgba(63, 185, 80, 0.22); color: #3fb950; border: 1px solid rgba(63, 185, 80, 0.6); }
                .flow-role-badge.role-both { background: rgba(163, 113, 247, 0.24); color: #d2a8ff; border: 1px solid rgba(163, 113, 247, 0.6); }
                .entity-item.flow-target { border: 2px solid #ffc700 !important; border-radius: 4px; padding: 3px 5px; background: rgba(255, 199, 0, 0.06); box-shadow: 0 0 12px rgba(255, 199, 0, 0.25); }
                .entity-item.flow-caller { border: 1.5px solid #58a6ff !important; border-radius: 4px; padding: 3px 5px; background: rgba(56, 139, 253, 0.06); }
                .entity-item.flow-callee { border: 1.5px solid #3fb950 !important; border-radius: 4px; padding: 3px 5px; background: rgba(63, 185, 80, 0.06); }
                .entity-item.flow-both { border: 1.5px solid #d2a8ff !important; border-radius: 4px; padding: 3px 5px; background: rgba(163, 113, 247, 0.06); }
                .file-group.flow-dimmed { opacity: 0.18; }
                .folder-container.flow-dimmed { opacity: 0.22; }
                #call-flow-canvas {
                    position: absolute;
                    inset: 0;
                    width: 100%;
                    height: 100%;
                    pointer-events: none;
                    z-index: 950;
                }
                .flow-isolate-stage {
                    position: relative;
                    display: flex;
                    align-items: flex-start;
                    gap: 96px;
                    padding: 80px 60px 60px 60px;
                    min-width: max-content;
                }
                .flow-column {
                    display: flex;
                    flex-direction: column;
                    gap: 16px;
                    width: 380px;
                    flex-shrink: 0;
                }
                .flow-column-header {
                    font-size: 12px;
                    font-weight: 700;
                    text-transform: uppercase;
                    letter-spacing: 0.6px;
                    padding: 6px 12px;
                    border-radius: 6px;
                    background: var(--vscode-side-bar-background);
                    border: 1px solid var(--vscode-panel-border);
                }
                .flow-column-header.col-callers { color: #58a6ff; border-color: rgba(56, 139, 253, 0.5); }
                .flow-column-header.col-target { color: #ffc700; border-color: rgba(255, 199, 0, 0.6); }
                .flow-column-header.col-callees { color: #3fb950; border-color: rgba(63, 185, 80, 0.5); }
                .flow-empty-note {
                    font-size: 12px;
                    color: var(--vscode-descriptionForeground);
                    padding: 16px;
                    border: 1px dashed var(--vscode-panel-border);
                    border-radius: 6px;
                    text-align: center;
                }
                .flow-isolate-card {
                    position: relative;
                    background: var(--vscode-side-bar-background);
                    border: 1px solid var(--vscode-panel-border);
                    border-radius: 6px;
                    padding: 8px 10px;
                    box-shadow: 0 3px 12px rgba(0, 0, 0, 0.35);
                    overflow: visible;
                }
                .flow-callee-highlight {
                    background-color: rgba(63, 185, 80, 0.28);
                    border-bottom: 1px solid rgba(63, 185, 80, 0.8);
                    border-radius: 2px;
                    padding: 0 1px;
                }
                .flow-isolate-filepath {
                    font-size: 10.5px;
                    color: var(--vscode-descriptionForeground);
                    margin-bottom: 6px;
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                .folder-container.folder-dragging .folder-label { cursor: grabbing; }
                .folders-row { position: relative; width: 100%; height: 100%; }
                .folder-container .file-group { position: relative; left: auto; top: auto; }
                .folder-content { display: block; }
                .folder-settings-container { position: absolute; top: 5px; right: 5px; z-index: 1002; }
                .subfolders-section { display: flex; flex-wrap: wrap; gap: 20px; }                
                .files-section {
                    margin-top: 10px;
                    position: relative;
                    display: flex;
                    align-items: flex-start;
                    gap: 15px;
                    height: auto !important;
                }
                .files-column {
                    display: flex;
                    flex-direction: column;
                    gap: 15px;
                    width: 350px;
                    flex-shrink: 0;
                }
                
                .files-section .file-group {
                    position: relative !important;
                    left: auto !important;
                    top: auto !important;
                    width: 350px !important;
                    max-width: 350px;
                    margin: 0;
                }
                
                .file-group.hidden { visibility: hidden; }
                .file-header .entity-filter-btn { margin-left: 10px; cursor: pointer; padding: 2px; border-radius: 3px; }
                .file-header .entity-filter-btn:hover { background-color: #30363d; }
                #element-detail-popup { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background-color: rgba(0, 0, 0, 0.7); display: flex; justify-content: center; align-items: center; z-index: 2000; }
                #element-detail-popup.hidden { display: none; }
                .popup-content { background-color: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 8px; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5); max-width: 85%; max-height: 85%; display: flex; flex-direction: column; overflow: hidden; }
                .popup-content:has(.version-history-container) { width: min(960px, 85vw); height: 82vh; }
                .popup-header { display: flex; justify-content: space-between; align-items: center; padding: 12px 20px; border-bottom: 1px solid var(--vscode-panel-border); flex-shrink: 0; }
                .popup-title { font-size: 16px; font-weight: 600; padding-right: 20px; color: var(--vscode-editor-foreground); }
                .close-popup-btn { background: none; border: none; color: var(--vscode-editor-foreground); font-size: 20px; cursor: pointer; padding: 0; line-height: 1; opacity: 0.7; }
                .close-popup-btn:hover { opacity: 1; }
                .popup-body { flex-grow: 1; overflow: auto; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
                .popup-body pre.entity-content { margin: 0; padding: 0; background-color: transparent; }
                .popup-body pre.entity-content code.hljs { padding: 0; background-color: transparent; }
                .checkpoint-details-popup {padding: 5px 20px;}
                .timestamp-container {
                    position: absolute;
                    display: flex;
                    align-items: center;
                    height: 1px;
                    pointer-events: none;
                    white-space: nowrap;
                }
                .timestamp-line {
                    width: 24px;
                    flex-shrink: 0;
                    border-top: 1px dotted #8b949e;
                    margin: 0 6px 0 4px; 
                }
                .timestamp-text {
                    color: #8b949e;
                    font-size: 11px;
                    white-space: nowrap;
                    background: var(--vscode-side-bar-background);
                    padding: 0 4px;
                    border-radius: 3px;
                }
                .version-history-container {
                    display: flex;
                    flex-direction: column;
                }
                .version-item details {
                    border-bottom: 1px solid var(--vscode-panel-border);
                    background-color: var(--vscode-side-bar-background);
                }
                .version-item summary {
                    padding: 8px 12px;
                    cursor: pointer;
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                }
                .version-item summary:hover {
                    background-color: var(--vscode-toolbar-hoverBackground);
                }
                .version-summary {
                    padding-left: 10px;
                    color: var(--vscode-description-foreground);
                }
                .version-content {
                    padding: 0 12px 12px 12px;
                }
                .version-content .original-content-container pre,
                .version-content .diff-view {
                    margin: 0;
                    padding: 8px 8px 14px 8px;
                    max-height: none;
                    overflow-x: auto;
                    overflow-y: visible;
                    border-radius: 3px;
                    font-family: var(--vscode-editor-font-family);
                    font-size: var(--vscode-editor-font-size);
                    line-height: 1.45;
                }
                .version-content .original-content-container pre code {
                    padding: 0;
                    font-family: inherit;
                    font-size: inherit;
                    line-height: inherit;
                }
                .version-diff-container {
                    margin-top: 10px;
                    border-top: 1px solid var(--vscode-panel-border);
                    padding-top: 10px;
                }
                .vscode-button {
                    background-color: #4f4f4f;
                    border: 1px solid #666;
                    color: #ccc;
                    padding: 4px 12px;
                    font-size: 13px;
                    cursor: pointer;
                    margin-left: 10px;
                    border-radius: 2px;
                }
                .vscode-button:hover {
                    background-color: #5a5a5a;
                }
                #navigator-details-panel {
                    flex-shrink: 0;
                    flex-grow: 0;
                    display: none;
                    flex-direction: column;
                    border-top: 1px solid var(--vscode-panel-border);
                    position: relative;
                    height: var(--details-panel-height, 220px);
                    max-height: 80%;
                    min-height: 80px;
                    background-color: var(--vscode-side-bar-background);
                }
                #navigator-details-panel.expanded {
                    display: flex;
                }
                #navigator-details-panel.collapsed {
                    height: auto !important;
                    min-height: 0 !important;
                }
                #navigator-details-panel.collapsed #navigator-details-content {
                    display: none !important;
                }
                #navigator-details-panel.collapsed #navigator-details-resizer {
                    display: none !important;
                }
                #navigator-details-resizer {
                    height: 8px;
                    width: 100%;
                    cursor: row-resize;
                    background-color: transparent;
                    position: absolute;
                    top: -4px;
                    left: 0;
                    right: 0;
                    z-index: 105;
                    transition: background-color 0.2s ease;
                }
                #navigator-details-resizer:hover,
                #navigator-details-resizer.resizing {
                    background-color: var(--vscode-focusBorder);
                }
                #navigator-details-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 8px 12px;
                    border-bottom: 1px solid var(--vscode-panel-border);
                    cursor: pointer;
                    flex-shrink: 0;
                    user-select: none;
                    background-color: var(--vscode-side-bar-background);
                    transition: background-color 0.15s ease;
                }
                #navigator-details-header:hover {
                    background-color: var(--vscode-list-hoverBackground);
                }
                #navigator-details-panel.collapsed #navigator-details-header {
                    border-bottom: none;
                }
                #navigator-details-title {
                    font-size: 12px;
                    font-weight: 500;
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                .details-chevron {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    flex-shrink: 0;
                    margin-left: 6px;
                    transition: transform 0.2s ease;
                    opacity: 0.8;
                }
                #navigator-details-panel.collapsed .details-chevron {
                    transform: rotate(180deg);
                }
                #navigator-details-content {
                    flex-grow: 1;
                    overflow-y: auto;
                    overflow-x: hidden;
                    padding: 5px 0;
                    min-height: 0;
                }
                .details-list {
                    list-style: none;
                    padding: 0;
                    margin: 0;
                }
                .detail-item {
                    display: flex;
                    align-items: center;
                    padding: 8px 12px;
                    font-size: 13px;
                    cursor: pointer;
                    position: relative;
                    min-height: 32px;
                }
                .detail-item:hover {
                    background-color: var(--vscode-list-hoverBackground);
                }
                .detail-item-label {
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    flex-grow: 1;
                }
                .detail-item-badge {
                    font-size: 12px;
                    font-weight: 600;
                    padding: 1px 4px;
                    border-radius: 3px;
                    margin-right: 8px;
                    min-width: 50px;
                    text-align: center;
                    text-transform: uppercase;
                }
                .detail-item-badge.added {
                    color: var(--vscode-gitDecoration-addedResourceForeground);
                }
                .detail-item-badge.modified {
                    color: var(--vscode-gitDecoration-modifiedResourceForeground);
                }
                .detail-item-badge.deleted {
                    color: var(--vscode-gitDecoration-deletedResourceForeground);
                }
                .detail-item-badge.restored {
                    color: var(--vscode-gitDecoration-untrackedResourceForeground);
                }
                .detail-item-badge.renamed {
                    color: #843fb9;
                }
                .detail-item-actions {
                    flex-shrink: 0;
                    display: none;
                }
                .detail-item:hover .detail-item-actions {
                    display: block;
                }
                .detail-actions-menu {
                    right: 0;
                    top: 100%;
                }
                .no-details {
                    padding: 10px 12px;
                    font-size: 13px;
                    color: var(--vscode-description-foreground);
                }
                .entity-item.hidden {
                    display: none;
                }
                .faded-out {
                    opacity: 0.15;
                    pointer-events: none;
                    transition: opacity 0.3s ease;
                }
                .entity-item.search-highlight {
                    background-color: rgba(255, 255, 0, 0.1);
                }
                .search-match-highlight {
                    background-color: rgba(255, 199, 0, 0.34);
                    border-bottom: 1px solid rgba(255, 199, 0, 0.9);
                    border-radius: 2px;
                    padding: 0 1px;
                }
                .vscode-select {
                    width: 100%;
                    background-color: var(--vscode-dropdown-background);
                    color: var(--vscode-dropdown-foreground);
                    border: 1px solid var(--vscode-dropdown-border);
                    padding: 4px;
                    outline: none;
                    font-family: var(--vscode-font-family);
                    font-size: 13px;
                    border-radius: 2px;
                    cursor: pointer;
                }
                .vscode-select:focus {
                    border-color: var(--vscode-focusBorder);
                }
                .menu-item-custom {
                    padding: 4px 12px;
                }
                #welcome-screen {
                    position: absolute;
                    inset: 0;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    padding: 32px;
                    overflow-y: auto;
                    z-index: 500;
                    background: var(--vscode-editor-background);
                }
                #welcome-screen.hidden {
                    display: none;
                }
                .welcome-card {
                    max-width: 860px;
                    width: 100%;
                    background-color: var(--vscode-side-bar-background);
                    border: 1px solid var(--vscode-panel-border);
                    border-radius: 8px;
                    padding: 28px 32px;
                    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
                }
                .welcome-header {
                    display: flex;
                    align-items: flex-start;
                    gap: 16px;
                    margin-bottom: 24px;
                    padding-bottom: 16px;
                    border-bottom: 1px solid var(--vscode-panel-border);
                }
                .welcome-title {
                    margin: 0 0 8px 0;
                    font-size: 20px;
                    font-weight: 600;
                    color: var(--vscode-editor-foreground);
                }
                .welcome-subtitle {
                    margin: 0;
                    font-size: 13px;
                    line-height: 1.5;
                    color: var(--vscode-description-foreground);
                }
                .welcome-grid {
                    display: grid;
                    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
                    gap: 24px;
                }
                .welcome-section h3 {
                    margin: 0 0 14px 0;
                    font-size: 14px;
                    font-weight: 600;
                    color: var(--vscode-editor-foreground);
                    text-transform: uppercase;
                    letter-spacing: 0.5px;
                    opacity: 0.9;
                }
                .welcome-legend-list {
                    display: flex;
                    flex-direction: column;
                    gap: 12px;
                }
                .welcome-legend-item {
                    display: flex;
                    align-items: flex-start;
                    gap: 12px;
                    padding: 10px 12px;
                    border-radius: 6px;
                    background: var(--vscode-editor-background);
                    border: 1px solid var(--vscode-panel-border);
                }
                .welcome-legend-item.border-added { border-left: 4px solid #3fb950; }
                .welcome-legend-item.border-modified { border-left: 4px solid #e3b341; }
                .welcome-legend-item.border-deleted { border-left: 4px solid #f85149; }
                .welcome-legend-item.border-unchanged { border-left: 4px solid var(--vscode-panel-border); }
                .welcome-legend-item strong {
                    display: block;
                    font-size: 13px;
                    margin-bottom: 3px;
                    color: var(--vscode-editor-foreground);
                }
                .welcome-legend-item p {
                    margin: 0;
                    font-size: 12px;
                    line-height: 1.4;
                    color: var(--vscode-description-foreground);
                }
                .welcome-features-list {
                    margin: 0;
                    padding: 0;
                    list-style: none;
                    display: flex;
                    flex-direction: column;
                    gap: 12px;
                }
                .welcome-features-list li {
                    padding: 10px 12px;
                    border-radius: 6px;
                    background: var(--vscode-editor-background);
                    border: 1px solid var(--vscode-panel-border);
                    font-size: 12px;
                    line-height: 1.45;
                    color: var(--vscode-description-foreground);
                }
                .welcome-features-list li strong {
                    display: block;
                    font-size: 13px;
                    margin-bottom: 3px;
                    color: var(--vscode-editor-foreground);
                }
                .welcome-footer {
                    margin-top: 24px;
                    padding-top: 16px;
                    border-top: 1px solid var(--vscode-panel-border);
                    display: flex;
                    justify-content: flex-end;
                    gap: 10px;
                    flex-wrap: wrap;
                }
                #welcome-first-episode-btn,
                #welcome-resume-btn {
                    background-color: var(--vscode-button-background, #0e639c);
                    color: var(--vscode-button-foreground, #ffffff);
                    border: none;
                    border-radius: 4px;
                    padding: 8px 16px;
                    font-size: 13px;
                    font-weight: 500;
                    cursor: pointer;
                    transition: background-color 0.15s ease;
                }
                #welcome-first-episode-btn:hover,
                #welcome-resume-btn:hover {
                    background-color: var(--vscode-button-hoverBackground, #1177bb);
                }
                #welcome-resume-btn.welcome-secondary-btn {
                    background-color: var(--vscode-button-secondaryBackground, #3a3d41);
                    color: var(--vscode-button-secondaryForeground, #ffffff);
                }
                #welcome-resume-btn.welcome-secondary-btn:hover {
                    background-color: var(--vscode-button-secondaryHoverBackground, #45494e);
                }
                #welcome-resume-btn.hidden {
                    display: none;
                }

            
        .loading-overlay {
            position: fixed;
            top: 0; left: 0; right: 0; bottom: 0;
            background: var(--vscode-editor-background, #1e1e1e);
            z-index: 999999;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: opacity 0.3s ease, visibility 0.3s ease;
        }
        .loading-overlay.hidden {
            opacity: 0;
            visibility: hidden;
            pointer-events: none;
        }
        .loading-box {
            display: flex;
            flex-direction: column;
            align-items: center;
            text-align: center;
            min-width: 320px;
            max-width: 440px;
            padding: 32px;
            background: var(--vscode-sideBar-background, #252526);
            border: 1px solid var(--vscode-panel-border, rgba(255,255,255,0.12));
            border-radius: 8px;
            box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        .loading-spinner {
            width: 44px;
            height: 44px;
            border: 3px solid rgba(255, 255, 255, 0.12);
            border-top: 3px solid var(--vscode-progressBar-background, #007acc);
            border-radius: 50%;
            animation: evo-spin 0.8s linear infinite;
            margin-bottom: 18px;
        }
        @keyframes evo-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
        .loading-title {
            font-size: 16px;
            font-weight: 600;
            color: var(--vscode-editor-foreground, #fff);
            margin-bottom: 8px;
        }
        .loading-subtitle {
            font-size: 13px;
            color: var(--vscode-descriptionForeground, #aaa);
            margin-bottom: 18px;
        }
        .loading-progress-bar-container {
            width: 100%;
            height: 5px;
            background: rgba(255, 255, 255, 0.1);
            border-radius: 3px;
            overflow: hidden;
            margin-bottom: 10px;
        }
        .loading-progress-bar {
            width: 12%;
            height: 100%;
            background: var(--vscode-progressBar-background, #007acc);
            border-radius: 3px;
            transition: width 0.25s ease;
        }
        .loading-details {
            font-size: 11px;
            color: var(--vscode-descriptionForeground, #888);
        }
        </style>
        </head>

        <body id="main-body">
        <div id="loading-overlay" class="loading-overlay${isLoading ? '' : ' hidden'}">
            <div class="loading-box">
                <div class="loading-spinner"></div>
                <div class="loading-title">${i18n.evolutionMap}</div>
                <div class="loading-subtitle" id="loading-status-text">${vscode.l10n.t("Gathering project history and preparing map...")}</div>
                <div class="loading-progress-bar-container">
                    <div class="loading-progress-bar" id="loading-progress-bar"></div>
                </div>
                <div class="loading-details" id="loading-details"></div>
            </div>
        </div>
            <div id="header">            
                <div class="header-title">
                    <img src="${evoIconUri}" width="20" height="20"/>
                    <span>${i18n.evolutionMap}</span>
                </div>
                <input type="text" id="search-input" class="search-input" placeholder="${i18n.searchEvolution}">
                <div class="episode-info-container">
                    <div class="episode-info">
                        <span id="episode-counter"></span>
                        <div id="episode-time"></div>
                    </div>
                </div>
                <div class="settings-menu-container">
                    <div class="menu-icon" id="sponsor-btn" title="${i18n.supportChronex}" style="color: #FF69B4;">
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                            <path fill-rule="evenodd" d="M8 1.314C12.438-3.248 23.534 4.735 8 15-7.534 4.736 3.562-3.248 8 1.314z"/>
                        </svg>
                    </div>

                    <div class="dropdown-menu" id="sponsor-menu">
                        <div class="menu-header">${i18n.supportChronex} ❤️</div>
                        
                        <div class="menu-item sponsor-link" data-url="https://buymeacoffee.com/fishan">
                            <span style="margin-right:8px">☕</span> Buy Me A Coffee
                        </div>
                        
                        <div class="menu-item sponsor-link" data-url="https://www.patreon.com/AleksFishan">
                             <span style="margin-right:8px">🧡</span> Patreon
                        </div>
                        
                        <div class="menu-item sponsor-link" data-url="https://github.com/sponsors/fishan">
                             <span style="margin-right:8px">💖</span> GitHub Sponsors
                        </div>

                        <div class="menu-item sponsor-link" data-url="https://www.paypal.com/paypalme/aleksfishan">
                             <span style="margin-right:8px">💙</span> PayPal
                        </div>
                    </div>
                </div>
                
                <div class="settings-menu-container">
                    <button type="button" class="header-toggle-btn" id="folders-collapse-btn" title="${i18n.toggleFolderCollapse}">
                        <span id="folders-collapse-label">${i18n.collapseAllFolders}</span>
                    </button>
                </div>
                <div class="settings-menu-container">
                    <button type="button" class="header-toggle-btn" id="files-mode-btn" title="${i18n.filesModeTooltip}">
                        <span id="files-mode-label">${i18n.filesModeChanges}</span>
                    </button>
                </div>
                <div class="settings-menu-container">
                    <div class="menu-icon" id="refresh-btn" title="${i18n.refreshData}">
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M13.08,3.52A6.5,6.5,0,1,0,15,9H13.26A4.7,4.7,0,1,1,8,3.3V5.5l4-3Z"></path></svg>
                    </div>
                </div>
                <div class="settings-menu-container">
                    <div class="menu-icon" id="app-settings-btn" title="${i18n.functionalSettings}">
                        <svg width="16" height="16" viewBox="0 0 0.72 0.72" xmlns="http://www.w3.org/2000/svg" fill="currentColor" preserveAspectRatio="xMidYMid meet"><path d="M0.68 0.3h-0.067a0.258 0.258 0 0 0 -0.032 -0.076l0.048 -0.048a0.04 0.04 0 0 0 0 -0.057l-0.028 -0.028a0.04 0.04 0 0 0 -0.057 0l-0.048 0.048A0.26 0.26 0 0 0 0.42 0.107V0.04a0.04 0.04 0 0 0 -0.04 -0.04h-0.04a0.04 0.04 0 0 0 -0.04 0.04v0.067a0.258 0.258 0 0 0 -0.076 0.032L0.176 0.091a0.04 0.04 0 0 0 -0.057 0L0.091 0.12a0.04 0.04 0 0 0 0 0.057l0.048 0.048A0.258 0.258 0 0 0 0.107 0.3H0.04a0.04 0.04 0 0 0 -0.04 0.04v0.04a0.04 0.04 0 0 0 0.04 0.04h0.067a0.258 0.258 0 0 0 0.032 0.076l-0.048 0.048c-0.016 0.016 -0.016 0.041 0 0.057l0.028 0.028c0.016 0.016 0.041 0.016 0.057 0l0.048 -0.048a0.258 0.258 0 0 0 0.076 0.032V0.68a0.04 0.04 0 0 0 0.04 0.04h0.04a0.04 0.04 0 0 0 0.04 -0.04v-0.067a0.258 0.258 0 0 0 0.076 -0.032l0.048 0.048a0.04 0.04 0 0 0 0.057 0l0.028 -0.028a0.04 0.04 0 0 0 0 -0.057l-0.048 -0.048a0.258 0.258 0 0 0 0.032 -0.076H0.68a0.04 0.04 0 0 0 0.04 -0.04v-0.04A0.04 0.04 0 0 0 0.68 0.3M0.36 0.52a0.16 0.16 0 1 1 0 -0.32 0.16 0.16 0 0 1 0 0.32"/></path></svg>
                    </div>
                    <div class="dropdown-menu" id="app-settings-menu">
                        <div class="menu-header">${i18n.initialEpisodePosition}</div>
                        <div class="menu-item" data-setting="initial-episode" data-value="resume"><span>${i18n.resumeLastViewed}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="initial-episode" data-value="start"><span>${i18n.startFromFirst}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="initial-episode" data-value="end"><span>${i18n.startFromLast}</span><span class="menu-check">✓</span></div>
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.defocusBehavior}</div>
                        <div class="menu-item" data-setting="defocus-behavior" data-value="preview"><span>${i18n.keepAsPreview}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="defocus-behavior" data-value="header"><span>${i18n.returnToHeaderOnly}</span><span class="menu-check">✓</span></div>
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.autoDisplayContent}</div>
                        <div class="menu-item">
                            <label style="display: flex; align-items: center; justify-content: space-between; width: 100%; cursor: pointer;">
                                <span>${i18n.showForAddedFiles}</span>
                                <input type="checkbox" id="setting-show-added" data-setting="show-added" style="cursor: pointer; margin-left: auto;">
                            </label>
                        </div>
                        <div class="menu-item">
                            <label style="display: flex; align-items: center; justify-content: space-between; width: 100%; cursor: pointer;">
                                <span>${i18n.showForModifiedFiles}</span>
                                <input type="checkbox" id="setting-show-modified" data-setting="show-modified" style="cursor: pointer; margin-left: auto;">
                            </label>
                        </div>
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.titleOnlyClickAction}</div>
                        <div class="menu-item" data-setting="title-click-action" data-value="elements"><span>${i18n.expandToElements}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="title-click-action" data-value="preview"><span>${i18n.expandToPreview}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="title-click-action" data-value="full"><span>${i18n.expandToFull}</span><span class="menu-check">✓</span></div>                        
                    </div>
                </div>         
                <div class="settings-menu-container">
                    <div class="menu-icon" id="global-settings-btn" title="${i18n.globalSettings}">
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0-5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0 10a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"></path></svg>
                    </div>
                    <div class="dropdown-menu" id="global-settings-menu">
                        <div class="menu-header">${i18n.syntaxTheme}</div>
                        <div class="menu-item-custom">
                            <select id="syntax-theme-select" class="vscode-select"></select>
                        </div>
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.displayMode}</div>
                        <div class="menu-item" data-setting="display" data-value="title"><span>${i18n.titleOnly}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="display" data-value="elements"><span>${i18n.elementsList}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="display" data-value="preview"><span>${i18n.preview}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="display" data-value="full"><span>${i18n.fullContent}</span><span class="menu-check">✓</span></div>
                        <!--
                        <div class="menu-separator"></div>
                        <div class="menu-header">Layout Mode</div>
                        <div class="menu-item" data-setting="layout" data-value="spiral">Evolutionary</div>
                        <div class="menu-item" data-setting="layout" data-value="folder">Structural</div>
                        <div class="menu-item" data-setting="layout" data-value="grid">Grid</div>
                        -->
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.fileSortingGlobal}</div>
                        <div class="menu-item" data-setting="sort" data-value="time-added"><span>${i18n.byTimeAdded}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="sort" data-value="time-modified"><span>${i18n.byTimeModified}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="sort" data-value="name"><span>${i18n.byName}</span><span class="menu-check">✓</span></div>
                        <div class="menu-separator"></div>
                        <div class="menu-header">${i18n.elementsSorting}</div>
                        <div class="menu-item" data-setting="elements-sort" data-value="position"><span>${i18n.byPositionDefault}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="elements-sort" data-value="status"><span>${i18n.byStatusLastChanged}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="elements-sort" data-value="name"><span>${i18n.byName}</span><span class="menu-check">✓</span></div>
                        <div class="menu-item" data-setting="elements-sort" data-value="type"><span>${i18n.groupByType}</span><span class="menu-check">✓</span></div>
                    </div>
                </div>
            </div>
            
            <div id="main-container">
                <div id="navigator-panel">
                    <div id="navigator-header">
                        
                        <div class="nav-buttons">
                            <button class="nav-btn" id="nav-up-btn" title="${i18n.prevEvent}">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 13.1l-6-6L3.4 5.7 8 10.3l4.6-4.6L14 7.1l-6 6z" transform="rotate(180 8 8)"></path></svg>
                            </button>
                            <button class="nav-btn" id="nav-down-btn" title="${i18n.nextEvent}">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 13.1l-6-6L3.4 5.7 8 10.3l4.6-4.6L14 7.1l-6 6z"></path></svg>
                            </button>
                            <button class="nav-btn" id="nav-center-btn" title="${i18n.navCenterActive}">◎</button>
                            <div class="nav-zoom-group">
                                <button class="nav-btn" id="nav-zoom-out-btn" title="${i18n.navZoomOut}">−</button>
                                <span class="nav-zoom-percent" id="nav-zoom-percent" title="${i18n.navResetZoom}">100%</span>
                                <button class="nav-btn" id="nav-zoom-in-btn" title="${i18n.navZoomIn}">+</button>
                            </div>
                            <button class="nav-btn" id="nav-toggle-btn" title="${i18n.toggleNavigator}">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M9.8 12.8V3.2h1.6v9.6H9.8zM4.6 3.2v9.6H3.2V3.2h1.4z"></path></svg>
                            </button>
                        </div>
                    </div>
                    <div id="mainstream-path-bar" class="no-pan" title="${i18n.mainstreamTooltip}"></div>
                    <div id="navigator-content">
                        <div id="metro-map-container"></div>
                    </div>
                    <div id="navigator-legend" class="no-pan">
                        <div class="nav-legend-row"><span class="nav-legend-key">${i18n.navDragKey}</span><span class="nav-legend-desc">${i18n.navDragDesc}</span></div>
                        <div class="nav-legend-row"><span class="nav-legend-key">${i18n.navScrollKey}</span><span class="nav-legend-desc">${i18n.navScrollDesc}</span></div>
                        <div class="nav-legend-row"><span class="nav-legend-key">${i18n.navZoomKey}</span><span class="nav-legend-desc">${i18n.navZoomDesc}</span></div>
                    </div>
                    <div id="navigator-details-panel">
                        <div id="navigator-details-resizer"></div>
                        <div id="navigator-details-header" class="no-pan" title="${i18n.toggleDetails}">
                            <span id="navigator-details-title">${i18n.episodeDetails}</span>
                            <span class="details-chevron">
                                <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                                    <path d="M1.646 4.646a.5.5 0 0 1 .708 0L8 10.293l5.646-5.647a.5.5 0 0 1 .708.708l-6 6a.5.5 0 0 1-.708 0l-6-6a.5.5 0 0 1 0-.708z"/>
                                </svg>
                            </span>
                        </div>
                        <div id="navigator-details-content" class="no-pan">
                        </div>
                    </div>
                    <div id="navigator-resizer"></div>
                </div>
    
                <div id="main-content-panel">
                    <div id="main-canvas-container">
                        <div id="call-flow-bar" class="hidden no-pan"></div>
                        <div id="info-panel">
                            <div class="info-row"><span class="info-key">${i18n.legendRmbDrag}</span><span class="info-desc">${i18n.legendMoveCanvas}</span></div>
                            <div class="info-row"><span class="info-key">${i18n.legendScroll}</span><span class="info-desc">${i18n.legendZoom}</span></div>
                            <div class="info-row"><span class="info-key">${i18n.legendAltScroll}</span><span class="info-desc">${i18n.legendScrollDiff}</span></div>
                        </div>
                        <div id="main-canvas"></div>
                        <canvas id="call-flow-canvas"></canvas>
                        <div id="episode-loading-overlay" class="episode-loading-overlay hidden no-pan">
                            <div class="episode-loading-card">
                                <div class="episode-loading-spinner"></div>
                                <div class="episode-loading-stage" id="ep-load-stage">${vscode.l10n.t("Loading episode…")}</div>
                                <div class="episode-loading-bar-wrap">
                                    <div class="episode-loading-bar" id="ep-load-bar" style="width: 10%;"></div>
                                </div>
                                <div class="episode-loading-meta" id="ep-load-meta">0.0 s</div>
                            </div>
                        </div>
                        <div id="welcome-screen" class="hidden no-pan">
                            <div class="welcome-card">
                                <div class="welcome-header">
                                    <img src="${evoIconUri}" width="36" height="36" />
                                    <div>
                                        <h2 class="welcome-title">${i18n.welcomeTitle}</h2>
                                        <p class="welcome-subtitle">${i18n.welcomeSubtitle}</p>
                                    </div>
                                </div>
                                <div class="welcome-grid">
                                    <div class="welcome-section">
                                        <h3>${i18n.welcomeColorsTitle}</h3>
                                        <div class="welcome-legend-list">
                                            <div class="welcome-legend-item border-added">
                                                <div>
                                                    <strong>${i18n.welcomeAddedTitle}</strong>
                                                    <p>${i18n.welcomeAddedDesc}</p>
                                                </div>
                                            </div>
                                            <div class="welcome-legend-item border-modified">
                                                <div>
                                                    <strong>${i18n.welcomeModifiedTitle}</strong>
                                                    <p>${i18n.welcomeModifiedDesc}</p>
                                                </div>
                                            </div>
                                            <div class="welcome-legend-item border-deleted">
                                                <div>
                                                    <strong>${i18n.welcomeDeletedTitle}</strong>
                                                    <p>${i18n.welcomeDeletedDesc}</p>
                                                </div>
                                            </div>
                                            <div class="welcome-legend-item border-unchanged">
                                                <div>
                                                    <strong>${i18n.welcomeUnchangedTitle}</strong>
                                                    <p>${i18n.welcomeUnchangedDesc}</p>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    <div class="welcome-section">
                                        <h3>${i18n.welcomeFeaturesTitle}</h3>
                                        <ul class="welcome-features-list">
                                            <li>
                                                <strong>${i18n.welcomeNavTitle}</strong>
                                                ${i18n.welcomeNavDesc}
                                            </li>
                                            <li>
                                                <strong>${i18n.welcomeModesTitle}</strong>
                                                ${i18n.welcomeModesDesc}
                                            </li>
                                            <li>
                                                <strong>${i18n.welcomeFocusTitle}</strong>
                                                ${i18n.welcomeFocusDesc}
                                            </li>
                                            <li>
                                                <strong>${i18n.welcomeHistoryTitle}</strong>
                                                ${i18n.welcomeHistoryDesc}
                                            </li>
                                        </ul>
                                    </div>
                                </div>
                                <div class="welcome-footer">
                                    <button id="welcome-resume-btn" class="popup-button welcome-secondary-btn hidden">${i18n.resumeLastViewed} →</button>
                                    <button id="welcome-first-episode-btn" class="popup-button">${i18n.goToFirstEpisode} →</button>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div class="zoom-controls no-pan">
                        <button class="zoom-btn" id="zoom-out" title="${i18n.zoomOut}">−</button>
                        <span class="zoom-percent" id="zoom-percent">100%</span>
                        <button class="zoom-btn" id="zoom-in" title="${i18n.zoomIn}">+</button>
                        <button class="zoom-btn" id="fit-view" title="${i18n.fitToScreen}">⊞</button>
                        <button class="zoom-btn" id="reset-view" title="${i18n.resetView}">↺</button>
                    </div>
                </div>
            </div>
            
            <div id="element-detail-popup" class="hidden">
                <div class="popup-content">
                    <div class="popup-header">
                        <span class="popup-title">${i18n.elementDetails}</span>
                        <button class="close-popup-btn">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7.48 8l3.75 3.75-1.48 1.48L6 9.48l-3.75 3.75-1.48-1.48L4.52 8 .77 4.25l1.48-1.48L6 6.52l3.75-3.75 1.48 1.48L7.48 8Z"></path></svg>
                        </button>
                    </div>
                    <div class="popup-body">
                        <pre class="entity-content no-pan"><code class="language-"></code></pre>
                    </div>
                </div>
            </div>
            <script nonce="${nonce}">
                const i18n = ${escapeForScriptLiteral(i18n)};
                const isRuLocale = ${isRu};
                globalThis.isRuGlobal = ${isRu};
                const changeTypeLabels = {
                    added: i18n.badgeAdded,
                    modified: i18n.badgeModified,
                    deleted: i18n.badgeDeleted,
                    renamed: i18n.badgeRenamed,
                    restored: i18n.badgeRestored,
                    unchanged: i18n.badgeUnchanged
                };
                function formatChangeType(type) {
                    return changeTypeLabels[type] || type;
                }
                function formatNodeLabel(label) {
                    if (!label) return '';
                    if (isRuLocale) {
                        const trackMatch = label.match(/^Track '(.+)' started$/);
                        if (trackMatch) return \`Начало трека '\${trackMatch[1]}'\`;
                        const cpMatch = label.match(/^Checkpoint:\\s*(.+)$/);
                        if (cpMatch) return \`Контрольная точка: \${cpMatch[1]}\`;
                        const epMatch = label.match(/^Episode\\s+(\\d+)$/);
                        if (epMatch) return \`Эпизод \${epMatch[1]}\`;
                    }
                    return label;
                }
                window.onerror = function(msg, url, lineNo, columnNo, error) {
                    console.error('[EvolutionMap Webview Error]', msg, lineNo, columnNo, error);
                    const statusEl = document.getElementById('loading-status-text');
                    const overlay = document.getElementById('loading-overlay');
                    if (overlay && !overlay.classList.contains('hidden') && statusEl) {
                        statusEl.textContent = 'Webview error: ' + String(msg || error || 'unknown');
                    }
                    return false;
                };
                const vscode = acquireVsCodeApi();
                const isRuGlobal = ${isRu};
                const IS_LOADING = ${isLoading};
                const loadingStartedAt = Date.now();
                const savedSettings = (() => {
                    try { return JSON.parse(\`${settingsJson}\`) || {}; }
                    catch (e) { console.error('[EvolutionMap] Failed to parse savedSettings:', e); return {}; }
                })();
                const themeUris = (() => {
                    try { return JSON.parse(\`${themeUrisJson}\`) || {}; }
                    catch { return {}; }
                })();
                const availableThemes = (() => {
                    try { return JSON.parse(\`${availableThemesJson}\`) || []; }
                    catch { return []; }
                })();
                const currentSyntaxTheme = ${activeThemeNameJson};
                
                let mapNodes = JSON.parse(\`${mapNodesJson}\`);
                let episodes = JSON.parse(\`${episodesJson}\`);
                let activeTrackId = JSON.parse(\`${activeTrackIdJson}\`);
                let activeTrackLineageIds = JSON.parse(\`${activeTrackLineageIdsJson}\`);
                let mainstreamTrackId = JSON.parse(\`${mainstreamTrackIdJson}\`);
                let mainstreamLineageIds = JSON.parse(\`${mainstreamLineageIdsJson}\`);
                let mainstreamPath = JSON.parse(\`${mainstreamPathJson}\`);
                let activeNodeIndex = 0;
                let currentEpisodeIndex = 0;
                const panzoomInstances = new Map();
                const filePositions = new Map();
                const folderPositions = new Map(Object.entries(savedSettings.folderPositions || {}));
                const episodeFolderPositions = new Map(Object.entries(savedSettings.episodeFolderPositions || {}));
                const cameraStates = new Map();

                function getEpisodeLayoutKey(epIndex) {
                    const ep = episodes && episodes[epIndex];
                    if (ep && ep.trackId !== undefined) {
                        const srcId = ep.sourceEpisodeId !== undefined ? ep.sourceEpisodeId : epIndex;
                        return \`\${ep.trackId}:\${srcId}\`;
                    }
                    return \`ep:\${epIndex}\`;
                }

                function getEpisodeFolderMap(epIndex) {
                    const key = getEpisodeLayoutKey(epIndex);
                    let mapObj = episodeFolderPositions.get(key);
                    if (!mapObj || typeof mapObj !== 'object') {
                        mapObj = {};
                        episodeFolderPositions.set(key, mapObj);
                    }
                    return mapObj;
                }

                function persistEpisodeFolderPositions() {
                    // Keep most recent 80 episodes in workspaceState to stay lightweight
                    while (episodeFolderPositions.size > 80) {
                        const oldestKey = episodeFolderPositions.keys().next().value;
                        episodeFolderPositions.delete(oldestKey);
                    }
                    persistSettingPatch({ episodeFolderPositions: Object.fromEntries(episodeFolderPositions) });
                }
                let isInitialized = false;
                let focusedEntities = [];
                let currentFocusLabel = null;

                // Persisted collapsible folders, classes & Call Flow state
                const collapsedFolders = new Set(Array.isArray(savedSettings.collapsedFolders) ? savedSettings.collapsedFolders : []);
                const collapsedClasses = new Set(Array.isArray(savedSettings.collapsedClasses) ? savedSettings.collapsedClasses : []);
                let activeFlowTarget = null; // { filePath, entityPath, name }
                let activeFlowGraph = null;
                let flowMode = savedSettings.flowMode === 'isolate' ? 'isolate' : 'overlay';
                let flowDirection = ['both', 'callers', 'callees'].includes(savedSettings.flowDirection) ? savedSettings.flowDirection : 'both';
                let flowDepth = [1, 2, 3].includes(Number(savedSettings.flowDepth)) ? Number(savedSettings.flowDepth) : 1;
                let flowBarLayout = (savedSettings.flowBarLayout && typeof savedSettings.flowBarLayout === 'object')
                    ? { ...savedSettings.flowBarLayout }
                    : null;
                let flowHistory = [];
                let savedCameraPersistTimer = null;
                let restoredSavedCameraForEpisode = null;

                let globalDisplayMode = savedSettings.displayMode || 'title';
                let globalLayoutMode = savedSettings.layoutMode || 'folder';
                let fileSpecificSettings = new Map(Object.entries(savedSettings.fileSpecificSettings || {}));
                let folderSpecificSettings = new Map(Object.entries(savedSettings.folderSpecificSettings || {}));

                function persistSettingPatch(patch) {
                    vscode.postMessage({
                        command: 'evolutionMap:saveSetting',
                        payload: { patch }
                    });
                }

                function schedulePersistCamera(index) {
                    if (index !== currentEpisodeIndex) return;
                    const tr = cameraStates.get(index);
                    if (!tr) return;
                    if (savedCameraPersistTimer) clearTimeout(savedCameraPersistTimer);
                    savedCameraPersistTimer = setTimeout(() => {
                        persistSettingPatch({
                            lastCamera: { x: Math.round(tr.x), y: Math.round(tr.y), scale: Number(tr.scale.toFixed(4)) },
                            lastCameraEpisodeIndex: index
                        });
                    }, 450);
                }

                function updateZoomIndicator(scale) {
                    const el = document.getElementById('zoom-percent');
                    if (el && typeof scale === 'number' && isFinite(scale)) {
                        el.textContent = Math.max(1, Math.round(scale * 100)) + '%';
                    }
                }

                function updateCollapseAllButtonLabel() {
                    const labelEl = document.getElementById('folders-collapse-label');
                    if (!labelEl) return;
                    const activeLayer = document.querySelector('.canvas-layer.active');
                    const folders = activeLayer ? Array.from(activeLayer.children).filter(el => el.classList && el.classList.contains('folder-container')) : [];
                    const allCollapsed = folders.length > 0 && folders.every(f => f.classList.contains('folder-collapsed'));
                    labelEl.textContent = allCollapsed ? i18n.expandAllFolders : i18n.collapseAllFolders;
                }

                function updateMenuCheckmarks(menu) {
                    if (!menu) return;

                    if (menu.id === 'global-settings-menu') {
                        menu.querySelectorAll('.menu-item[data-setting="display"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalDisplayMode);
                        });
                        menu.querySelectorAll('.menu-item[data-setting="sort"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalSortMode);
                        });
                        menu.querySelectorAll('.menu-item[data-setting="elements-sort"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalElementsSortMode);
                        });
                    } else if (menu.id === 'app-settings-menu') {
                        menu.querySelectorAll('.menu-item[data-setting="initial-episode"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalInitialEpisode);
                        });
                        menu.querySelectorAll('.menu-item[data-setting="defocus-behavior"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalDefocusBehavior);
                        });
                        menu.querySelectorAll('.menu-item[data-setting="title-click-action"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === globalTitleClickAction);
                        });
                        const showAdded = document.getElementById('setting-show-added');
                        if (showAdded) showAdded.checked = !!globalShowAddedAsFull;
                        const showModified = document.getElementById('setting-show-modified');
                        if (showModified) showModified.checked = !!globalShowModifiedAsFull;
                    } else if (menu.classList.contains('folder-settings-menu')) {
                        const folderContainer = menu.closest('.folder-container');
                        const folderPath = folderContainer ? folderContainer.dataset.folderPath : null;
                        const folderSettings = (folderPath && folderSpecificSettings.get(folderPath)) || {};
                        const currentDisplay = folderSettings.displayMode || 'inherit';
                        const currentSort = folderSettings.sortMode || globalSortMode;

                        menu.querySelectorAll('.menu-item[data-setting="display"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === currentDisplay);
                        });
                        menu.querySelectorAll('.menu-item[data-setting="sort"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === currentSort);
                        });
                    } else if (menu.classList.contains('file-settings-menu')) {
                        const fileGroup = menu.closest('.file-group');
                        const filePath = fileGroup ? fileGroup.dataset.filePath : null;
                        const fileSettings = (filePath && fileSpecificSettings.get(filePath)) || {};
                        const currentDisplay = fileSettings.displayMode || 'inherit';

                        menu.querySelectorAll('.menu-item[data-setting="display"]').forEach(item => {
                            item.classList.toggle('selected', item.dataset.value === currentDisplay);
                        });
                    }
                }
                let allUniqueFiles;
                let allStructure;
                let globalSortMode = savedSettings.sortMode || 'time-added';
                let globalInitialEpisode = savedSettings.initialEpisode || 'start';
                let globalDefocusBehavior = savedSettings.defocusBehavior || 'preview';
                let globalShowAddedAsFull = savedSettings.showAddedAsFull || false;
                let globalShowModifiedAsFull = savedSettings.showModifiedAsFull || false;
                let globalTitleClickAction = savedSettings.titleClickAction || 'elements';
                // Показывать только изменённые файлы эпизода (по умолчанию), либо все файлы.
                let showOnlyChanges = typeof savedSettings.showOnlyChanges === 'boolean' ? savedSettings.showOnlyChanges : true;
                let focusedEntityElement = null;
                let mouseDownPos = { x: 0, y: 0 };
                let isDragging = false;
                const trackColumns = new Map();
                const TRACK_WIDTH = 40;
                const PADDING_Y = 40;
                let diffRequestCounter = 0;
                const diffCallbacks = new Map();

                let globalElementsSortMode = savedSettings.elementsSortMode || 'position';
                
                ${renderDiffContext.toString()}

                ${buildCallFlowGraph.toString()}

                function requestDiff(contentBefore, contentAfter, callback) {
                    const requestId = diffRequestCounter++;
                    // console.log(\`[Webview] Requesting diff #\${requestId}...\`);
                    diffCallbacks.set(requestId, callback);
                    vscode.postMessage({
                        command: 'evolutionMap:computeDiff',
                        payload: { contentBefore, contentAfter, requestId }
                    });
                }                

                function resolveEntityByPath(fileState, entityPath) {
                    if (!fileState || !Array.isArray(fileState.entities) || entityPath === undefined || entityPath === null) {
                        return null;
                    }
                    const parts = String(entityPath).split('.').map(p => parseInt(p, 10));
                    if (parts.some(n => isNaN(n) || n < 0)) return null;
                    let cur = fileState.entities[parts[0]];
                    for (let i = 1; i < parts.length && cur; i++) {
                        cur = Array.isArray(cur.children) ? cur.children[parts[i]] : null;
                    }
                    return cur || null;
                }

                function extractFocusedSnippet(content, symbolName, maxLines = 10) {
                    if (!content) return '';
                    const lines = String(content).split('\\n');
                    if (lines.length <= maxLines) return content;
                    if (!symbolName) return truncateRaw(content, 240);

                    const escSym = String(symbolName).replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
                    const symRe = new RegExp(\`(?<![A-Za-z0-9_$])\${escSym}(?![A-Za-z0-9_$])\`, 'i');
                    const matchLineIndices = [];
                    for (let i = 1; i < lines.length; i++) {
                        if (symRe.test(lines[i])) {
                            matchLineIndices.push(i);
                            if (matchLineIndices.length >= 3) break;
                        }
                    }
                    if (matchLineIndices.length === 0) {
                        return lines.slice(0, Math.min(6, lines.length)).join('\\n') + (lines.length > 6 ? '\\n...' : '');
                    }

                    const keep = new Set([0]); // always keep signature line
                    for (const idx of matchLineIndices) {
                        for (let j = Math.max(0, idx - 1); j <= Math.min(lines.length - 1, idx + 1); j++) {
                            keep.add(j);
                        }
                    }
                    const sorted = Array.from(keep).sort((a, b) => a - b);
                    const out = [];
                    let prev = -1;
                    for (const li of sorted) {
                        if (prev !== -1 && li > prev + 1) {
                            out.push('    ...');
                        }
                        out.push(lines[li]);
                        prev = li;
                    }
                    if (prev < lines.length - 1) {
                        out.push('    ...');
                    }
                    return out.join('\\n');
                }

                function getFilterKeyForEntityType(type) {
                    if (!type) {
                        return 'unknown';
                    }
                    if (type === 'class' || type === 'classe') {
                        return 'classes';
                    }
                    if (type.endsWith('s')) {
                        return type;
                    }
                    if (type === 'markdown_header') {
                        return 'markdown_headers';
                    }
                    return type + 's';
                }

                let entityFilterSettings = {
                    imports: true,
                    classes: true,
                    functions: true,
                    variables: true,
                    comments: false, 
                    logs: true,
                    markdown_headers: true
                };

                let updateCanvasTimeout;
                function updateCanvasSize() {
                    clearTimeout(updateCanvasTimeout);
                    updateCanvasTimeout = setTimeout(() => {
                        const canvas = document.getElementById('main-canvas');
                        const container = document.getElementById('main-canvas-container');
                        const activeLayer = document.querySelector('.canvas-layer.active');

                        if (!activeLayer) return;

                        let maxX = 0;
                        let maxY = 0;
                        const padding = 100;

                        if (globalLayoutMode === 'folder') {
                            const topLevelFolders = Array.from(activeLayer.children).filter(el => el.classList && el.classList.contains('folder-container'));
                            if (topLevelFolders.length === 0) {
                                canvas.style.width = '100%';
                                canvas.style.height = '100%';
                                return;
                            }

                            topLevelFolders.forEach(folder => {
                                const right = folder.offsetLeft + folder.offsetWidth;
                                const bottom = folder.offsetTop + folder.offsetHeight;
                                maxX = Math.max(maxX, right);
                                maxY = Math.max(maxY, bottom);
                            });
                        } else {
                            const fileGroups = activeLayer.querySelectorAll('.file-group');
                            fileGroups.forEach(group => {
                                const right = group.offsetLeft + group.offsetWidth;
                                const bottom = group.offsetTop + group.offsetHeight;
                                maxX = Math.max(maxX, right);
                                maxY = Math.max(maxY, bottom);
                            });
                        }
                        const requiredWidth = Math.max(container.clientWidth, maxX + padding);
                        const requiredHeight = Math.max(container.clientHeight, maxY + padding);
                        canvas.style.width = \`\${requiredWidth}px\`;
                        canvas.style.height = \`\${requiredHeight}px\`;
                        // console.log('Canvas size updated:', requiredWidth, 'x', requiredHeight);
                    }, 50);                
                }

                function getLanguageClass(filePath) {
                    const extension = filePath.split('.').pop().toLowerCase();
                    switch (extension) {
                        case 'ts': case 'tsx': return 'typescript';
                        case 'js': case 'jsx': return 'javascript';
                        case 'json': return 'json';
                        case 'html': return 'html';
                        case 'css': return 'css';
                        case 'scss': return 'scss';
                        case 'py': return 'python';
                        case 'md': return 'markdown';
                        case 'java': return 'java';
                        case 'cs': return 'csharp';
                        case 'go': return 'go';
                        case 'cpp': return 'cpp';
                        case 'c': return 'c';
                        case 'php': return 'php';
                        case 'rb': return 'ruby';
                        case 'rs': return 'rust';
                        case 'sh': return 'shell';
                        case 'sql': return 'sql';
                        case 'yaml': case 'yml': return 'yaml';
                        default: return 'plaintext';
                    }
                }

                function escapeHtml(text) {
                    if (typeof text !== 'string') return '';
                    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                }

                function escapeAttr(text) {
                    if (typeof text !== 'string') return '';
                    return text.replace(/&/g, '&amp;')
                               .replace(/</g, '&lt;')
                               .replace(/>/g, '&gt;')
                               .replace(/"/g, '&quot;')
                               .replace(/'/g, '&#039;');
                }

                function truncateRaw(content, maxLength = 150) {
                    if (!content) return '';
                    return content.length > maxLength ? content.substring(0, maxLength) + '...' : content;
                }

                function formatContent(content, maxLength = 150) {
                    if (!content) return '';
                    return escapeHtml(truncateRaw(content, maxLength));
                }
                
                function calculateStablePositions(layoutMode) {
                    const allUniqueFiles = Array.from(new Set(episodes.flatMap(ep => ep.files?.map(f => f.filePath) || [])));
                    filePositions.clear();
                    
                    switch (layoutMode) {
                        case 'spiral':
                            break;
                        case 'folder':
                            return;
                        case 'grid':
                        default:
                            calculateGridPositions(allUniqueFiles);
                            break;
                    }
                }

                function calculateGridPositions(files) {
                    const gridSize = 3;
                    const spacingX = 450;
                    const spacingY = 500;
                    files.forEach((filePath, index) => {
                        const row = Math.floor(index / gridSize);
                        const col = index % gridSize;
                        filePositions.set(filePath, { x: col * spacingX + 50, y: row * spacingY + 50 });
                    });
                }
                
                function calculateFolderPositions(files) {
                    const structure = { files: [], subfolders: {} };
                    folderPositions.clear();

                    const PADDING = 40;
                    const FILE_CARD_WIDTH = 350;
                    const FILE_CARD_HEIGHT_ESTIMATE = 150;
                    const GRID_COLS = 3;

                    files.forEach(filePath => {
                        const parts = filePath.replace(/\\\\/g, '/').split('/');
                        let currentLevel = structure;
                        for (let i = 0; i < parts.length - 1; i++) {
                            const part = parts[i];
                            if (!currentLevel.subfolders[part]) {
                                currentLevel.subfolders[part] = { files: [], subfolders: {} };
                            }
                            currentLevel = currentLevel.subfolders[part];
                        }
                        currentLevel.files.push(filePath);
                    });

                    function layoutNode(node, startX, startY, parentPath = '') {
                        let currentY = startY;
                        let maxWidth = 0;
                        let maxChildWidth = 0;

                        if (node.files && node.files.length > 0) {
                            const numRows = Math.ceil(node.files.length / GRID_COLS);
                            const numCols = Math.min(node.files.length, GRID_COLS);
                            
                            node.files.forEach((filePath, index) => {
                                const row = Math.floor(index / GRID_COLS);
                                const col = index % GRID_COLS;
                                filePositions.set(filePath, {
                                    x: startX + col * (FILE_CARD_WIDTH + PADDING),
                                    y: currentY + row * (FILE_CARD_HEIGHT_ESTIMATE + PADDING)
                                });
                            });
                            
                            const filesHeight = numRows * FILE_CARD_HEIGHT_ESTIMATE + (numRows > 1 ? (numRows - 1) * PADDING : 0);
                            const filesWidth = numCols * FILE_CARD_WIDTH + (numCols > 1 ? (numCols - 1) * PADDING : 0);
                            currentY += filesHeight + PADDING;
                            maxWidth = Math.max(maxWidth, filesWidth);
                            maxChildWidth = Math.max(maxChildWidth, filesWidth);
                        }

                        const subfolderKeys = Object.keys(node.subfolders);
                        for (const name of subfolderKeys) {
                            const fullPath = parentPath ? \`\${parentPath}/\${name}\` : name;
                            const subfolderNode = node.subfolders[name];
                            
                            const { width, height } = layoutNode(subfolderNode, startX, currentY, fullPath);
                            
                            folderPositions.set(fullPath, {
                                x: startX - PADDING,
                                y: currentY - PADDING,
                                width: width + 2 * PADDING,
                                height: height + 2 * PADDING
                            });

                            currentY += height + PADDING;
                            maxWidth = Math.max(maxWidth, width);
                            maxChildWidth = Math.max(maxChildWidth, width);
                        }

                        const totalHeight = currentY - startY;
                        return { width: Math.max(maxWidth, maxChildWidth), height: totalHeight };
                    }

                    layoutNode(structure, PADDING, PADDING);
                }

                function renderEntityContent(entity, displayMode, languageClass, isLastModified = false) {
                    const changeBadge = entity.changeType && entity.changeType !== 'unchanged' 
                        ? \`<span class="change-badge \${entity.changeType}">\${formatChangeType(entity.changeType)}</span>\`
                        : '';
                    
                    const diffButton = (entity.changeType === 'modified' || entity.changeType === 'renamed')
                        ? \`<div class="menu-icon entity-diff-btn" title="${i18n.showChanges}">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                                    <rect x="0.5" y="0.5" width="15" height="15" rx="2" fill="none" stroke="#808080" stroke-width="1"/>
                                    <rect x="2" y="4" width="12" height="3" fill="#F85149" fill-opacity="0.7"/>
                                    <rect x="2" y="9" width="12" height="3" fill="#3FB950" fill-opacity="0.7"/>
                                </svg>
                        </div>\`
                        : '';

                    const isPassiveComment = entity.type === 'comment' || entity.type === 'plaintext';
                    const focusBtnHtml = isPassiveComment ? '' : \`
                                <div class="settings-menu-container">
                                    <div class="menu-icon entity-focus-btn" title="${i18n.focusRelated}" data-entity-label="\${escapeAttr(entity.label)}">
                                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM1.5 8a6.5 6.5 0 1 1 13 0 6.5 6.5 0 0 1-13 0Z"></path><path d="M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"></path></svg>
                                    </div>
                                </div>\`;
                    const collectVersionsMenuItemHtml = isPassiveComment ? '' : \`
                                        <div class="menu-separator"></div>
                                        <div class="menu-item" data-action="collect-versions">${i18n.collectVersions}</div>\`;

                    const contentToShow = entity.changeType === 'deleted' ? (entity.contentBefore || entity.content) : (entity.content || '');
                    const headerHtml = entity.type === 'plaintext' ? '' :
                        \`<div class="entity-header \${entity.changeType === 'deleted' ? 'deleted' : ''}">
                            <div class="entity-label-container" title="\${escapeAttr(entity.label)}">
                                <span class="entity-name-text">
                                    \${escapeHtml(entity.label)}
                                </span>
                                \${changeBadge}
                            </div>
                            
                            <div class="entity-meta-group">
                                \${diffButton} 
                                <span class="entity-type">\${entity.type}</span>

                                \${focusBtnHtml}

                                <div class="settings-menu-container">
                                    <div class="menu-icon element-actions-btn" title="${i18n.elementActions}">
                                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0-5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0 10a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"></path></svg>
                                    </div>
                                    <div class="dropdown-menu element-actions-menu">
                                        <div class="menu-item" data-action="copy-element-content">${i18n.copyContent}</div>
                                        <div class="menu-separator"></div>
                                        <div class="menu-item" data-action="open-at-element">${i18n.openAtElement}</div>
                                        \${collectVersionsMenuItemHtml}
                                    </div>
                                </div>
                            </div>
                        </div>\`;
                    
                    if (entity.changeType === 'deleted' && displayMode !== 'preview' && displayMode !== 'full') {
                        return headerHtml;
                    }

                    const contentPreview = \`<pre class="entity-content no-pan"><code class="language-\${languageClass}">\${formatContent(contentToShow, 100)}</code></pre>\`;
                    const contentFull = \`<pre class="entity-content no-pan"><code class="language-\${languageClass}">\${escapeHtml(contentToShow)}</code></pre>\`;
                    const diffView = \`<div class="diff-view" style="display: none;"></div>\`;

                    switch (displayMode) {
                        case 'title':
                            return entity.type === 'plaintext' ? '' : headerHtml;
                        case 'preview':
                            return \`\${headerHtml}\${contentPreview}\${diffView}\`;
                        case 'full':
                            return \`\${headerHtml}\${contentFull}\${diffView}\`;
                        case 'elements':
                        default:
                            return \`\${headerHtml}\${diffView}\`;
                    }
                }

                function setupDetailsResizer() {
                    const resizer = document.getElementById('navigator-details-resizer');
                    const panel = document.getElementById('navigator-details-panel');
                    const navigatorPanel = document.getElementById('navigator-panel');
                    if (!resizer || !panel || !navigatorPanel) return;
                    
                    const savedHeight = savedSettings.detailsPanelHeight || 220;
                    panel.style.setProperty('--details-panel-height', savedHeight + 'px');

                    if (savedSettings.detailsCollapsed) {
                        panel.classList.add('collapsed');
                    }

                    let isResizing = false;

                    resizer.addEventListener('mousedown', (e) => {
                        if (panel.classList.contains('collapsed')) return;
                        isResizing = true;
                        resizer.classList.add('resizing');
                        document.body.style.cursor = 'row-resize';
                        document.body.style.userSelect = 'none';
                        e.preventDefault();
                        e.stopPropagation();
                    });

                    document.addEventListener('mousemove', (e) => {
                        if (!isResizing) return;
                        
                        const navigatorRect = navigatorPanel.getBoundingClientRect();
                        const newHeight = navigatorRect.bottom - e.clientY;
                        
                        const minHeight = 80;
                        const maxHeight = Math.max(120, navigatorRect.height * 0.8);
                        
                        const clampedHeight = Math.round(Math.max(minHeight, Math.min(newHeight, maxHeight)));
                        panel.style.setProperty('--details-panel-height', clampedHeight + 'px');
                    });

                    document.addEventListener('mouseup', (e) => {
                        if (isResizing) {
                            isResizing = false;
                            resizer.classList.remove('resizing');
                            document.body.style.cursor = '';
                            document.body.style.userSelect = '';
                            
                            const valStr = panel.style.getPropertyValue('--details-panel-height');
                            const finalHeight = parseInt(valStr, 10);
                            if (finalHeight && !isNaN(finalHeight)) {
                                vscode.postMessage({ 
                                    command: 'evolutionMap:saveSetting', 
                                    payload: { key: 'detailsPanelHeight', value: finalHeight } 
                                });
                            }
                        }
                    });
                }

                function setupResizer() {
                    setupNavigatorResizer();
                    setupDetailsResizer();
                }

                function setupNavigatorResizer() {
                    const resizer = document.getElementById('navigator-resizer');
                    const panel = document.getElementById('navigator-panel');
                    const savedWidth = savedSettings.navigatorWidth || 320;
                    panel.style.setProperty('--navigator-width', \`\${savedWidth}px\`);

                    let isResizing = false;

                    resizer.addEventListener('mousedown', (e) => {
                        isResizing = true;
                        document.body.style.cursor = 'col-resize';
                        document.body.style.userSelect = 'none';
                    });

                    document.addEventListener('mousemove', (e) => {
                        if (!isResizing) return;
                        const newWidth = Math.max(150, Math.min(e.clientX, 600));
                        panel.style.setProperty('--navigator-width', \`\${newWidth}px\`);
                    });

                    document.addEventListener('mouseup', (e) => {
                        if (isResizing) {
                            isResizing = false;
                            document.body.style.cursor = '';
                            document.body.style.userSelect = '';
                            const finalWidth = parseInt(panel.style.getPropertyValue('--navigator-width'), 10);
                            vscode.postMessage({ 
                                command: 'evolutionMap:saveSetting', 
                                payload: { key: 'navigatorWidth', value: finalWidth } 
                            });
                            resetView();
                        }
                    });
                }

function renderFileGroup(file, position, episodeIndex) {
    const filePath = file.filePath;
    const fileSettings = fileSpecificSettings.get(filePath) || {};
    const normalizedPath = filePath.replace(/\\\\/g, '/');
    const lastSlash = normalizedPath.lastIndexOf('/');
    const folderPath = lastSlash > -1 ? normalizedPath.substring(0, lastSlash) : '.';
    const folderSettings = folderSpecificSettings.get(folderPath) || {};
    const isTextFile = file.filePath.toLowerCase().endsWith('.md') || (file.entities.length > 0 && file.entities.every(e => e.type === 'plaintext'));

    let displayMode = fileSettings.displayMode || folderSettings.displayMode || globalDisplayMode;

    if (!fileSettings.displayMode && !folderSettings.displayMode) {
        if (globalDisplayMode === 'title') {
            if (globalShowAddedAsFull && file.changeType === 'added') {
                displayMode = 'full';
            } else if (globalShowModifiedAsFull && file.changeType === 'modified') {
                displayMode = 'full';
            }
        }
    }

    if (isTextFile && displayMode === 'elements') {
        displayMode = 'preview';
    }

    const isTitleOnly = displayMode === 'title';
    
    const relativePath = escapeAttr(filePath);
    const containerClass = file.changeType;
    let changeBadgeHtml = '';
    if (file.changeType !== 'unchanged') {
        const badgeClass = file.changeType;
        const badgeText = formatChangeType(file.changeType === 'restored' ? 'restored' : file.changeType);
        changeBadgeHtml = \`<span class="change-badge \${badgeClass}">\${badgeText}</span>\`;
    }

    const lastModified = file.lastModified ? new Date(file.lastModified).toLocaleString() : '';
    const dateHtml = lastModified ? \`<span class="file-date" title="${i18n.time}: \${lastModified}">\${lastModified}</span>\` : '';

    let entitiesToRender = (file.entities || []).map((e, index) => ({ ...e, originalIndex: index }));

    if (!isTextFile) {
        if (globalElementsSortMode === 'status') {
            const statusWeight = { 'renamed': 0, 'modified': 1, 'added': 2, 'deleted': 3, 'unchanged': 4 };
            entitiesToRender.sort((a, b) => {
                const weightA = statusWeight[a.changeType] ?? 4;
                const weightB = statusWeight[b.changeType] ?? 4;
                return weightA - weightB || a.startLine - b.startLine;
            });
        } else if (globalElementsSortMode === 'name') {
            entitiesToRender.sort((a, b) => a.label.localeCompare(b.label));
        } else if (globalElementsSortMode === 'type') {
            const typeOrder = { 'class': 0, 'function': 1, 'variable': 2, 'import': 3, 'unknown': 4 };
            entitiesToRender.sort((a, b) => {
                const typeA = typeOrder[a.type] ?? 4;
                const typeB = typeOrder[b.type] ?? 4;
                return typeA - typeB || a.label.localeCompare(b.label);
            });
        } else {
            entitiesToRender.sort((a, b) => a.startLine - b.startLine);
        }
    }

        let lastType = null;

        const sortEntityArray = (arr) => {
            if (isTextFile) return arr;
            if (globalElementsSortMode === 'status') {
                const statusWeight = { 'renamed': 0, 'modified': 1, 'added': 2, 'deleted': 3, 'unchanged': 4 };
                arr.sort((a, b) => {
                    const weightA = statusWeight[a.changeType] ?? 4;
                    const weightB = statusWeight[b.changeType] ?? 4;
                    return weightA - weightB || (a.startLine || 0) - (b.startLine || 0);
                });
            } else if (globalElementsSortMode === 'name') {
                arr.sort((a, b) => String(a.label || '').localeCompare(String(b.label || '')));
            } else if (globalElementsSortMode === 'type') {
                const typeOrder = { 'class': 0, 'classe': 0, 'function': 1, 'variable': 2, 'import': 3, 'unknown': 4 };
                arr.sort((a, b) => {
                    const typeA = typeOrder[a.type] ?? 4;
                    const typeB = typeOrder[b.type] ?? 4;
                    return typeA - typeB || String(a.label || '').localeCompare(String(b.label || ''));
                });
            } else {
                arr.sort((a, b) => (a.startLine || 0) - (b.startLine || 0));
            }
            return arr;
        };

        const normalizeEntityForRender = (ent) => {
            const copy = { ...ent };
            if (copy.type === 'classe') copy.type = 'class';
            if (file.changeType === 'restored' || file.changeType === 'unchanged') {
                copy.changeType = 'unchanged';
            } else if (file.changeType === 'added' && ent.changeType !== 'modified' && ent.changeType !== 'renamed') {
                copy.changeType = 'unchanged';
            }
            return copy;
        };

        const renderEntityTreeItem = (entity, entityPath, isTopLevel) => {
            const entNorm = normalizeEntityForRender(entity);
            const filterKey = getFilterKeyForEntityType(entNorm.type);
            let hiddenClass = '';
            if (entNorm.type !== 'plaintext' && (entityFilterSettings[filterKey] === false)) {
                hiddenClass = 'hidden';
            }
            const languageClass = getLanguageClass(filePath);
            const entityChangeClass = entNorm.changeType && entNorm.changeType !== 'unchanged' ? entNorm.changeType : '';

            let groupHeader = '';
            if (isTopLevel && globalElementsSortMode === 'type' && entNorm.type !== lastType && !hiddenClass) {
                const typeLabel = (i18n.filterNames && (i18n.filterNames[entNorm.type + 's'] || i18n.filterNames[entNorm.type])) || (entNorm.type.charAt(0).toUpperCase() + entNorm.type.slice(1) + 's');
                groupHeader = \`<div class="entity-group-header" style="padding: 4px 8px; font-size: 10px; font-weight: bold; color: var(--vscode-description-foreground); background: rgba(128,128,128,0.1); margin-top: 4px; border-radius: 2px;">\${typeLabel}</div>\`;
                lastType = entNorm.type;
            }

            // Render classes with children as a pure folder-like collapsible header (never duplicating __init__!)
            const rawChildren = Array.isArray(entity.children) ? entity.children : [];
            if ((entNorm.type === 'class' || entNorm.type === 'classe') && rawChildren.length > 0) {
                const classCollapseKey = \`\${filePath}::\${entNorm.label}\`;
                const flowKeys = activeFlowGraph ? Object.keys(activeFlowGraph.nodes || {}) : [];
                const containsFlowMember = flowKeys.some(k => k.startsWith(\`\${filePath}::\${entityPath}.\`));
                const isCollapsed = collapsedClasses.has(classCollapseKey) && !containsFlowMember;

                const visibleChildren = rawChildren.map((ch, cIdx) => ({ ...ch, _childIndex: cIdx }));
                sortEntityArray(visibleChildren);

                let visibleMemberCount = 0;
                let changedMembers = 0;
                const membersHtml = visibleChildren.map(ch => {
                    const chNorm = normalizeEntityForRender(ch);
                    const chFilterKey = getFilterKeyForEntityType(chNorm.type);
                    const isHiddenByFilter = chNorm.type !== 'plaintext' && (entityFilterSettings[chFilterKey] === false);
                    if (!isHiddenByFilter) {
                        visibleMemberCount++;
                        if (chNorm.changeType && chNorm.changeType !== 'unchanged') changedMembers++;
                    }
                    return renderEntityTreeItem(ch, \`\${entityPath}.\${ch._childIndex}\`, false);
                }).join('');

                const countBadgeClass = changedMembers > 0 ? 'class-count-badge has-changes' : 'class-count-badge';
                const countBadgeText = changedMembers > 0
                    ? \`\${visibleMemberCount} (\${changedMembers} \${i18n.changedShort})\`
                    : \`\${visibleMemberCount}\`;
                const chevron = isCollapsed ? '▸' : '▾';
                const classChangeBadge = entNorm.changeType && entNorm.changeType !== 'unchanged'
                    ? \`<span class="change-badge \${entNorm.changeType}">\${formatChangeType(entNorm.changeType)}</span>\`
                    : '';

                return groupHeader + \`
                    <div class="class-container \${entityChangeClass} \${hiddenClass} \${isCollapsed ? 'class-collapsed' : ''}"
                         data-class-key="\${escapeAttr(classCollapseKey)}">
                        <div class="class-header-row no-pan" data-class-key="\${escapeAttr(classCollapseKey)}" title="\${escapeAttr(entity.label)}">
                            <button type="button" class="class-collapse-btn no-pan" data-class-key="\${escapeAttr(classCollapseKey)}" title="\${escapeAttr(i18n.toggleFolderCollapse)}">\${chevron}</button>
                            <span class="class-title-text">\${escapeHtml(entity.label)}</span>
                            \${classChangeBadge}
                            <span class="class-type-pill">class</span>
                            <span class="\${countBadgeClass}">\${countBadgeText}</span>
                        </div>
                        <div class="class-collapsed-summary no-pan" data-class-key="\${escapeAttr(classCollapseKey)}">
                            \${visibleMemberCount} · \${changedMembers > 0 ? \`\${changedMembers} \${i18n.changedShort}\` : 'members'}
                        </div>
                        <div class="class-members">\${membersHtml}</div>
                    </div>
                \`;
            }

            const entityHtml = \`<div class="entity-item \${entityChangeClass} \${hiddenClass}" 
                data-entity-id="\${escapeAttr(filePath)}-\${entityPath}" 
                data-original-index="\${entityPath}" 
                data-entity-path="\${entityPath}" 
                data-entity-signature="\${escapeAttr(entity.signature)}" 
                data-entity-label="\${escapeAttr(entity.label)}">
                \${renderEntityContent(entNorm, displayMode, languageClass)}
            </div>\`;

            return groupHeader + entityHtml;
        };

        const entitiesHtml = entitiesToRender.map((entity) => renderEntityTreeItem(entity, String(entity.originalIndex), true)).join('') || '';

    const styleAttr = globalLayoutMode !== 'folder' ? \`style="left: \${position.x}px; top: \${position.y}px;"\` : '';

    const entityFilterMenuId = \`entity-filter-menu-\${filePath.replace(/[^a-zA-Z0-9]/g, '_')}\`;
    const entityFilterItems = Object.keys(entityFilterSettings).map(key => {
        const checked = entityFilterSettings[key] ? 'checked' : '';
        return \`<div class="menu-item"><label style="display: block; width: 100%; cursor: pointer;"><input type="checkbox" class="entity-filter-checkbox" data-type="\${key}" \${checked}> \${(i18n.filterNames && i18n.filterNames[key]) || (key.charAt(0).toUpperCase() + key.slice(1))}</label></div>\`;
    }).join('');

    const elementsItemClass = isTextFile ? 'disabled' : '';
    const entitiesContainerStyle = isTitleOnly ? 'display: none;' : '';

    return \`
        <div class="file-group \${containerClass} \${isTitleOnly ? 'display-title-only' : ''}" \${styleAttr} data-file-path="\${filePath}">
            <div class="file-header">
                <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
                    <span class="file-title" title="\${relativePath}">\${relativePath.split('/').pop()}</span>
                    \${dateHtml}
                </div>
                <div style="display: flex; align-items: center;">
                    \${changeBadgeHtml}
                    <div class="settings-menu-container">
                        <div class="menu-icon file-actions-btn" title="${i18n.fileActions}">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM3 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm10 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z"></path></svg>
                        </div>
                        <div class="dropdown-menu file-actions-menu">
                            <div class="menu-item" data-action="copy-content" data-file-path="\${escapeAttr(filePath)}">${i18n.copyContent}</div>
                            <div class="menu-separator"></div>
                            <div class="menu-item" data-action="open-editor" data-file-path="\${escapeAttr(filePath)}" data-track-id="\${escapeAttr(file.trackId)}">${i18n.openInEditor}</div>
                            <div class="menu-item" data-action="open-to-side" data-file-path="\${escapeAttr(filePath)}" data-track-id="\${escapeAttr(file.trackId)}">${i18n.openToSide}</div>
                            <div class="menu-separator"></div>
                            <div class="menu-item" data-action="show-history" data-file-path="\${escapeAttr(filePath)}" data-track-id="\${escapeAttr(file.trackId)}">${i18n.showFileHistory}</div>
                        </div>
                    </div>
                    <div class="settings-menu-container">
                        <div class="menu-icon entity-filter-btn" title="${i18n.filterElements}">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 3.5h16v1H2v-1zm4 4.5h8v1H4v-1zm6 4.5h0v1H6v-1z"></path></svg>
                        </div>
                        <div class="dropdown-menu" id="\${entityFilterMenuId}">
                            <div class="menu-header">${i18n.showElements}</div>
                            \${entityFilterItems}
                        </div>
                    </div>
                    <div class="settings-menu-container">
                        <div class="menu-icon file-settings-btn" title="${i18n.cardSettings}" data-file-path="\${escapeAttr(filePath)}">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0-5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0 10a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"></path></svg>
                        </div>
                        <div class="dropdown-menu file-settings-menu">
                            <div class="menu-header">${i18n.displayMode}</div>
                            <div class="menu-item \${(fileSettings.displayMode === 'title') ? 'selected' : ''}" data-setting="display" data-value="title"><span>${i18n.titleOnly}</span><span class="menu-check">✓</span></div>
                            <div class="menu-item \${elementsItemClass} \${(fileSettings.displayMode === 'elements') ? 'selected' : ''}" data-setting="display" data-value="elements"><span>${i18n.elementsList}</span><span class="menu-check">✓</span></div>
                            <div class="menu-item \${(fileSettings.displayMode === 'preview') ? 'selected' : ''}" data-setting="display" data-value="preview"><span>${i18n.preview}</span><span class="menu-check">✓</span></div>
                            <div class="menu-item \${(fileSettings.displayMode === 'full') ? 'selected' : ''}" data-setting="display" data-value="full"><span>${i18n.fullContent}</span><span class="menu-check">✓</span></div>
                            <div class="menu-separator"></div>
                            <div class="menu-item \${(!fileSettings.displayMode || fileSettings.displayMode === 'inherit') ? 'selected' : ''}" data-setting="display" data-value="inherit"><span>${i18n.inheritFromFolder}</span><span class="menu-check">✓</span></div>
                        </div>
                    </div>
                </div>
            </div>
            <div class="entities-container" style="\${entitiesContainerStyle}">\${entitiesHtml}</div>
        </div>
    \`;
}
    

                function renderFolder(node, path, visibleFiles, episodeIndex) {
                    let finalHtml = '';
                    const subfolderKeys = Object.keys(node.subfolders).sort();
                    for (const name of subfolderKeys) {
                        const fullPath = path ? \`\${path}/\${name}\` : name;
                        finalHtml += renderFolder(node.subfolders[name], fullPath, visibleFiles, episodeIndex);
                    }                    
                    if (node.files && node.files.length > 0) {
                        const label = path || i18n.projectRoot;
                        const folderPathForDataAttr = path || '.';
                        const folderSettings = folderSpecificSettings.get(folderPathForDataAttr) || {};
                        const sortedFilePaths = sortFiles([...node.files], visibleFiles, episodeIndex, folderSettings.sortMode || globalSortMode);

                        // Count total & changed files inside this folder for the compact header badge
                        let changedCount = 0;
                        let containsFlowNode = false;
                        const isOverlayActive = Boolean(activeFlowTarget && activeFlowGraph && flowMode === 'overlay');
                        const flowFilesSet = isOverlayActive
                            ? new Set(Object.values(activeFlowGraph.nodes || {}).map(n => String(n.filePath || '').replace(/\\\\/g, '/')))
                            : null;
                        sortedFilePaths.forEach(filePath => {
                            const epFile = episodes[episodeIndex].files?.find(f => f.filePath === filePath);
                            if (epFile && epFile.changeType && epFile.changeType !== 'unchanged') {
                                changedCount++;
                            }
                            if (flowFilesSet && flowFilesSet.has(String(filePath).replace(/\\\\/g, '/'))) {
                                containsFlowNode = true;
                            }
                        });

                        const isCollapsed = collapsedFolders.has(folderPathForDataAttr) && !containsFlowNode;
                        const countBadgeClass = changedCount > 0 ? 'folder-count-badge has-changes' : 'folder-count-badge';
                        const countBadgeText = changedCount > 0
                            ? \`\${sortedFilePaths.length} (\${changedCount} \${i18n.changedShort})\`
                            : \`\${sortedFilePaths.length}\`;

                        const fileCount = sortedFilePaths.length;
                        const folderCols = fileCount <= 3 ? 1 : fileCount <= 8 ? 2 : fileCount <= 18 ? 3 : 4;
                        let filesHtml = '';
                        if (!isCollapsed) {
                            const colBuckets = Array.from({ length: folderCols }, () => '');
                            let colIdx = 0;
                            sortedFilePaths.forEach(filePath => {
                                const file = visibleFiles.get(filePath);
                                if (file) {
                                    const isInherited = episodes[episodeIndex].files?.find(f => f.filePath === filePath) === undefined;
                                    const fileToRender = isInherited ? { ...file, changeType: 'unchanged' } : file;
                                    colBuckets[colIdx % folderCols] += renderFileGroup(fileToRender, { x: 0, y: 0 }, episodeIndex);
                                    colIdx++;
                                }
                            });
                            filesHtml = colBuckets
                                .filter(bucket => bucket.length > 0)
                                .map(bucket => \`<div class="files-column">\${bucket}</div>\`)
                                .join('');
                        }

                        const collapsedClass = isCollapsed ? 'folder-collapsed' : '';
                        const chevron = isCollapsed ? '▸' : '▾';
                        const bodyHtml = isCollapsed
                            ? \`<div class="folder-collapsed-summary no-pan" data-folder-path="\${escapeAttr(folderPathForDataAttr)}"><span>\${sortedFilePaths.length} \${i18n.filesShort}\${changedCount > 0 ? \` · \${changedCount} \${i18n.changedShort}\` : ''}</span></div>\`
                            : \`<div class="files-section">\${filesHtml}</div>\`;

                        const currentFolderHtml = \`
                            <div class="folder-container \${collapsedClass}" data-folder-path="\${escapeHtml(folderPathForDataAttr)}" data-file-count="\${sortedFilePaths.length}" data-changed-count="\${changedCount}" style="visibility: hidden;">
                                <div class="folder-label no-pan">
                                    <button type="button" class="folder-collapse-btn no-pan" data-folder-path="\${escapeAttr(folderPathForDataAttr)}" title="${i18n.toggleFolderCollapse}">\${chevron}</button>
                                    <span class="folder-label-text">\${escapeHtml(label)}</span>
                                    <span class="\${countBadgeClass}">\${countBadgeText}</span>
                                </div>
                                <div class="folder-content">
                                    <div class="folder-settings-container">
                                        <div class="settings-menu-container">
                                            <div class="menu-icon folder-settings-btn" title="${i18n.folderSettings}">
                                                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM3 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm10 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z"></path></svg>
                                            </div>
                                            <div class="dropdown-menu folder-settings-menu">
                                                <div class="menu-header">${i18n.displayMode}</div>
                                                <div class="menu-item \${(folderSettings.displayMode === 'title') ? 'selected' : ''}" data-setting="display" data-value="title"><span>${i18n.titleOnly}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-item \${(folderSettings.displayMode === 'elements') ? 'selected' : ''}" data-setting="display" data-value="elements"><span>${i18n.elementsList}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-item \${(folderSettings.displayMode === 'preview') ? 'selected' : ''}" data-setting="display" data-value="preview"><span>${i18n.preview}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-item \${(folderSettings.displayMode === 'full') ? 'selected' : ''}" data-setting="display" data-value="full"><span>${i18n.fullContent}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-separator"></div>
                                                <div class="menu-item \${(!folderSettings.displayMode || folderSettings.displayMode === 'inherit') ? 'selected' : ''}" data-setting="display" data-value="inherit"><span>${i18n.inheritFromGlobal}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-separator"></div>
                                                <div class="menu-header">${i18n.sorting}</div>
                                                <div class="menu-item \${(folderSettings.sortMode === 'time-added' || (!folderSettings.sortMode && globalSortMode === 'time-added')) ? 'selected' : ''}" data-setting="sort" data-value="time-added"><span>${i18n.byTimeAdded}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-item \${(folderSettings.sortMode === 'time-modified' || (!folderSettings.sortMode && globalSortMode === 'time-modified')) ? 'selected' : ''}" data-setting="sort" data-value="time-modified"><span>${i18n.byTimeModified}</span><span class="menu-check">✓</span></div>
                                                <div class="menu-item \${(folderSettings.sortMode === 'name' || (!folderSettings.sortMode && globalSortMode === 'name')) ? 'selected' : ''}" data-setting="sort" data-value="name"><span>${i18n.byName}</span><span class="menu-check">✓</span></div>
                                            </div>
                                        </div>
                                    </div>
                                    \${bodyHtml}
                                </div>
                            </div>
                        \`;
                        finalHtml += currentFolderHtml;
                    }
                    return finalHtml;
                }          
                                
                let loadingEpisodeIndex = -1;
                let episodeLoadTimerId = null;

                function hideEpisodeLoadingOverlay() {
                    loadingEpisodeIndex = -1;
                    if (episodeLoadTimerId) {
                        clearInterval(episodeLoadTimerId);
                        episodeLoadTimerId = null;
                    }
                    const overlay = document.getElementById('episode-loading-overlay');
                    if (overlay) overlay.classList.add('hidden');
                }

                function showEpisodeLoadingOverlay(episodeIndex) {
                    loadingEpisodeIndex = episodeIndex;
                    const started = Date.now();
                    if (episodeLoadTimerId) {
                        clearInterval(episodeLoadTimerId);
                        episodeLoadTimerId = null;
                    }
                    const overlay = document.getElementById('episode-loading-overlay');
                    const stageEl = document.getElementById('ep-load-stage');
                    const barEl = document.getElementById('ep-load-bar');
                    const metaEl = document.getElementById('ep-load-meta');
                    if (stageEl) stageEl.textContent = ${JSON.stringify(vscode.l10n.t("Loading episode…"))};
                    if (barEl) barEl.style.width = '10%';
                    if (metaEl) metaEl.textContent = '0.0' + (${JSON.stringify(vscode.l10n.t(" s"))});
                    if (overlay) overlay.classList.remove('hidden');

                    episodeLoadTimerId = setInterval(() => {
                        if (loadingEpisodeIndex !== episodeIndex) {
                            clearInterval(episodeLoadTimerId);
                            episodeLoadTimerId = null;
                            return;
                        }
                        const m = document.getElementById('ep-load-meta');
                        if (m) m.textContent = ((Date.now() - started) / 1000).toFixed(1) + (${JSON.stringify(vscode.l10n.t(" s"))});
                    }, 200);
                }

                function renderLayerContent(episodeIndex) {
                    const layer = document.getElementById(\`layer-\${episodeIndex}\`);
                    if (!layer) {
                        return false;
                    }

                    if (!loadedEpisodes.has(episodeIndex)) {
                        layer.innerHTML = '';
                        showEpisodeLoadingOverlay(episodeIndex);
                        ensureEpisodeLoaded(episodeIndex);
                        return false;
                    }
                    if (loadingEpisodeIndex === episodeIndex) {
                        hideEpisodeLoadingOverlay();
                    }

                    const currentEpisode = episodes[episodeIndex];
                    if (!currentEpisode || !currentEpisode.files) {
                        layer.innerHTML = '';
                        return true;
                    }

                    // If Call Flow focus is active across episodes, recompute graph for this episode
                    if (activeFlowTarget) {
                        recomputeCallFlowForEpisode(episodeIndex);
                    }

                    // In Isolate Flow mode, render the focused 3-column Callers -> Target -> Callees stage
                    if (activeFlowTarget && activeFlowGraph && flowMode === 'isolate') {
                        renderCallFlowIsolate(layer, episodeIndex);
                        renderCallFlowBar();
                        updateCollapseAllButtonLabel();
                        return true;
                    }
                
                    const visibleFiles = new Map(currentEpisode.files.map(f => [f.filePath, resolveSlimFile(f, episodeIndex)]));
                
                    const episodeStructure = { files: [], subfolders: {} };
                    currentEpisode.files.forEach(file => {
                        const parts = file.filePath.replace(/\\\\/g, '/').split('/');
                        let currentLevel = episodeStructure;
                        for (let i = 0; i < parts.length - 1; i++) {
                            const part = parts[i];
                            if (!currentLevel.subfolders[part]) {
                                currentLevel.subfolders[part] = { files: [], subfolders: {} };
                            }
                            currentLevel = currentLevel.subfolders[part];
                        }
                        currentLevel.files.push(file.filePath);
                    });

                    function pruneEmptyFolders(node) {
                        const subfolderKeys = Object.keys(node.subfolders);
                        for (const key of subfolderKeys) {
                            const isSubfolderNotEmpty = pruneEmptyFolders(node.subfolders[key]);
                            if (!isSubfolderNotEmpty) {
                                delete node.subfolders[key];
                            }
                        }
                        const hasFiles = node.files && node.files.length > 0;
                        const hasSubfolders = Object.keys(node.subfolders).length > 0;
                        
                        return hasFiles || hasSubfolders;
                    }                    
                    pruneEmptyFolders(episodeStructure);                    
                    if (globalLayoutMode === 'folder') {
                        const offscreenContainer = document.createElement('div');
                        offscreenContainer.style.position = 'absolute';
                        offscreenContainer.style.visibility = 'hidden';
                        offscreenContainer.style.left = '-10000px';
                        offscreenContainer.className = 'folders-row';
                        document.body.appendChild(offscreenContainer);

                        const folderHtml = renderFolder(episodeStructure, '', visibleFiles, episodeIndex);
                        offscreenContainer.innerHTML = folderHtml;
                
                        layoutAndPositionElements(offscreenContainer, episodeIndex);
                        layer.innerHTML = offscreenContainer.innerHTML;
                        document.body.removeChild(offscreenContainer);

                    } else { 
                        let layerContent = '';
                        visibleFiles.forEach((file, filePath) => {
                            const position = filePositions.get(filePath);
                            if (position) {
                                layerContent += renderFileGroup(file, position, episodeIndex);
                            }
                        });
                        layer.innerHTML = layerContent;
                    }
                    
                    const codeBlocks = Array.from(layer.querySelectorAll('pre code'));
                    if (codeBlocks.length > 0 && window.hljs) {
                        const CHUNK_SIZE = 12;
                        let offset = 0;
                        const highlightChunk = () => {
                            if (!layer.isConnected) {
                                return;
                            }
                            const end = Math.min(offset + CHUNK_SIZE, codeBlocks.length);
                            for (let i = offset; i < end; i++) {
                                try { hljs.highlightElement(codeBlocks[i]); } catch { /* ignore */ }
                            }
                            offset = end;
                            if (offset < codeBlocks.length) {
                                requestAnimationFrame(highlightChunk);
                            }
                        };
                        requestAnimationFrame(highlightChunk);
                    }
                
                    if (globalLayoutMode === 'folder') {
                        layer.querySelectorAll('.folder-label.no-pan').forEach(label => {
                            label.addEventListener('mousedown', (e) => {
                                if (e.target && e.target.closest && e.target.closest('.folder-collapse-btn')) { return; }
                                initializeFolderDrag(e);
                            });
                        });
                    }

                    updateCollapseAllButtonLabel();
                    if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                        applyCallFlowOverlay(layer);
                        if (globalLayoutMode === 'folder') {
                            spreadOverlappingFoldersForOverlay(layer);
                        }
                        renderCallFlowBar();
                    }
                
                    setTimeout(() => {
                        if (globalLayoutMode === 'folder' && !(activeFlowTarget && activeFlowGraph && flowMode === 'isolate')) {
                            if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                spreadOverlappingFoldersForOverlay(layer);
                            } else {
                                layoutAndPositionElements(layer, episodeIndex);
                            }
                        }
                        if (restoredSavedCameraForEpisode === episodeIndex && savedSettings.lastCamera) {
                            const inst = ensurePanzoom(episodeIndex);
                            if (inst) {
                                inst.zoomAbs(0, 0, savedSettings.lastCamera.scale);
                                inst.moveTo(savedSettings.lastCamera.x, savedSettings.lastCamera.y);
                                saveCameraState(episodeIndex);
                                updateZoomIndicator(savedSettings.lastCamera.scale);
                            }
                            autoFittedLayers.add(episodeIndex);
                            restoredSavedCameraForEpisode = null;
                            if (activeFlowTarget && activeFlowGraph) { drawCallFlowArrows(layer); }
                            return;
                        }
                        if (!autoFittedLayers.has(episodeIndex) && !cameraStates.has(episodeIndex)) {
                            if (fitLayerToContent(episodeIndex)) {
                                autoFittedLayers.add(episodeIndex);
                                if (activeFlowTarget && activeFlowGraph) { drawCallFlowArrows(layer); }
                                return;
                            }
                        }
                        restoreCameraState(episodeIndex);
                        if (activeFlowTarget && activeFlowGraph) { drawCallFlowArrows(layer); }
                    }, 80);
                    return true;
                }

                // True 2D Skyline Masonry packing with per-episode persistent folder positions.
                // Once folders in an episode have positions, they NEVER re-shuffle on collapse/expand!
                // Any newly appearing folders are neatly tucked into free pockets around existing ones.
                function layoutAndPositionElements(container, epIndex = currentEpisodeIndex) {
                    const FOLDER_GAP = 40;
                    const topLevelFolders = Array.from(container.children).filter(el => el.classList && el.classList.contains('folder-container'));
                    if (topLevelFolders.length === 0) {
                        updateCanvasSize();
                        return;
                    }

                    const epMap = getEpisodeFolderMap(epIndex);
                    let epMapDirty = false;

                    // 1. Measure actual rendered box of every folder
                    const items = topLevelFolders.map(folder => {
                        folder.style.width = '';
                        const path = folder.dataset.folderPath;
                        const w = Math.max(folder.offsetWidth || 390, 260);
                        const h = Math.max(folder.offsetHeight || 160, 90);
                        const saved = epMap[path] || folderPositions.get(path) || null;
                        return { folder, path, w, h, saved: saved ? { x: saved.x, y: saved.y } : null, x: 0, y: 0 };
                    });

                    const placedRects = [];
                    const autoItems = [];

                    const findLowestYAtX = (x, w, h) => {
                        let y = FOLDER_GAP;
                        let moved = true;
                        let guard = 0;
                        while (moved && guard < 120) {
                            moved = false;
                            guard++;
                            for (let i = 0; i < placedRects.length; i++) {
                                const r = placedRects[i];
                                if (x < r.x + r.w + FOLDER_GAP && x + w + FOLDER_GAP > r.x &&
                                    y < r.y + r.h + FOLDER_GAP && y + h + FOLDER_GAP > r.y) {
                                    y = r.y + r.h + FOLDER_GAP;
                                    moved = true;
                                }
                            }
                        }
                        return y;
                    };

                    // 2. Place every already-positioned folder at its EXACT saved (x, y) — zero re-shuffle!
                    for (const it of items) {
                        if (it.saved) {
                            it.x = it.saved.x;
                            it.y = it.saved.y;
                            placedRects.push({ x: it.x, y: it.y, w: it.w, h: it.h });
                            if (!epMap[it.path]) {
                                epMap[it.path] = { x: Math.round(it.x), y: Math.round(it.y) };
                                epMapDirty = true;
                            }
                        } else {
                            autoItems.push(it);
                        }
                    }

                    // 3. Skyline Masonry pack ONLY newly appearing / unpositioned folders into free pockets
                    if (autoItems.length > 0) {
                        const allItemsForWidth = items;
                        const maxItemW = Math.max(...allItemsForWidth.map(it => it.w));
                        const avgW = allItemsForWidth.reduce((s, it) => s + it.w, 0) / allItemsForWidth.length;
                        const targetCols = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(allItemsForWidth.length * 1.25))));
                        const maxCanvasWidth = Math.max(
                            maxItemW + FOLDER_GAP * 2,
                            Math.min(4600, Math.round(targetCols * (avgW + FOLDER_GAP) + FOLDER_GAP))
                        );

                        for (const it of autoItems) {
                            const candXSet = new Set([FOLDER_GAP]);
                            for (let i = 0; i < placedRects.length; i++) {
                                const rx = placedRects[i].x + placedRects[i].w + FOLDER_GAP;
                                if (rx + it.w <= maxCanvasWidth) {
                                    candXSet.add(rx);
                                }
                                if (placedRects[i].x >= FOLDER_GAP && placedRects[i].x + it.w <= maxCanvasWidth) {
                                    candXSet.add(placedRects[i].x);
                                }
                            }

                            let bestX = FOLDER_GAP;
                            let bestY = Infinity;
                            for (const cx of candXSet) {
                                const cy = findLowestYAtX(cx, it.w, it.h);
                                if (cy < bestY || (cy === bestY && cx < bestX)) {
                                    bestY = cy;
                                    bestX = cx;
                                }
                            }
                            it.x = bestX;
                            it.y = bestY;
                            placedRects.push({ x: bestX, y: bestY, w: it.w, h: it.h });
                            epMap[it.path] = { x: Math.round(bestX), y: Math.round(bestY) };
                            epMapDirty = true;
                        }
                    }

                    for (const it of items) {
                        it.folder.style.left = Math.round(it.x) + 'px';
                        it.folder.style.top = Math.round(it.y) + 'px';
                        it.folder.style.visibility = 'visible';
                    }

                    if (epMapDirty) {
                        persistEpisodeFolderPositions();
                    }

                    updateCanvasSize();
                }

                // Temporary non-destructive overlap spreader for Call Flow Overlay mode:
                // When flow-containing folders auto-expand, temporarily push apart any overlapping folders
                // in the DOM WITHOUT modifying the user's saved episodeFolderPositions.
                function spreadOverlappingFoldersForOverlay(layer) {
                    const FOLDER_GAP = 48;
                    const folders = Array.from(layer.children).filter(el => el.classList && el.classList.contains('folder-container'));
                    if (folders.length <= 1) {
                        updateCanvasSize();
                        return;
                    }

                    // Flow-involved (non-dimmed) folders are placed first so they keep priority positions;
                    // dimmed / collapsed folders yield cleanly around them.
                    const boxes = folders.map(f => ({
                        el: f,
                        x: f.offsetLeft,
                        y: f.offsetTop,
                        w: Math.max(f.offsetWidth || 260, 220),
                        h: Math.max(f.offsetHeight || 80, 60),
                        involved: !f.classList.contains('flow-dimmed')
                    }));

                    boxes.sort((a, b) => {
                        if (a.involved !== b.involved) return a.involved ? -1 : 1;
                        return a.y - b.y || a.x - b.x;
                    });

                    const placed = [];
                    const overlapsAny = (x, y, w, h) => {
                        for (let i = 0; i < placed.length; i++) {
                            const r = placed[i];
                            if (x < r.x + r.w + FOLDER_GAP && x + w + FOLDER_GAP > r.x &&
                                y < r.y + r.h + FOLDER_GAP && y + h + FOLDER_GAP > r.y) {
                                return r;
                            }
                        }
                        return null;
                    };

                    for (const b of boxes) {
                        let x = b.x;
                        let y = b.y;
                        let guard = 0;
                        let hit = overlapsAny(x, y, b.w, b.h);
                        while (hit && guard < 120) {
                            guard++;
                            // Choose the smaller shift: push right past hit OR push down past hit
                            const pushRightX = hit.x + hit.w + FOLDER_GAP;
                            const pushDownY = hit.y + hit.h + FOLDER_GAP;
                            const dx = pushRightX - x;
                            const dy = pushDownY - y;
                            if (dx <= dy && !overlapsAny(pushRightX, y, b.w, b.h)) {
                                x = pushRightX;
                            } else {
                                y = pushDownY;
                            }
                            hit = overlapsAny(x, y, b.w, b.h);
                        }
                        b.x = x;
                        b.y = y;
                        placed.push(b);
                        b.el.style.left = Math.round(b.x) + 'px';
                        b.el.style.top = Math.round(b.y) + 'px';
                        b.el.style.visibility = 'visible';
                    }

                    updateCanvasSize();
                }

                // In-place overlap resolver: keeps the clicked folder anchored at its EXACT (x, y)
                // so expanding a file or class NEVER teleports or jumps the canvas!
                function resolveOverlapsAroundAnchor(layer, anchorFolder) {
                    const FOLDER_GAP = 40;
                    const folders = Array.from(layer.children).filter(el => el.classList && el.classList.contains('folder-container'));
                    if (folders.length <= 1) {
                        updateCanvasSize();
                        return;
                    }

                    const boxes = folders.map(f => ({
                        el: f,
                        x: f.offsetLeft,
                        y: f.offsetTop,
                        w: Math.max(f.offsetWidth || 390, 260),
                        h: Math.max(f.offsetHeight || 160, 90),
                        isAnchor: f === anchorFolder
                    }));

                    // Cascade downward only for folders colliding with the expanded anchor (or with a pushed folder)
                    const queue = anchorFolder ? boxes.filter(b => b.isAnchor) : [boxes[0]];
                    let guard = 0;
                    while (queue.length > 0 && guard < 200) {
                        const src = queue.shift();
                        guard++;
                        for (const other of boxes) {
                            if (other === src || other.isAnchor) continue;
                            const horizOverlap = src.x < other.x + other.w + FOLDER_GAP && src.x + src.w + FOLDER_GAP > other.x;
                            const vertOverlap = src.y < other.y + other.h + FOLDER_GAP && src.y + src.h + FOLDER_GAP > other.y;
                            if (horizOverlap && vertOverlap) {
                                const minTop = src.y + src.h + FOLDER_GAP;
                                if (other.y < minTop) {
                                    other.y = minTop;
                                    other.el.style.top = Math.round(other.y) + 'px';
                                    queue.push(other);
                                }
                            }
                        }
                    }

                    updateCanvasSize();
                }

                window.addEventListener('message', event => {
                    const message = event.data;
                    switch (message.command) {
                        case 'updateData': {
                            const savedEpisodeIndex = currentEpisodeIndex;
                            const savedNodeIndex = activeNodeIndex;                            
                            saveCameraState(savedEpisodeIndex);
                            mapNodes = message.payload.mapNodes;
                            episodes = message.payload.episodes;
                            loadedEpisodes.clear();
                            requestedEpisodes.clear();
                            activeTrackId = message.payload.activeTrackId;
                            activeTrackLineageIds = message.payload.activeTrackLineageIds;
                            if (message.payload.mainstreamTrackId !== undefined) mainstreamTrackId = message.payload.mainstreamTrackId;
                            if (message.payload.mainstreamLineageIds !== undefined) mainstreamLineageIds = message.payload.mainstreamLineageIds;
                            if (message.payload.mainstreamPath !== undefined) mainstreamPath = message.payload.mainstreamPath;
                            
                            const overlay = document.getElementById('loading-overlay');
                            if (overlay) {
                                overlay.classList.add('hidden');
                                setTimeout(() => overlay.remove(), 400);
                            }
                            initialize(!isInitialized ? false : true);
                            break;
                        }
                        case 'episodeLoadProgress': {
                            const { index, stage, done, total, elapsedMs } = message.payload || {};
                            if (typeof index !== 'number' || index !== loadingEpisodeIndex) { break; }
                            const stageEl = document.getElementById('ep-load-stage');
                            const barEl = document.getElementById('ep-load-bar');
                            const metaEl = document.getElementById('ep-load-meta');
                            const stageNames = {
                                replay: i18n.loadingEpisodeReplay,
                                parse: i18n.loadingEpisodeParse,
                                enrich: i18n.loadingEpisodeEnrich
                            };
                            const baseLabel = stageNames[stage] || (${JSON.stringify(vscode.l10n.t("Loading episode…"))});
                            const countTxt = (typeof done === 'number' && typeof total === 'number' && total > 1) ? \` (\${done}/\${total})\` : '';
                            if (stageEl) stageEl.textContent = baseLabel + countTxt;
                            if (barEl && typeof done === 'number' && typeof total === 'number' && total > 0) {
                                let pct = 15;
                                if (stage === 'replay') pct = 10 + Math.round((done / total) * 55);
                                else if (stage === 'parse') pct = 70 + Math.round((done / total) * 15);
                                else if (stage === 'enrich') pct = 85 + Math.round((done / total) * 15);
                                barEl.style.width = Math.max(10, Math.min(100, pct)) + '%';
                            }
                            if (metaEl && typeof elapsedMs === 'number') {
                                metaEl.textContent = (elapsedMs / 1000).toFixed(1) + (${JSON.stringify(vscode.l10n.t(" s"))});
                            }
                            break;
                        }
                        case 'episodeData': {
                            const { index, files, entities } = message.payload || {};
                            if (typeof index !== 'number' || !episodes[index]) { break; }
                            if (loadingEpisodeIndex === index) {
                                hideEpisodeLoadingOverlay();
                            }
                            episodes[index].files = files || [];
                            episodes[index].entities = entities || [];
                            loadedEpisodes.add(index);
                            requestedEpisodes.delete(index);
                            buildFileDataIndex();
                            const layer = document.getElementById('layer-' + index);
                            if (layer && layer.classList.contains('active')) {
                                renderLayerContent(index);
                                layer.dataset.rendered = 'true';
                            }
                            break;
                        }
                        case 'loadingError': {
                            const statusEl = document.getElementById('loading-status-text');
                            const detailsEl = document.getElementById('loading-details');
                            const msg = (message.payload && message.payload.message) || 'unknown error';
                            if (statusEl) statusEl.textContent = (${JSON.stringify(vscode.l10n.t("Map build failed: "))}) + msg;
                            if (detailsEl) detailsEl.textContent = '';
                            break;
                        }
                        case 'loadingProgress': {
                            const { stage, done, total, elapsedMs } = message.payload || {};
                            const statusEl = document.getElementById('loading-status-text');
                            const detailsEl = document.getElementById('loading-details');
                            const barEl = document.getElementById('loading-progress-bar');
                            const labels = {
                                index: ${JSON.stringify(vscode.l10n.t("Reading track index…"))},
                                episodes: ${JSON.stringify(vscode.l10n.t("Building episodes"))},
                                enrich: ${JSON.stringify(vscode.l10n.t("Parsing entities"))},
                                nodes: ${JSON.stringify(vscode.l10n.t("Building map nodes…"))}
                            };
                            const phaseText = labels[stage] || (${JSON.stringify(vscode.l10n.t("Preparing…"))});
                            const counter = (typeof done === 'number' && typeof total === 'number' && total > 1) ? \` \${done}/\${total}\` : '';
                            if (statusEl) statusEl.textContent = phaseText + counter;
                            if (detailsEl && typeof elapsedMs === 'number') {
                                detailsEl.textContent = (${JSON.stringify(vscode.l10n.t("elapsed "))}) + (elapsedMs / 1000).toFixed(1) + (${JSON.stringify(vscode.l10n.t(" s"))});
                            }
                            if (barEl && typeof done === 'number' && typeof total === 'number' && total > 0) {
                                barEl.style.width = Math.max(5, Math.min(100, Math.round(done / total * 100))) + '%';
                            }
                            break;
                        }
                        case 'receiveDiffResult': {
                            const { requestId, patchLines, error } = message.payload;
                            // console.log(\`[Webview] Received diff for #\${requestId}. Lines: \${patchLines?.length}\`);
                            
                            const callback = diffCallbacks.get(requestId);
                            if (callback) {
                                callback(patchLines, error);
                                diffCallbacks.delete(requestId);
                            }
                            break;
                        }
                        case 'receiveCheckpointDetails': {
                            const checkpoint = message.payload.checkpoint;
                            const popup = document.getElementById('element-detail-popup');
                            if (checkpoint && popup) {
                                const titleEl = popup.querySelector('.popup-title');
                                const bodyEl = popup.querySelector('.popup-body');
                                const checkpointDate = new Date(checkpoint.createdAt).toLocaleString();
                                
                                let attachmentsHtml = \`<h4>${i18n.attachments}</h4>\`;
                                if (checkpoint.attachments && checkpoint.attachments.length > 0) {
                                    attachmentsHtml += '<ul>';
                                    checkpoint.attachments.forEach(att => {
                                        attachmentsHtml += \`<li>\${escapeHtml(att.storedFile)}</li>\`;
                                    });
                                    attachmentsHtml += '</ul>';
                                    attachmentsHtml += \`<button class="popup-button" data-checkpoint-id="\${checkpoint.id}">${i18n.openAttachmentsFolder}</button>\`;
                                } else {
                                    attachmentsHtml += \`<p>${i18n.noAttachments}</p>\`;
                                }

                                titleEl.textContent = \`${i18n.checkpoint}: \${checkpoint.name}\`;
                                bodyEl.innerHTML = \`
                                    <div class="checkpoint-details-popup">
                                        <p style="font-size: 11px; color: var(--vscode-description-foreground); margin-top: 5px;">${i18n.createdAt}: \${checkpointDate}</p>
                                        <h4>${i18n.comment}</h4>
                                        <p>\${escapeHtml(checkpoint.comment || i18n.noComment)}</p>
                                        <hr>
                                        \${attachmentsHtml}
                                    </div>
                                \`;
                                popup.classList.remove('hidden');
                            }
                            break;
                        }
                        case 'receiveSearchResults': {
                            // console.log(\`Search results for query "\${message.payload.query}":\`, message.payload.results);
                            focusedEntities = message.payload.results;
                            currentFocusLabel = message.payload.query; 
                            applyFocusMode();
                            break;
                        }
                        case 'receiveElementHistory': {
                            const { versions, entitySignature, filePath } = message.payload;
                            const popup = document.getElementById('element-detail-popup');
                            
                            if (versions && popup) {
                                const titleEl = popup.querySelector('.popup-title');
                                const bodyEl = popup.querySelector('.popup-body');

                                titleEl.textContent = \`${i18n.history}: \${entitySignature}\`;
                                
                                if (versions.length === 0) {
                                    bodyEl.innerHTML = '<div style="padding: 20px; text-align: center; color: var(--vscode-description-foreground);">' + i18n.noRecordedHistory + '</div>';
                                    popup.classList.remove('hidden');
                                    return;
                                }

                                let versionsHtml = '<div class="version-history-container">';
                                
                                versions.forEach((version, index) => {
                                    const versionDate = new Date(version.timestamp).toLocaleString();
                                    const trackName = version.trackName || i18n.unknownTrack;
                                    
                                    const diffButtonHtml = (index > 0)
                                        ? \`<div class="menu-icon entity-diff-btn" title="${i18n.showChanges}" data-version-index="\${index}">
                                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                                                <rect x="0.5" y="0.5" width="15" height="15" rx="2" fill="none" stroke="#808080" stroke-width="1"/>
                                                <rect x="2" y="4" width="12" height="3" fill="#F85149" fill-opacity="0.7"/>
                                                <rect x="2" y="9" width="12" height="3" fill="#3FB950" fill-opacity="0.7"/>
                                            </svg>
                                        </div>\`
                                        : '';

                                    const copyButtonHtml = \`
                                        <div class="menu-icon copy-version-btn" title="${i18n.copyContent}" data-version-index="\${index}">
                                            <svg
                                                xmlns="http://www.w3.org/2000/svg"
                                                width="16"
                                                height="16"
                                                viewBox="0 0 24 24"
                                                fill="none"
                                                stroke="currentColor"
                                                stroke-width="1.75"
                                                stroke-linecap="round"
                                                stroke-linejoin="round"
                                                >
                                                <path d="M7 7m0 2.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667z" />
                                                <path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1" />
                                            </svg>
                                        </div>\`;

                                    const isOpen = index === versions.length - 1 ? 'open' : '';
                                    
                                    let badgeClass = 'modified';
                                    if (version.changeType === 'added') badgeClass = 'added';
                                    else if (version.changeType === 'deleted') badgeClass = 'deleted';
                                    else if (version.changeType === 'renamed') badgeClass = 'renamed';

                                    versionsHtml += \`
                                        <div class="version-item">
                                            <details \${isOpen}>
                                                <summary>
                                                    <div class="version-summary" style="display: flex; align-items: center; gap: 10px; width: 100%;">
                                                        <span style="font-weight:bold; min-width: 20px;">#\${index + 1}</span> 
                                                        <span style="opacity:0.8; font-size: 14px;">\${versionDate}</span> 
                                                        <span class="detail-item-badge \${badgeClass}">\${formatChangeType(version.changeType)}</span>
                                                        <span style="margin-left:auto; margin-right: 10px; font-size: 14px; opacity: 0.8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 150px;">\${escapeHtml(trackName)}</span>
                                                    </div>
                                                    <div style="display: flex; align-items: center; gap: 5px;">
                                                        \${diffButtonHtml}
                                                        \${copyButtonHtml}
                                                    </div>
                                                </summary>
                                                <div class="version-content">
                                                    <div class="original-content-container">
                                                        <pre><code class="language-\${getLanguageClass(filePath)}">\${escapeHtml(version.content || '')}</code></pre>
                                                    </div>
                                                    <div class="diff-view" style="display: none;"></div>
                                                </div>
                                            </details>
                                        </div>
                                    \`;
                                });
                                versionsHtml += '</div>';

                                bodyEl.innerHTML = versionsHtml;
                                
                                bodyEl.querySelectorAll('pre code').forEach(block => {
                                    if (window.hljs) window.hljs.highlightElement(block);
                                });

                                bodyEl.querySelectorAll('.entity-diff-btn').forEach(button => {
                                    button.addEventListener('click', (e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        
                                        const btn = e.currentTarget;
                                        const indexStr = btn.dataset.versionIndex;
                                        if (!indexStr) return;
                                        const index = parseInt(indexStr, 10);
                                        
                                        const currentVersion = versions[index];
                                        const prevVersion = versions[index - 1];
                                        
                                        const details = btn.closest('details');
                                        if (!details) return;
                                        
                                        const diffContainer = details.querySelector('.diff-view');
                                        const originalContainer = details.querySelector('.original-content-container');

                                        if (diffContainer.style.display === 'none') {
                                            details.open = true;
                                            btn.style.backgroundColor = 'var(--vscode-toolbar-activeBackground, rgba(90, 93, 94, 0.31))';
                                            diffContainer.innerHTML = '<span style="color: var(--vscode-descriptionForeground); font-size: 11px;">' + i18n.loadingDiff + '</span>';
                                            diffContainer.style.display = 'block';
                                            originalContainer.style.display = 'none';

                                            const prevContent = prevVersion ? (prevVersion.content || '') : '';
                                            const currContent = currentVersion ? (currentVersion.content || '') : '';

                                            requestDiff(prevContent, currContent, (patchLines, error) => {
                                                if (error) {
                                                    diffContainer.innerHTML = '<span style="color: var(--vscode-errorForeground); font-size: 11px;">' + i18n.errorLoadingDiff + '</span>';
                                                    return;
                                                }
                                                try {
                                                    const lang = getLanguageClass(filePath);
                                                    const html = renderDiffContext(prevContent, patchLines, lang);
                                                    diffContainer.innerHTML = html;
                                                } catch (renderErr) {
                                                    console.error('renderDiffContext failed:', renderErr);
                                                    diffContainer.innerHTML = '<span style="color: var(--vscode-errorForeground); font-size: 11px;">' + i18n.errorLoadingDiff + '</span>';
                                                }
                                            });
                                        } else {
                                            btn.style.backgroundColor = '';
                                            diffContainer.style.display = 'none';
                                            originalContainer.style.display = 'block';
                                        }
                                    });
                                });

                                bodyEl.querySelectorAll('.copy-version-btn').forEach(button => {
                                    button.addEventListener('click', (e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        const btn = e.currentTarget;
                                        const indexStr = btn.dataset.versionIndex;
                                        if (!indexStr) return;
                                        
                                        const index = parseInt(indexStr, 10);
                                        const version = versions[index];
                                        if (version && version.content) {
                                            navigator.clipboard.writeText(version.content);
                                            const originalIcon = btn.innerHTML;
                                            btn.innerHTML = '<span style="font-size: 10px;">Copied!</span>';
                                            setTimeout(() => { btn.innerHTML = originalIcon; }, 1500);
                                        }
                                    });
                                });

                                popup.classList.remove('hidden');
                            }
                            break;
                        }
                        
                    }
                });


                const detailsPanel = document.getElementById('navigator-details-panel');
                if (detailsPanel) {
                    detailsPanel.addEventListener('click', (e) => {
                        const target = e.target;
                        
                        if (target.closest('#navigator-details-header')) {
                            detailsPanel.classList.toggle('collapsed');
                            const isCollapsed = detailsPanel.classList.contains('collapsed');
                            vscode.postMessage({
                                command: 'evolutionMap:saveSetting',
                                payload: { key: 'detailsCollapsed', value: isCollapsed }
                            });
                            return;
                        }

                        const actionsButton = target.closest('.detail-actions-btn');
                        if (actionsButton) {
                            e.stopPropagation();
                            document.querySelectorAll('.dropdown-menu.show').forEach(m => {
                                if (!actionsButton.contains(m)) m.classList.remove('show');
                            });
                            const menu = actionsButton.closest('.settings-menu-container').querySelector('.dropdown-menu');
                            menu.classList.toggle('show');
                            return;
                        }

                        const menuItem = target.closest('.detail-actions-menu .menu-item');
                        if (menuItem) {
                            e.stopPropagation();
                            const action = menuItem.dataset.action;
                            const detailItem = menuItem.closest('.detail-item');
                            const filePath = detailItem.dataset.filePath;
                            const trackId = detailItem.dataset.trackId;

                            if (action === 'center') {
                                centerOnFp(filePath);
                            } else if (action === 'open-editor') {
                                vscode.postMessage({
                                    command: 'chronex:evolutionMap.openFile',
                                    payload: { filePath, trackId, episodeIndex: currentEpisodeIndex, side: false }
                                });
                            } else if (action === 'show-history') {
                                vscode.postMessage({
                                    command: 'chronex:evolutionMap.showHistory',
                                    payload: { filePath, trackId }
                                });
                            }
                            document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                            return;
                        }

                        const detailItem = target.closest('.detail-item');
                        if (detailItem) {
                            e.stopPropagation();
                            const filePath = detailItem.dataset.filePath;
                            centerOnFp(filePath);
                            return;
                        }
                    });
                }

                function updateEpisodeView(episodeIndex) {
                    const activeNode = mapNodes[activeNodeIndex];
                    if (!activeNode) {
                        console.warn("updateEpisodeView called but activeNode is null for index:", activeNodeIndex);
                        return;
                    }

                    const mainCanvas = document.getElementById('main-canvas');
                    const isNeutral = activeNode.type !== 'EPISODE_START';
                    if (mainCanvas) {
                        if (isNeutral) {
                            mainCanvas.classList.add('neutral-view');
                        } else {
                            mainCanvas.classList.remove('neutral-view');
                        }
                    }

                    const welcomeScreen = document.getElementById('welcome-screen');
                    const welcomeBtn = document.getElementById('welcome-first-episode-btn');
                    const welcomeResumeBtn = document.getElementById('welcome-resume-btn');
                    if (welcomeBtn) {
                        const hasEpisodes = mapNodes.some(n => n.type === 'EPISODE_START');
                        welcomeBtn.style.display = hasEpisodes ? '' : 'none';
                    }
                    if (welcomeResumeBtn) {
                        const resumeIdx = findSavedResumeNodeIndex();
                        welcomeResumeBtn.classList.toggle('hidden', resumeIdx === -1);
                    }

                    if (episodeIndex === -1) {
                        hideEpisodeLoadingOverlay();
                        clearCallFlowCanvas();
                        panzoomInstances.forEach(inst => { try { inst.pause(); } catch {} });
                        document.querySelectorAll('.canvas-layer').forEach(l => l.classList.remove('active'));
                        if (welcomeScreen) {
                            welcomeScreen.classList.remove('hidden');
                        }
                        document.getElementById('episode-counter').textContent = formatNodeLabel(activeNode.label);
                        document.getElementById('episode-time').textContent = new Date(activeNode.timestamp).toLocaleString();
                        return;
                    }

                    if (welcomeScreen) {
                        welcomeScreen.classList.add('hidden');
                    }
                    if (loadedEpisodes.has(episodeIndex)) {
                        hideEpisodeLoadingOverlay();
                    }
                
                    saveCameraState(currentEpisodeIndex);
                    document.querySelectorAll('.canvas-layer').forEach(l => l.classList.remove('active'));
                    
                    const newActiveLayer = document.getElementById(\`layer-\${episodeIndex}\`);
                    if (newActiveLayer) {
                        newActiveLayer.classList.add('active');
                        if (!newActiveLayer.dataset.rendered) {
                             // данные эпизода ещё едут: пометку «нарисован» ставим только после отрисовки
                             if (renderLayerContent(episodeIndex)) {
                                 newActiveLayer.dataset.rendered = "true";
                             }
                        }
                    }
                    activatePanzoomForEpisode(episodeIndex);
                    
                    if (isNeutral) {
                        document.getElementById('episode-counter').textContent = formatNodeLabel(activeNode.label);
                        document.getElementById('episode-time').textContent = new Date(activeNode.timestamp).toLocaleString();
                    } else {
                        const episode = episodes[episodeIndex];
                        if (episode) {
                            document.getElementById('episode-counter').textContent = \`${i18n.episodeWord} \${episodeIndex + 1}/\${episodes.length}\`;
                            const startTime = new Date(episode.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            const endTime = new Date(episode.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            const eventDate = new Date(episode.startTime).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });
                            document.getElementById('episode-time').textContent = \`\${eventDate} (\${startTime} - \${endTime})\`;
                        }
                    }
                    
                    currentEpisodeIndex = episodeIndex;
                    restoreCameraState(currentEpisodeIndex);
                }

                function ensurePanzoom(index) {
                    if (index === undefined || index === null || index < 0) { return null; }
                    let instance = panzoomInstances.get(index);
                    if (instance) { return instance; }
                    const layer = document.getElementById(\`layer-\${index}\`);
                    if (!layer || typeof panzoom === 'undefined') { return null; }

                    instance = panzoom(layer, {
                        maxZoom: 2.5, minZoom: 0.03,
                        smoothScroll: false,
                        beforeMouseDown: (e) => {
                            // Let our dedicated RMB drag handler pan on button === 2 without panzoom interfering
                            if (e.button === 2) return true;
                            return false;
                        },
                        filterTarget: (e) => { return e.target.closest('.no-pan'); },
                        beforeWheel: (e) => {
                            if ((e.altKey || e.ctrlKey) && e.target && e.target.closest) {
                                const scrollable = e.target.closest('.diff-view, .entity-content, .version-diff-container');
                                if (scrollable) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const deltaY = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
                                    const deltaX = e.deltaMode === 1 ? e.deltaX * 32 : e.deltaX;
                                    if (e.shiftKey) {
                                        scrollable.scrollLeft += deltaY;
                                    } else {
                                        scrollable.scrollTop += deltaY;
                                        if (deltaX) {
                                            scrollable.scrollLeft += deltaX;
                                        }
                                    }
                                    return true;
                                }
                            }
                            return false;
                        }
                    });

                    const savedState = cameraStates.get(index);
                    if (savedState) {
                        instance.zoomAbs(0, 0, savedState.scale);
                        instance.moveTo(savedState.x, savedState.y);
                    } else {
                        instance.zoomAbs(0, 0, 1);
                        instance.moveTo(0, 0);
                    }

                    instance.on('transform', () => {
                        if (cachedFlowArrowGeometry.length > 0) {
                            schedulePaintCallFlowCanvas();
                        }
                    });
                    instance.on('panend', () => {
                        saveCameraState(index);
                        schedulePersistCamera(index);
                        if (cachedFlowArrowGeometry.length > 0) {
                            schedulePaintCallFlowCanvas();
                        }
                    });
                    instance.on('zoom', () => {
                        const tr = instance.getTransform();
                        if (tr) updateZoomIndicator(tr.scale);
                        if (cachedFlowArrowGeometry.length > 0) {
                            schedulePaintCallFlowCanvas();
                        }
                    });
                    instance.on('zoomend', () => {
                        saveCameraState(index);
                        schedulePersistCamera(index);
                        if (cachedFlowArrowGeometry.length > 0) {
                            schedulePaintCallFlowCanvas();
                        }
                    });

                    panzoomInstances.set(index, instance);
                    return instance;
                }

                function activatePanzoomForEpisode(episodeIndex) {
                    panzoomInstances.forEach((inst, idx) => {
                        if (idx !== episodeIndex) {
                            try { inst.pause(); } catch {}
                        }
                    });
                    const activeInstance = ensurePanzoom(episodeIndex);
                    if (activeInstance) {
                        activeInstance.resume();
                    }
                }

                function saveCameraState(index) {
                    const instance = panzoomInstances.get(index);
                    if (instance) {
                        cameraStates.set(index, instance.getTransform());
                    }
                }

                const autoFittedLayers = new Set();
                function fitLayerToContent(index) {
                    const instance = ensurePanzoom(index);
                    const layer = document.getElementById(\`layer-\${index}\`);
                    const container = document.getElementById('main-canvas-container');
                    if (!instance || !layer || !container) return false;

                    const isOverlayFlow = Boolean(activeFlowTarget && activeFlowGraph && flowMode === 'overlay');
                    let items = null;
                    if (isOverlayFlow) {
                        const flowEntities = layer.querySelectorAll('.entity-item.flow-target, .entity-item.flow-caller, .entity-item.flow-callee, .entity-item.flow-both');
                        if (flowEntities && flowEntities.length > 0) {
                            items = flowEntities;
                        } else {
                            const flowFiles = layer.querySelectorAll('.file-group:not(.flow-dimmed)');
                            if (flowFiles && flowFiles.length > 0) {
                                items = flowFiles;
                            } else {
                                const flowFolders = layer.querySelectorAll('.folder-container:not(.flow-dimmed)');
                                if (flowFolders && flowFolders.length > 0) items = flowFolders;
                            }
                        }
                    }
                    if (!items || items.length === 0) {
                        items = layer.querySelectorAll('.flow-isolate-stage, .folder-container, .file-group');
                    }
                    if (!items || items.length === 0) return false;

                    const containerRect = container.getBoundingClientRect();
                    if (containerRect.width <= 0 || containerRect.height <= 0) return false;

                    const layerRect = layer.getBoundingClientRect();
                    const curTransform = instance.getTransform();
                    const curScale = (curTransform && curTransform.scale) || 1;

                    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                    items.forEach(el => {
                        const r = el.getBoundingClientRect();
                        if (r.width === 0 && r.height === 0) return;
                        const x1 = (r.left - layerRect.left) / curScale;
                        const y1 = (r.top - layerRect.top) / curScale;
                        const x2 = (r.right - layerRect.left) / curScale;
                        const y2 = (r.bottom - layerRect.top) / curScale;
                        if (x1 < minX) minX = x1;
                        if (y1 < minY) minY = y1;
                        if (x2 > maxX) maxX = x2;
                        if (y2 > maxY) maxY = y2;
                    });

                    // Fallback to all layer items if every flow entity happened to be inside a collapsed container
                    if ((!isFinite(minX) || !isFinite(maxX)) && isOverlayFlow) {
                        const fallbackItems = layer.querySelectorAll('.folder-container:not(.flow-dimmed), .folder-container, .file-group');
                        fallbackItems.forEach(el => {
                            const r = el.getBoundingClientRect();
                            if (r.width === 0 && r.height === 0) return;
                            const x1 = (r.left - layerRect.left) / curScale;
                            const y1 = (r.top - layerRect.top) / curScale;
                            const x2 = (r.right - layerRect.left) / curScale;
                            const y2 = (r.bottom - layerRect.top) / curScale;
                            if (x1 < minX) minX = x1;
                            if (y1 < minY) minY = y1;
                            if (x2 > maxX) maxX = x2;
                            if (y2 > maxY) maxY = y2;
                        });
                    }

                    if (!isFinite(minX) || !isFinite(maxX)) return false;

                    const contentW = Math.max(1, maxX - minX);
                    const contentH = Math.max(1, maxY - minY);
                    const padX = isOverlayFlow ? 84 : 48;
                    const padTop = isOverlayFlow ? 96 : 48;
                    const padBottom = isOverlayFlow ? 56 : 48;
                    const availW = Math.max(100, containerRect.width - padX * 2);
                    const availH = Math.max(100, containerRect.height - padTop - padBottom);
                    const fitScale = Math.min(
                        1.0,
                        Math.max(0.03, Math.min(availW / contentW, availH / contentH))
                    );

                    const targetX = padX + (availW - contentW * fitScale) / 2 - minX * fitScale;
                    const targetY = padTop + (availH - contentH * fitScale) / 2 - minY * fitScale;

                    instance.zoomAbs(0, 0, fitScale);
                    instance.moveTo(targetX, targetY);
                    saveCameraState(index);
                    updateZoomIndicator(fitScale);
                    return true;
                }

                function restoreCameraState(index) {
                    const instance = panzoomInstances.get(index);
                    const layer = document.getElementById(\`layer-\${index}\`);
                    if (!instance || !layer) return;

                    const savedState = cameraStates.get(index);
                    if (savedState) {
                        instance.zoomAbs(0, 0, savedState.scale);
                        instance.moveTo(savedState.x, savedState.y);
                        updateZoomIndicator(savedState.scale);
                    } else {
                        fitLayerToContent(index);
                    }
                }
                
                function sortFiles(filePaths, visibleFiles, episodeIndex, sortMode = globalSortMode) {
                    const sortedFiles = [...filePaths];
                    
                    switch (sortMode) {
                        case 'time-added':
                            sortedFiles.sort((a, b) => {
                                const timeA = getFirstAppearanceTime(a, episodeIndex);
                                const timeB = getFirstAppearanceTime(b, episodeIndex);
                                return timeB - timeA;
                            });
                            break;
                            
                        case 'time-modified':
                            sortedFiles.sort((a, b) => {
                                const fileA = visibleFiles.get(a);
                                const fileB = visibleFiles.get(b);
                                const timeA = fileA?.lastModified || 0;
                                const timeB = fileB?.lastModified || 0;
                                return timeB - timeA;
                            });
                            break;
                            
                        case 'name':
                        default:
                            sortedFiles.sort((a, b) => a.localeCompare(b));
                            break;
                    }
                    
                    return sortedFiles;
                }

                function getFileContentFromEpisode(filePath, episodeIndex) {
                    const fileState = getVisibleFileState(filePath, episodeIndex);
                    return fileState?.contentAfter ?? null;
                }

                // Эпизоды приходят манифестом: только пути и типы изменений.
                // Содержимое конкретного эпизода досылает хост по клику — иначе на большой истории
                // в страницу уезжают сотни мегабайт и она не успевает разобраться.
                const loadedEpisodes = new Set();
                const requestedEpisodes = new Set();

                function ensureEpisodeLoaded(index) {
                    if (loadedEpisodes.has(index) || requestedEpisodes.has(index)) { return; }
                    requestedEpisodes.add(index);
                    vscode.postMessage({ command: 'evolutionMap:loadEpisode', payload: { index, onlyChanges: showOnlyChanges } });
                }

                function reloadCurrentEpisode() {
                    const idx = currentEpisodeIndex;
                    if (idx < 0) { return; }
                    loadedEpisodes.delete(idx);
                    requestedEpisodes.delete(idx);
                    const layer = document.getElementById('layer-' + idx);
                    if (layer) { layer.dataset.rendered = ''; }
                    renderLayerContent(idx);
                }

                function updateFilesModeLabel() {
                    const label = document.getElementById('files-mode-label');
                    if (label) { label.textContent = showOnlyChanges ? i18n.filesModeChanges : i18n.filesModeAll; }
                }

                // Индекс содержимого: путь файла → эпизоды, где лежит его текст и разбор.
                // Неизменные файлы приходят «худыми» (slim) — текст берём из ближайшего предыдущего эпизода.
                let fileDataIndex = new Map();

                function buildFileDataIndex() {
                    fileDataIndex = new Map();
                    episodes.forEach((ep, i) => {
                        (ep.files || []).forEach(f => {
                            if (f.slim) { return; }
                            let arr = fileDataIndex.get(f.filePath);
                            if (!arr) { arr = []; fileDataIndex.set(f.filePath, arr); }
                            arr.push({ index: i, file: f });
                        });
                    });
                }

                function resolveSlimFile(file, episodeIndex) {
                    if (!file || !file.slim) { return file; }
                    const arr = fileDataIndex.get(file.filePath);
                    if (!arr) { return file; }
                    let source = null;
                    for (let k = arr.length - 1; k >= 0; k--) {
                        if (arr[k].index <= episodeIndex) { source = arr[k].file; break; }
                    }
                    if (!source) { return file; }
                    return {
                        ...source,
                        changeType: 'unchanged',
                        lastModified: file.lastModified,
                        entities: (source.entities || []).map(e => ({ ...e, changeType: 'unchanged' }))
                    };
                }

                function getVisibleFileState(filePath, episodeIndex) {
                    const episode = episodes[episodeIndex];
                    if (!episode || !episode.files) {
                        return null;
                    }
                    return resolveSlimFile(episode.files.find(f => f.filePath === filePath), episodeIndex);
                }

                function getFirstAppearanceTime(filePath, currentEpisodeIndex) {
                    const episode = episodes[currentEpisodeIndex];
                    const file = episode?.files.find(f => f.filePath === filePath);
                    if (file?.changeType === 'added') {
                        return episode.endTime;
                    }
                    return file?.lastModified || 0;
                }

                
                function focusEntity(element) {
                    element.classList.add('focused');
                    focusedEntityElement = element;

                    const filePath = element.closest('.file-group')?.dataset.filePath;
                    const entityPath = element.dataset.entityPath || element.dataset.originalIndex;

                    if (!filePath || !entityPath) return;
                    
                    const fileState = getVisibleFileState(filePath, currentEpisodeIndex);
                    const entity = resolveEntityByPath(fileState, entityPath);
                    
                    if (entity) {
                        let codeBlock = element.querySelector('.entity-content code');
                        
                        let isNewBlock = false;
                        if (!codeBlock) {
                            isNewBlock = true;
                            const pre = document.createElement('pre');
                            pre.className = 'entity-content no-pan';
                            const code = document.createElement('code');
                            pre.appendChild(code);
                            element.appendChild(pre);
                            codeBlock = code;
                        }
                        
                        if (codeBlock) {
                            const fullContent = entity.content || '';
                            const language = getLanguageClass(filePath);
                            
                            const highlighted = hljs.highlight(fullContent, { language: language, ignoreIllegals: true });
                            codeBlock.innerHTML = highlighted.value;
                            
                            if (isNewBlock) {
                                try { hljs.highlightElement(codeBlock); } catch {}
                            }
                            if (activeFlowGraph) {
                                const info = activeFlowGraph.nodes && activeFlowGraph.nodes[element.dataset.flowKey];
                                if (info && (info.role === 'caller' || info.role === 'both')) {
                                    highlightSearchMatches(element, info.viaSymbol || activeFlowGraph.targetName, true, 'search-match-highlight');
                                } else if (info && info.role === 'target') {
                                    activeFlowGraph.callees.filter(c => c.depth === 1).slice(0, 12).forEach(c => {
                                        if (c.name) highlightSearchMatches(element, c.name, true, 'flow-callee-highlight');
                                    });
                                }
                            }
                        }
                    }
                    if (activeFlowTarget && activeFlowGraph) {
                        const activeLayer = document.querySelector('.canvas-layer.active');
                        if (activeLayer) requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                    }
                }

                function defocusEntity(element) {
                    element.classList.remove('focused');
                    focusedEntityElement = null;

                    const fileGroup = element.closest('.file-group');
                    const filePath = fileGroup?.dataset.filePath;
                    const entityPath = element.dataset.entityPath || element.dataset.originalIndex;

                    if (!filePath || !entityPath) return;
                    
                    const fileSettings = fileSpecificSettings.get(filePath) || {};
                    const normalizedPath = filePath.replace(/\\\\/g, '/');
                    const lastSlash = normalizedPath.lastIndexOf('/');
                    const folderPath = lastSlash > -1 ? normalizedPath.substring(0, lastSlash) : '.';
                    const folderSettings = folderSpecificSettings.get(folderPath) || {};
                    const displayMode = fileSettings.displayMode || folderSettings.displayMode || globalDisplayMode;
                    
                    const fileState = getVisibleFileState(filePath, currentEpisodeIndex);
                    const entity = resolveEntityByPath(fileState, entityPath);
                    if (!entity) return;
                    
                    const language = getLanguageClass(filePath);
                    let codeBlock = element.querySelector('.entity-content code');

                    if (activeFlowGraph && element.dataset.flowKey) {
                        const info = activeFlowGraph.nodes && activeFlowGraph.nodes[element.dataset.flowKey];
                        if (info && codeBlock) {
                            const snippet = info.role === 'target'
                                ? (entity.content || '')
                                : extractFocusedSnippet(entity.content || '', info.viaSymbol || activeFlowGraph.targetName, 9);
                            const highlighted = hljs.highlight(snippet, { language: language, ignoreIllegals: true });
                            codeBlock.innerHTML = highlighted.value;
                            if (info.role === 'caller' || info.role === 'both') {
                                highlightSearchMatches(element, info.viaSymbol || activeFlowGraph.targetName, true, 'search-match-highlight');
                            } else if (info.role === 'target') {
                                activeFlowGraph.callees.filter(c => c.depth === 1).slice(0, 12).forEach(c => {
                                    if (c.name) highlightSearchMatches(element, c.name, true, 'flow-callee-highlight');
                                });
                            }
                            const activeLayer = document.querySelector('.canvas-layer.active');
                            if (activeLayer) requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                            return;
                        }
                    }

                    if (displayMode === 'elements' || displayMode === 'title') {
                        if (globalDefocusBehavior === 'header') {
                            const contentContainer = element.querySelector('.entity-content');
                            if (contentContainer) {
                                contentContainer.remove();
                            }
                            return;
                        } else {
                            if (!codeBlock) return;
                            const contentToShow = truncateRaw(entity.content, 100);
                            const highlighted = hljs.highlight(contentToShow, { language: language, ignoreIllegals: true });
                            codeBlock.innerHTML = highlighted.value;
                        }
                    } else {
                        if (!codeBlock) return;
                        let contentToShow = '';
                        if (displayMode === 'preview') {
                            contentToShow = truncateRaw(entity.content, 100);
                        } else {
                            contentToShow = entity.content || '';
                        }
                        const highlighted = hljs.highlight(contentToShow, { language: language, ignoreIllegals: true });
                        codeBlock.innerHTML = highlighted.value;
                    }
                }

                function setupDisplayModeHandlers() {
                    document.addEventListener('click', function(e) {
                        const fileHeader = e.target.closest('.file-header');
                        if (fileHeader && !e.target.closest('.menu-icon, .dropdown-menu')) {
                            setTimeout(() => {
                                if (currentFocusLabel) {
                                    const fileGroup = fileHeader.closest('.file-group');
                                    const filePath = fileGroup.dataset.filePath;
                                    const fileData = getVisibleFileState(filePath, currentEpisodeIndex);
                                    if (fileData) {
                                        const position = { x: fileGroup.offsetLeft, y: fileGroup.offsetTop };
                                        const newHtml = renderFileGroup(fileData, position, currentEpisodeIndex);
                                        const tempDiv = document.createElement('div');
                                        tempDiv.innerHTML = newHtml;
                                        const newFileGroup = tempDiv.firstElementChild;
                                        fileGroup.replaceWith(newFileGroup);
                                        newFileGroup.querySelectorAll('pre code').forEach(block => hljs.highlightElement(block));
                                        
                                        setTimeout(() => {
                                            newFileGroup.querySelectorAll('.entity-item').forEach(entityItem => {
                                                highlightSearchMatches(entityItem, currentFocusLabel);
                                            });
                                        }, 50);
                                    }
                                }
                            }, 50);
                        }
                        
                        const entityHeader = e.target.closest('.entity-header');
                        if (entityHeader && !e.target.closest('.menu-icon, .dropdown-menu')) {
                            setTimeout(() => {
                                if (currentFocusLabel) {
                                    const entityItem = entityHeader.closest('.entity-item');
                                    highlightSearchMatches(entityItem, currentFocusLabel);
                                }
                            }, 50);
                        }
                    }, true);
                }

                function applyFocusMode() {
                    const activeLayer = document.querySelector('.canvas-layer.active');
                    if (!activeLayer) return;

                    activeLayer.querySelectorAll('.search-match-highlight').forEach(el => {
                        const parent = el.parentNode;
                        if (parent) {
                            const text = document.createTextNode(el.textContent);
                            parent.replaceChild(text, el);
                            parent.normalize();
                        }
                    });

                    activeLayer.querySelectorAll('[data-original-html]').forEach(el => {
                        if (el.dataset.originalHtml) {
                            el.innerHTML = el.dataset.originalHtml;
                            delete el.dataset.originalHtml;
                        }
                    });

                    activeLayer.querySelectorAll('.faded-out').forEach(el => el.classList.remove('faded-out'));

                    if (focusedEntities.length === 0 || !currentFocusLabel) {
                        activeLayer.querySelectorAll('.entity-focus-btn.active').forEach(b => {
                            b.classList.remove('active');
                            b.style.color = '';
                        });
                        return;
                    }
                    activeLayer.querySelectorAll('.entity-focus-btn').forEach(b => {
                        if (b.dataset.entityLabel === currentFocusLabel) {
                            b.classList.add('active');
                            b.style.color = '#FFC700';
                        } else {
                            b.classList.remove('active');
                            b.style.color = '';
                        }
                    });

                    const focusFiles = new Set(focusedEntities.map(record => record.filePath));
                    const focusSignatures = new Set(focusedEntities.map(record => 
                        record.versions[0].signature
                    ));

                    activeLayer.querySelectorAll('.entity-item').forEach(entityItem => {
                        entityItem.classList.add('faded-out');
                    });

                    focusFiles.forEach(filePath => {
                        const fileGroup = activeLayer.querySelector(\`.file-group[data-file-path="\${escapeAttr(filePath)}"]\`);
                        if (fileGroup) {
                            if (fileGroup.classList.contains('display-title-only')) {
                                fileGroup.classList.remove('display-title-only');
                            }
                            
                            const fileSettings = fileSpecificSettings.get(filePath) || {};
                            fileSettings.displayMode = 'preview';
                            fileSpecificSettings.set(filePath, fileSettings);
                        }
                    });

                    setTimeout(() => {
                        let foundCount = 0;
                        activeLayer.querySelectorAll('.entity-item').forEach(entityItem => {
                            const itemSignature = entityItem.dataset.entitySignature;
                            
                            if (focusSignatures.has(itemSignature)) {
                                entityItem.classList.remove('faded-out');
                                highlightSearchMatches(entityItem, currentFocusLabel);
                                foundCount++;
                            }
                        });                        
                        // console.log(\`[EvolutionMap] Highlighted \${foundCount} elements\`);
                    }, 100);
                }

                function highlightTextNodes(rootEl, searchQuery, exactIdentifier = true, cssClass = 'search-match-highlight') {
                    if (!rootEl || !searchQuery) return;
                    const q = String(searchQuery);
                    if (!q) return;
                    const isIdentChar = (c) => !!c && /[A-Za-z0-9_$]/.test(c);
                    const qLower = q.toLowerCase();
                    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
                    const textNodes = [];
                    let cur;
                    while ((cur = walker.nextNode())) {
                        if (cur.nodeValue && cur.nodeValue.toLowerCase().includes(qLower)) {
                            textNodes.push(cur);
                        }
                    }
                    for (const node of textNodes) {
                        const text = node.nodeValue || '';
                        const lower = text.toLowerCase();
                        let pos = 0;
                        let idx;
                        let matchedAny = false;
                        const frag = document.createDocumentFragment();
                        while ((idx = lower.indexOf(qLower, pos)) !== -1) {
                            const prevChar = idx > 0 ? text[idx - 1] : '';
                            const nextChar = idx + q.length < text.length ? text[idx + q.length] : '';
                            if (exactIdentifier && (isIdentChar(prevChar) || isIdentChar(nextChar))) {
                                frag.appendChild(document.createTextNode(text.slice(pos, idx + q.length)));
                                pos = idx + q.length;
                                continue;
                            }
                            matchedAny = true;
                            if (idx > pos) {
                                frag.appendChild(document.createTextNode(text.slice(pos, idx)));
                            }
                            const span = document.createElement('span');
                            span.className = cssClass;
                            span.textContent = text.slice(idx, idx + q.length);
                            frag.appendChild(span);
                            pos = idx + q.length;
                        }
                        if (matchedAny) {
                            if (pos < text.length) {
                                frag.appendChild(document.createTextNode(text.slice(pos)));
                            }
                            if (node.parentNode) {
                                node.parentNode.replaceChild(frag, node);
                            }
                        }
                    }
                }

                function highlightSearchMatches(entityItem, searchQuery, exactIdentifier = true, cssClass = 'search-match-highlight') {
                    if (!searchQuery || !entityItem) return;
                    const headerLabel = entityItem.querySelector('.entity-name-text, .entity-label');
                    if (headerLabel) {
                        highlightTextNodes(headerLabel, searchQuery, exactIdentifier, cssClass);
                    }
                    const contentElements = entityItem.querySelectorAll('.entity-content code');
                    contentElements.forEach(element => {
                        highlightTextNodes(element, searchQuery, exactIdentifier, cssClass);
                    });
                }

                // --- Interactive Call & Dependency Flow Controller ---
                function findEntityPathByNameInFile(file, targetName) {
                    if (!file || !Array.isArray(file.entities)) return null;
                    for (let i = 0; i < file.entities.length; i++) {
                        const e = file.entities[i];
                        if (String(e.label || '').split('(')[0].trim() === targetName) {
                            return String(i);
                        }
                        if (Array.isArray(e.children)) {
                            for (let c = 0; c < e.children.length; c++) {
                                if (String(e.children[c].label || '').split('(')[0].trim() === targetName) {
                                    return \`\${i}.\${c}\`;
                                }
                            }
                        }
                    }
                    return null;
                }

                function recomputeCallFlowForEpisode(episodeIndex) {
                    const ep = episodes[episodeIndex];
                    if (!ep || !Array.isArray(ep.files) || !activeFlowTarget) {
                        activeFlowGraph = null;
                        return null;
                    }
                    let targetFilePath = activeFlowTarget.filePath;
                    let targetEntityPath = String(activeFlowTarget.entityPath ?? activeFlowTarget.entityIndex ?? '');

                    const checkTarget = (fp, epPath) => {
                        const f = ep.files.find(x => x.filePath === fp);
                        return resolveEntityByPath(f, epPath) ? { fp, epPath } : null;
                    };
                    let resolved = checkTarget(targetFilePath, targetEntityPath);
                    if (!resolved && activeFlowTarget.name) {
                        const sameFile = ep.files.find(x => x.filePath === targetFilePath);
                        const sameFilePath = findEntityPathByNameInFile(sameFile, activeFlowTarget.name);
                        if (sameFilePath) resolved = { fp: sameFile.filePath, epPath: sameFilePath };
                        if (!resolved) {
                            for (const f of ep.files) {
                                const p = findEntityPathByNameInFile(f, activeFlowTarget.name);
                                if (p) { resolved = { fp: f.filePath, epPath: p }; break; }
                            }
                        }
                    }
                    if (!resolved) {
                        activeFlowGraph = null;
                        return null;
                    }
                    activeFlowTarget.filePath = resolved.fp;
                    activeFlowTarget.entityPath = resolved.epPath;
                    activeFlowGraph = buildCallFlowGraph(ep.files, resolved.fp, resolved.epPath, {
                        direction: flowDirection,
                        maxDepth: flowDepth
                    });
                    if (activeFlowGraph) {
                        activeFlowTarget.name = activeFlowGraph.targetName;
                    }
                    return activeFlowGraph;
                }

                function activateCallFlow(filePath, entityPath, pushHistory = true) {
                    const ep = episodes[currentEpisodeIndex];
                    if (!ep || !Array.isArray(ep.files)) return;
                    const file = ep.files.find(f => f.filePath === filePath);
                    const pathStr = String(entityPath);
                    const entity = resolveEntityByPath(file, pathStr);
                    if (!entity) return;

                    const sameTarget = activeFlowTarget
                        && activeFlowTarget.filePath === filePath
                        && String(activeFlowTarget.entityPath) === pathStr;
                    if (sameTarget && pushHistory) {
                        clearCallFlow();
                        return;
                    }

                    if (pushHistory && activeFlowTarget) {
                        flowHistory.push({ ...activeFlowTarget });
                        if (flowHistory.length > 30) flowHistory.shift();
                    }

                    const cleanName = String(entity.label || '').split('(')[0].trim();
                    activeFlowTarget = { filePath, entityPath: pathStr, name: cleanName };
                    currentFocusLabel = cleanName;
                    recomputeCallFlowForEpisode(currentEpisodeIndex);

                    const layer = document.getElementById(\`layer-\${currentEpisodeIndex}\`);
                    if (layer) {
                        layer.dataset.rendered = '';
                        cameraStates.delete(currentEpisodeIndex);
                        autoFittedLayers.delete(currentEpisodeIndex);
                        renderLayerContent(currentEpisodeIndex);
                        layer.dataset.rendered = 'true';
                    }
                    renderCallFlowBar();
                }

                function clearCallFlow() {
                    activeFlowTarget = null;
                    activeFlowGraph = null;
                    flowHistory = [];
                    currentFocusLabel = null;
                    focusedEntities = [];
                    clearCallFlowCanvas();
                    const bar = document.getElementById('call-flow-bar');
                    if (bar) bar.classList.add('hidden');
                    const searchInput = document.getElementById('search-input');
                    if (searchInput) searchInput.value = '';
                    const layer = document.getElementById(\`layer-\${currentEpisodeIndex}\`);
                    if (layer) {
                        layer.dataset.rendered = '';
                        cameraStates.delete(currentEpisodeIndex);
                        autoFittedLayers.delete(currentEpisodeIndex);
                        renderLayerContent(currentEpisodeIndex);
                        layer.dataset.rendered = 'true';
                    }
                }

                function computeFlowBarBounds(bar) {
                    const container = document.getElementById('main-canvas-container');
                    const containerW = (container && container.clientWidth) || window.innerWidth || 900;
                    const containerH = (container && container.clientHeight) || window.innerHeight || 600;
                    const sections = Array.from(bar.querySelectorAll('.flow-bar-section'));
                    const cs = getComputedStyle(bar);
                    const chrome = (parseFloat(cs.paddingLeft) || 10)
                        + (parseFloat(cs.paddingRight) || 15)
                        + (parseFloat(cs.borderLeftWidth) || 1)
                        + (parseFloat(cs.borderRightWidth) || 1);
                    const colGap = 8;

                    let maxSectionW = 240;
                    let totalSingleRowW = chrome;
                    sections.forEach((sec, idx) => {
                        const w = Math.ceil(sec.getBoundingClientRect().width);
                        if (w > maxSectionW) maxSectionW = w;
                        totalSingleRowW += w + (idx > 0 ? colGap : 0);
                    });

                    // Narrowest = exact 3-row width (each of the 3 sections on its own row);
                    // Widest = exact 1-row width (all 3 sections in one row, zero dead space).
                    const minW = Math.min(Math.ceil(maxSectionW + chrome + 4), Math.max(200, containerW - 16));
                    const naturalMaxW = Math.ceil(totalSingleRowW + 4);
                    const maxW = Math.max(minW, Math.min(naturalMaxW, containerW - 16));
                    return { minW, maxW, naturalMaxW, containerW, containerH };
                }

                function applyFlowBarGeometry(bar) {
                    if (!bar || bar.classList.contains('hidden')) return;
                    const { minW, maxW, containerW, containerH } = computeFlowBarBounds(bar);
                    const targetW = (flowBarLayout && typeof flowBarLayout.width === 'number')
                        ? Math.max(minW, Math.min(maxW, Math.round(flowBarLayout.width)))
                        : maxW;
                    bar.style.width = targetW + 'px';

                    const barW = bar.offsetWidth || targetW;
                    const barH = bar.offsetHeight || 42;
                    let left = (flowBarLayout && typeof flowBarLayout.x === 'number')
                        ? Math.round(flowBarLayout.x)
                        : Math.round((containerW - barW) / 2);
                    let top = (flowBarLayout && typeof flowBarLayout.y === 'number')
                        ? Math.round(flowBarLayout.y)
                        : 12;

                    left = Math.max(8, Math.min(Math.max(8, containerW - barW - 8), left));
                    top = Math.max(8, Math.min(Math.max(8, containerH - barH - 8), top));
                    bar.style.left = left + 'px';
                    bar.style.top = top + 'px';
                }

                function ensureFlowBarInteractive(bar) {
                    if (!bar || bar.dataset.interactiveInit === 'true') return;
                    bar.dataset.interactiveInit = 'true';

                    bar.addEventListener('dblclick', (e) => {
                        const handle = e.target && e.target.closest ? e.target.closest('.flow-bar-resize-handle') : null;
                        if (!handle) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const { minW, maxW, containerW, containerH } = computeFlowBarBounds(bar);
                        const curW = bar.offsetWidth || maxW;
                        const nextW = (curW - minW) > (maxW - curW) ? minW : maxW;
                        bar.style.width = nextW + 'px';
                        const barW = bar.offsetWidth || nextW;
                        const barH = bar.offsetHeight || 42;
                        const left = Math.max(8, Math.min(Math.max(8, containerW - barW - 8), bar.offsetLeft));
                        const top = Math.max(8, Math.min(Math.max(8, containerH - barH - 8), bar.offsetTop));
                        bar.style.left = left + 'px';
                        bar.style.top = top + 'px';
                        flowBarLayout = { x: left, y: top, width: nextW };
                        persistSettingPatch({ flowBarLayout });
                    });

                    bar.addEventListener('mousedown', (e) => {
                        if (e.button !== 0) return;
                        if (e.target && e.target.closest && e.target.closest('button')) return;

                        const resizeHandle = e.target && e.target.closest ? e.target.closest('.flow-bar-resize-handle') : null;
                        e.preventDefault();
                        e.stopPropagation();

                        const bounds = computeFlowBarBounds(bar);
                        const startX = e.clientX;
                        const startY = e.clientY;
                        const startLeft = bar.offsetLeft;
                        const startTop = bar.offsetTop;
                        const startWidth = bar.offsetWidth || bounds.maxW;

                        if (resizeHandle) {
                            const isWest = resizeHandle.classList.contains('resize-w');
                            bar.classList.add('resizing');
                            document.body.style.cursor = 'ew-resize';

                            const onResizeMove = (ev) => {
                                if ((ev.buttons & 1) === 0) {
                                    onResizeEnd();
                                    return;
                                }
                                const dx = ev.clientX - startX;
                                if (isWest) {
                                    const rightEdge = startLeft + startWidth;
                                    const maxLeftW = Math.min(bounds.maxW, rightEdge - 8);
                                    const nextW = Math.max(bounds.minW, Math.min(maxLeftW, Math.round(startWidth - dx)));
                                    const nextLeft = Math.max(8, rightEdge - nextW);
                                    bar.style.width = nextW + 'px';
                                    bar.style.left = nextLeft + 'px';
                                } else {
                                    const maxRightW = Math.min(bounds.maxW, bounds.containerW - startLeft - 8);
                                    const nextW = Math.max(bounds.minW, Math.min(Math.max(bounds.minW, maxRightW), Math.round(startWidth + dx)));
                                    bar.style.width = nextW + 'px';
                                    if (startLeft + nextW > bounds.containerW - 8) {
                                        bar.style.left = Math.max(8, bounds.containerW - nextW - 8) + 'px';
                                    }
                                }
                                const barH = bar.offsetHeight || 42;
                                if (bar.offsetTop + barH > bounds.containerH - 8) {
                                    bar.style.top = Math.max(8, bounds.containerH - barH - 8) + 'px';
                                }
                            };

                            const onResizeEnd = () => {
                                bar.classList.remove('resizing');
                                document.body.style.cursor = '';
                                flowBarLayout = { x: bar.offsetLeft, y: bar.offsetTop, width: bar.offsetWidth };
                                persistSettingPatch({ flowBarLayout });
                                document.removeEventListener('mousemove', onResizeMove);
                                document.removeEventListener('mouseup', onResizeEnd);
                                window.removeEventListener('blur', onResizeEnd);
                            };

                            document.addEventListener('mousemove', onResizeMove);
                            document.addEventListener('mouseup', onResizeEnd);
                            window.addEventListener('blur', onResizeEnd);
                            return;
                        }

                        // Drag move
                        bar.classList.add('dragging');
                        document.body.style.cursor = 'grabbing';

                        const onDragMove = (ev) => {
                            if ((ev.buttons & 1) === 0) {
                                onDragEnd();
                                return;
                            }
                            const barW = bar.offsetWidth || startWidth;
                            const barH = bar.offsetHeight || 42;
                            const nextLeft = Math.max(8, Math.min(Math.max(8, bounds.containerW - barW - 8), Math.round(startLeft + (ev.clientX - startX))));
                            const nextTop = Math.max(8, Math.min(Math.max(8, bounds.containerH - barH - 8), Math.round(startTop + (ev.clientY - startY))));
                            bar.style.left = nextLeft + 'px';
                            bar.style.top = nextTop + 'px';
                        };

                        const onDragEnd = () => {
                            bar.classList.remove('dragging');
                            document.body.style.cursor = '';
                            flowBarLayout = {
                                x: bar.offsetLeft,
                                y: bar.offsetTop,
                                width: (flowBarLayout && typeof flowBarLayout.width === 'number') ? flowBarLayout.width : null
                            };
                            persistSettingPatch({ flowBarLayout });
                            document.removeEventListener('mousemove', onDragMove);
                            document.removeEventListener('mouseup', onDragEnd);
                            window.removeEventListener('blur', onDragEnd);
                        };

                        document.addEventListener('mousemove', onDragMove);
                        document.addEventListener('mouseup', onDragEnd);
                        window.addEventListener('blur', onDragEnd);
                    });
                }

                function renderCallFlowBar() {
                    const bar = document.getElementById('call-flow-bar');
                    if (!bar) return;
                    if (!activeFlowTarget) {
                        bar.classList.add('hidden');
                        return;
                    }
                    bar.classList.remove('hidden');
                    ensureFlowBarInteractive(bar);
                    const callersCnt = activeFlowGraph ? activeFlowGraph.callers.length : 0;
                    const calleesCnt = activeFlowGraph ? activeFlowGraph.callees.length : 0;
                    const targetTitle = activeFlowTarget.name || '';
                    bar.innerHTML = \`
                        <div class="flow-bar-resize-handle resize-w"></div>
                        <div class="flow-bar-inner">
                            <div class="flow-bar-section flow-bar-section-info">
                                <span class="flow-bar-drag-handle" aria-hidden="true">⋮⋮</span>
                                <button type="button" class="flow-bar-btn" id="flow-back-btn" \${flowHistory.length === 0 ? 'disabled' : ''}>← \${i18n.flowBack}</button>
                                <span class="flow-bar-title" title="\${escapeAttr(targetTitle)}">◎ \${escapeHtml(targetTitle)}</span>
                                <span class="flow-bar-stats">\${callersCnt} \${i18n.flowCallers.toLowerCase()} · \${calleesCnt} \${i18n.flowCallees.toLowerCase()}</span>
                            </div>
                            <div class="flow-bar-section flow-bar-section-mode">
                                <div class="flow-pill-group">
                                    <button type="button" class="flow-pill-btn \${flowMode === 'overlay' ? 'active' : ''}" data-flow-mode="overlay">\${i18n.flowOverlay}</button>
                                    <button type="button" class="flow-pill-btn \${flowMode === 'isolate' ? 'active' : ''}" data-flow-mode="isolate">\${i18n.flowIsolate}</button>
                                </div>
                                <div class="flow-pill-group">
                                    <button type="button" class="flow-pill-btn \${flowDirection === 'both' ? 'active' : ''}" data-flow-dir="both">\${i18n.flowBoth}</button>
                                    <button type="button" class="flow-pill-btn \${flowDirection === 'callers' ? 'active' : ''}" data-flow-dir="callers">\${i18n.flowCallers}</button>
                                    <button type="button" class="flow-pill-btn \${flowDirection === 'callees' ? 'active' : ''}" data-flow-dir="callees">\${i18n.flowCallees}</button>
                                </div>
                            </div>
                            <div class="flow-bar-section flow-bar-section-depth">
                                <div class="flow-pill-group">
                                    <button type="button" class="flow-pill-btn \${flowDepth === 1 ? 'active' : ''}" data-flow-depth="1">\${i18n.flowDepth1}</button>
                                    <button type="button" class="flow-pill-btn \${flowDepth === 2 ? 'active' : ''}" data-flow-depth="2">\${i18n.flowDepth2}</button>
                                    <button type="button" class="flow-pill-btn \${flowDepth === 3 ? 'active' : ''}" data-flow-depth="3">\${i18n.flowDepthChain}</button>
                                </div>
                                <button type="button" class="flow-bar-btn" id="flow-clear-btn">✕ \${i18n.flowClear}</button>
                            </div>
                        </div>
                        <div class="flow-bar-resize-handle resize-e"></div>
                    \`;
                    applyFlowBarGeometry(bar);

                    const backBtn = bar.querySelector('#flow-back-btn');
                    if (backBtn) {
                        backBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const prev = flowHistory.pop();
                            if (prev) activateCallFlow(prev.filePath, prev.entityPath ?? prev.entityIndex, false);
                        });
                    }
                    const clearBtn = bar.querySelector('#flow-clear-btn');
                    if (clearBtn) {
                        clearBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            clearCallFlow();
                        });
                    }
                    bar.querySelectorAll('[data-flow-mode]').forEach(btn => {
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            flowMode = btn.dataset.flowMode;
                            persistSettingPatch({ flowMode });
                            const layer = document.getElementById(\`layer-\${currentEpisodeIndex}\`);
                            if (layer) {
                                cameraStates.delete(currentEpisodeIndex);
                                autoFittedLayers.delete(currentEpisodeIndex);
                                renderLayerContent(currentEpisodeIndex);
                            }
                            renderCallFlowBar();
                        });
                    });
                    bar.querySelectorAll('[data-flow-dir]').forEach(btn => {
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            flowDirection = btn.dataset.flowDir;
                            persistSettingPatch({ flowDirection });
                            recomputeCallFlowForEpisode(currentEpisodeIndex);
                            const layer = document.getElementById(\`layer-\${currentEpisodeIndex}\`);
                            if (layer) {
                                cameraStates.delete(currentEpisodeIndex);
                                autoFittedLayers.delete(currentEpisodeIndex);
                                renderLayerContent(currentEpisodeIndex);
                            }
                            renderCallFlowBar();
                        });
                    });
                    bar.querySelectorAll('[data-flow-depth]').forEach(btn => {
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            flowDepth = parseInt(btn.dataset.flowDepth, 10) || 1;
                            persistSettingPatch({ flowDepth });
                            recomputeCallFlowForEpisode(currentEpisodeIndex);
                            const layer = document.getElementById(\`layer-\${currentEpisodeIndex}\`);
                            if (layer) {
                                cameraStates.delete(currentEpisodeIndex);
                                autoFittedLayers.delete(currentEpisodeIndex);
                                renderLayerContent(currentEpisodeIndex);
                            }
                            renderCallFlowBar();
                        });
                    });
                }

                function applyCallFlowOverlay(layer) {
                    if (!layer || !activeFlowGraph) return;
                    const nodesMap = activeFlowGraph.nodes || {};
                    const normFp = (p) => String(p || '').replace(/\\\\/g, '/');
                    const involvedFiles = new Set((activeFlowGraph.filePaths || []).map(normFp));

                    layer.querySelectorAll('.folder-container').forEach(folderEl => {
                        const hasInvolved = Array.from(folderEl.querySelectorAll('.file-group')).some(fg => involvedFiles.has(normFp(fg.dataset.filePath)));
                        folderEl.classList.toggle('flow-dimmed', !hasInvolved);
                    });

                    layer.querySelectorAll('.file-group').forEach(fg => {
                        const fp = fg.dataset.filePath;
                        const isInvolved = involvedFiles.has(normFp(fp));
                        fg.classList.toggle('flow-dimmed', !isInvolved);
                        if (isInvolved && fg.classList.contains('display-title-only')) {
                            fg.classList.remove('display-title-only');
                            const ec = fg.querySelector('.entities-container');
                            if (ec) ec.style.display = '';
                        }
                    });

                    layer.querySelectorAll('.entity-item').forEach(item => {
                        const fg = item.closest('.file-group');
                        const fp = fg ? fg.dataset.filePath : '';
                        const entPath = item.dataset.entityPath || item.dataset.originalIndex;
                        const nodeKey = \`\${fp}::\${entPath}\`;
                        const info = nodesMap[nodeKey];
                        item.classList.remove('faded-out', 'flow-target', 'flow-caller', 'flow-callee', 'flow-both');
                        item.querySelectorAll('.flow-role-badge').forEach(b => b.remove());
                        const focusBtn = item.querySelector('.entity-focus-btn');
                        if (focusBtn) {
                            focusBtn.classList.remove('active');
                            focusBtn.style.color = '';
                        }

                        if (!info) {
                            item.classList.add('faded-out');
                            return;
                        }

                        // Ensure enclosing class container is expanded & un-dimmed
                        const enclosingClass = item.closest('.class-container');
                        if (enclosingClass) {
                            enclosingClass.classList.remove('class-collapsed', 'faded-out');
                        }

                        item.classList.add(\`flow-\${info.role}\`);
                        item.dataset.flowKey = nodeKey;
                        if (info.role === 'target' && focusBtn) {
                            focusBtn.classList.add('active');
                            focusBtn.style.color = '#FFC700';
                        }

                        const labelContainer = item.querySelector('.entity-label-container');
                        if (labelContainer) {
                            const badge = document.createElement('span');
                            badge.className = \`flow-role-badge role-\${info.role}\`;
                            if (info.role === 'target') badge.textContent = '◎ Focus';
                            else if (info.role === 'caller') badge.textContent = info.depth > 1 ? \`← L\${info.depth}\` : '← Caller';
                            else if (info.role === 'callee') badge.textContent = info.order ? \`#\${info.order} →\` : \`→ L\${info.depth}\`;
                            else badge.textContent = info.order ? \`⇄ #\${info.order}\` : '⇄';
                            labelContainer.appendChild(badge);
                        }

                        // Ensure caller cards show the exact line calling targetName (even in elements/title mode!)
                        const fileState = getVisibleFileState(fp, currentEpisodeIndex);
                        const entityObj = resolveEntityByPath(fileState, entPath);
                        if (entityObj && (info.role === 'caller' || info.role === 'both')) {
                            const matchSym = info.viaSymbol || activeFlowGraph.targetName;
                            const snippet = extractFocusedSnippet(entityObj.content || '', matchSym, 8);
                            let codeEl = item.querySelector('.entity-content code');
                            if (!codeEl && snippet) {
                                const pre = document.createElement('pre');
                                pre.className = 'entity-content no-pan';
                                codeEl = document.createElement('code');
                                codeEl.className = 'language-' + getLanguageClass(fp);
                                pre.appendChild(codeEl);
                                const diffEl = item.querySelector('.diff-view');
                                if (diffEl) item.insertBefore(pre, diffEl);
                                else item.appendChild(pre);
                            }
                            if (codeEl && snippet) {
                                try {
                                    codeEl.innerHTML = window.hljs
                                        ? hljs.highlight(snippet, { language: getLanguageClass(fp), ignoreIllegals: true }).value
                                        : escapeHtml(snippet);
                                } catch { codeEl.textContent = snippet; }
                            }
                            highlightSearchMatches(item, matchSym, true, 'search-match-highlight');
                        } else if (info.role === 'target') {
                            activeFlowGraph.callees.filter(c => c.depth === 1).slice(0, 12).forEach(c => {
                                if (c.name) highlightSearchMatches(item, c.name, true, 'flow-callee-highlight');
                            });
                        }
                    });
                }

                function renderCallFlowIsolate(layer, episodeIndex) {
                    const ep = episodes[episodeIndex];
                    if (!ep || !activeFlowGraph) return;

                    const renderFlowCard = (nodeInfo, isTarget) => {
                        const file = ep.files.find(f => f.filePath === nodeInfo.filePath);
                        const entPath = nodeInfo.entityPath ?? String(nodeInfo.entityIndex);
                        const entity = resolveEntityByPath(file, entPath);
                        if (!entity) return '';
                        const langClass = getLanguageClass(nodeInfo.filePath);
                        const matchSym = nodeInfo.viaSymbol || activeFlowGraph.targetName;
                        const snippetContent = isTarget
                            ? (entity.content || '')
                            : extractFocusedSnippet(entity.content || '', matchSym, 9);
                        const entityForCard = {
                            ...entity,
                            type: entity.type === 'classe' ? 'class' : entity.type,
                            label: nodeInfo.parentClassName ? \`\${nodeInfo.parentClassName}.\${entity.label}\` : entity.label,
                            content: snippetContent
                        };
                        const badgeText = nodeInfo.role === 'target'
                            ? '◎ Focus'
                            : nodeInfo.role === 'caller'
                                ? (nodeInfo.depth > 1 ? \`← L\${nodeInfo.depth}\` : '← Caller')
                                : nodeInfo.role === 'callee'
                                    ? (nodeInfo.order ? \`#\${nodeInfo.order} →\` : \`→ L\${nodeInfo.depth}\`)
                                    : (nodeInfo.order ? \`⇄ #\${nodeInfo.order}\` : '⇄');
                        return \`
                            <div class="flow-isolate-card file-group" data-file-path="\${escapeAttr(nodeInfo.filePath)}" style="position: relative; width: 100% !important;">
                                <div class="flow-isolate-filepath" title="\${escapeAttr(nodeInfo.filePath)}">\${escapeHtml(nodeInfo.filePath)} <span class="flow-role-badge role-\${nodeInfo.role}">\${badgeText}</span></div>
                                <div class="entity-item flow-\${nodeInfo.role}" data-original-index="\${escapeAttr(entPath)}" data-entity-path="\${escapeAttr(entPath)}" data-flow-key="\${escapeAttr(nodeInfo.key)}" data-entity-signature="\${escapeAttr(entity.signature || entity.label)}" data-entity-label="\${escapeAttr(entity.label)}">
                                    \${renderEntityContent(entityForCard, 'full', langClass)}
                                </div>
                            </div>
                        \`;
                    };

                    const targetNode = activeFlowGraph.nodes[activeFlowGraph.targetKey];
                    const callersHtml = activeFlowGraph.callers.length > 0
                        ? activeFlowGraph.callers.map(c => renderFlowCard(c, false)).join('')
                        : \`<div class="flow-empty-note">\${i18n.flowNoCallers}</div>\`;
                    const targetHtml = targetNode ? renderFlowCard(targetNode, true) : '';
                    const calleesHtml = activeFlowGraph.callees.length > 0
                        ? activeFlowGraph.callees.map(c => renderFlowCard(c, false)).join('')
                        : \`<div class="flow-empty-note">\${i18n.flowNoCallees}</div>\`;

                    const showCallersCol = flowDirection === 'both' || flowDirection === 'callers';
                    const showCalleesCol = flowDirection === 'both' || flowDirection === 'callees';

                    layer.innerHTML = \`
                        <div class="flow-isolate-stage">
                            \${showCallersCol ? \`<div class="flow-column"><div class="flow-column-header col-callers">← \${i18n.flowCallers} (\${activeFlowGraph.callers.length})</div>\${callersHtml}</div>\` : ''}
                            <div class="flow-column"><div class="flow-column-header col-target">◎ \${i18n.flowTargetCol}</div>\${targetHtml}</div>
                            \${showCalleesCol ? \`<div class="flow-column"><div class="flow-column-header col-callees">→ \${i18n.flowCallees} (\${activeFlowGraph.callees.length})</div>\${calleesHtml}</div>\` : ''}
                        </div>
                    \`;

                    layer.querySelectorAll('pre code').forEach(block => {
                        try { if (window.hljs) hljs.highlightElement(block); } catch {}
                    });

                    // Highlight exact target symbol inside callers & direct project callees inside target
                    layer.querySelectorAll('.entity-item.flow-caller, .entity-item.flow-both').forEach(el => {
                        const info = activeFlowGraph.nodes[el.dataset.flowKey];
                        const sym = (info && info.viaSymbol) || activeFlowGraph.targetName;
                        highlightSearchMatches(el, sym, true, 'search-match-highlight');
                    });
                    const targetEl = layer.querySelector('.entity-item.flow-target');
                    if (targetEl) {
                        const fb = targetEl.querySelector('.entity-focus-btn');
                        if (fb) { fb.classList.add('active'); fb.style.color = '#FFC700'; }
                        activeFlowGraph.callees.filter(c => c.depth === 1).slice(0, 12).forEach(c => {
                            if (c.name) highlightSearchMatches(targetEl, c.name, true, 'flow-callee-highlight');
                        });
                    }

                    requestAnimationFrame(() => {
                        drawCallFlowArrows(layer);
                        fitLayerToContent(episodeIndex);
                        autoFittedLayers.add(episodeIndex);
                        requestAnimationFrame(() => drawCallFlowArrows(layer));
                    });
                }

                function getBoxRelativeToLayer(el, layer) {
                    if (!el || !layer) return null;
                    let x = 0;
                    let y = 0;
                    let cur = el;
                    let steps = 0;
                    while (cur && cur !== layer && steps < 40) {
                        x += cur.offsetLeft || 0;
                        y += cur.offsetTop || 0;
                        if (cur.offsetParent && cur.offsetParent !== layer) {
                            x -= cur.offsetParent.scrollLeft || 0;
                            y -= cur.offsetParent.scrollTop || 0;
                        }
                        cur = cur.offsetParent;
                        steps++;
                    }
                    if (cur !== layer) return null;
                    const w = el.offsetWidth || 0;
                    const h = el.offsetHeight || 0;
                    if (w === 0 && h === 0) return null;
                    return {
                        left: x,
                        right: x + w,
                        top: y,
                        bottom: y + h,
                        cx: x + w / 2,
                        cy: y + h / 2
                    };
                }

                let cachedFlowArrowGeometry = [];
                let flowCanvasRafId = null;

                function clearCallFlowCanvas() {
                    cachedFlowArrowGeometry = [];
                    if (flowCanvasRafId) {
                        cancelAnimationFrame(flowCanvasRafId);
                        flowCanvasRafId = null;
                    }
                    const cvs = document.getElementById('call-flow-canvas');
                    if (cvs) {
                        const ctx = cvs.getContext('2d');
                        if (ctx) {
                            ctx.setTransform(1, 0, 0, 1, 0, 0);
                            ctx.clearRect(0, 0, cvs.width, cvs.height);
                        }
                    }
                }

                function schedulePaintCallFlowCanvas() {
                    if (flowCanvasRafId) return;
                    flowCanvasRafId = requestAnimationFrame(() => {
                        flowCanvasRafId = null;
                        paintCallFlowCanvas();
                    });
                }

                function paintCallFlowCanvas() {
                    const cvs = document.getElementById('call-flow-canvas');
                    const container = document.getElementById('main-canvas-container');
                    if (!cvs || !container) return;

                    const w = container.clientWidth || 0;
                    const h = container.clientHeight || 0;
                    if (w <= 0 || h <= 0) return;

                    const dpr = Math.min(window.devicePixelRatio || 1, 2);
                    const targetW = Math.round(w * dpr);
                    const targetH = Math.round(h * dpr);
                    if (cvs.width !== targetW || cvs.height !== targetH) {
                        cvs.width = targetW;
                        cvs.height = targetH;
                    }

                    const ctx = cvs.getContext('2d');
                    if (!ctx) return;
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, cvs.width, cvs.height);

                    if (!activeFlowGraph || cachedFlowArrowGeometry.length === 0) return;
                    const inst = panzoomInstances.get(currentEpisodeIndex);
                    const tr = (inst && inst.getTransform && inst.getTransform()) || { x: 0, y: 0, scale: 1 };
                    const scale = tr.scale || 1;
                    const tx = tr.x || 0;
                    const ty = tr.y || 0;

                    // Viewport bounds in layer-local coordinates for fast off-screen culling
                    const vpMinX = (-tx) / scale - 160;
                    const vpMinY = (-ty) / scale - 160;
                    const vpMaxX = (w - tx) / scale + 160;
                    const vpMaxY = (h - ty) / scale + 160;

                    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * tx, dpr * ty);
                    ctx.lineCap = 'round';
                    ctx.lineJoin = 'round';

                    const invScale = 1 / Math.max(scale, 0.03);
                    const strokeW = Math.min(28, Math.max(1.6, 2.2 / Math.sqrt(Math.max(scale, 0.05))));
                    const headLen = Math.min(72, Math.max(9, 11 / Math.sqrt(Math.max(scale, 0.05))));
                    const badgeR = Math.min(48, Math.max(9, 10 / Math.sqrt(Math.max(scale, 0.05))));

                    for (let i = 0; i < cachedFlowArrowGeometry.length; i++) {
                        const e = cachedFlowArrowGeometry[i];
                        if (e.maxX < vpMinX || e.minX > vpMaxX || e.maxY < vpMinY || e.minY > vpMaxY) {
                            continue;
                        }

                        ctx.save();
                        ctx.strokeStyle = e.color;
                        ctx.globalAlpha = 0.88;
                        ctx.lineWidth = strokeW;
                        if (e.dashed) {
                            const dash = Math.min(48, Math.max(5, 6 * invScale * Math.sqrt(scale)));
                            ctx.setLineDash([dash, dash * 0.75]);
                        }
                        ctx.beginPath();
                        ctx.moveTo(e.x1, e.y1);
                        ctx.bezierCurveTo(e.c1x, e.c1y, e.c2x, e.c2y, e.x2, e.y2);
                        ctx.stroke();

                        // Crisp directional arrowhead triangle at (x2, y2) tangent to Bezier end
                        const angle = Math.atan2(e.y2 - e.c2y, e.x2 - e.c2x);
                        ctx.setLineDash([]);
                        ctx.fillStyle = e.color;
                        ctx.globalAlpha = 0.95;
                        ctx.beginPath();
                        ctx.moveTo(e.x2, e.y2);
                        ctx.lineTo(e.x2 - headLen * Math.cos(angle - 0.42), e.y2 - headLen * Math.sin(angle - 0.42));
                        ctx.lineTo(e.x2 - headLen * Math.cos(angle + 0.42), e.y2 - headLen * Math.sin(angle + 0.42));
                        ctx.closePath();
                        ctx.fill();

                        // Call sequence badge (#1, #2, #3...)
                        if (e.order) {
                            ctx.fillStyle = '#161b22';
                            ctx.strokeStyle = e.color;
                            ctx.lineWidth = Math.max(1.2, strokeW * 0.7);
                            ctx.beginPath();
                            ctx.arc(e.mx, e.my, badgeR, 0, Math.PI * 2);
                            ctx.fill();
                            ctx.stroke();

                            ctx.fillStyle = e.color;
                            ctx.font = \`700 \${Math.round(badgeR * 1.1)}px sans-serif\`;
                            ctx.textAlign = 'center';
                            ctx.textBaseline = 'middle';
                            ctx.fillText(String(e.order), e.mx, e.my + badgeR * 0.06);
                        }
                        ctx.restore();
                    }
                }

                function drawCallFlowArrows(layer) {
                    if (!layer || !activeFlowGraph || !Array.isArray(activeFlowGraph.edges) || activeFlowGraph.edges.length === 0) {
                        clearCallFlowCanvas();
                        return;
                    }

                    const getNodeBox = (key) => {
                        const el = layer.querySelector(\`.entity-item[data-flow-key="\${escapeAttr(key)}"]\`);
                        if (!el) return null;
                        let box = getBoxRelativeToLayer(el, layer);
                        if (!box) {
                            const fallback = el.closest('.class-container') || el.closest('.file-group');
                            box = getBoxRelativeToLayer(fallback, layer);
                        }
                        return box;
                    };

                    const edgesOut = [];
                    for (const edge of activeFlowGraph.edges) {
                        if (edgesOut.length >= 200) break;
                        const fromBox = getNodeBox(edge.fromKey);
                        const toBox = getNodeBox(edge.toKey);
                        if (!fromBox || !toBox) continue;

                        const isCallerEdge = edge.role === 'caller';
                        const color = isCallerEdge ? '#58a6ff' : '#3fb950';

                        let x1, y1, x2, y2, c1x, c1y, c2x, c2y;
                        const sameColumn = Math.abs(fromBox.cx - toBox.cx) < 120;
                        if (sameColumn) {
                            x1 = fromBox.right + 4;
                            y1 = fromBox.cy;
                            x2 = toBox.right + 4;
                            y2 = toBox.cy;
                            const bulge = Math.min(180, 48 + Math.abs(y2 - y1) * 0.22);
                            c1x = x1 + bulge; c1y = y1;
                            c2x = x2 + bulge; c2y = y2;
                        } else if (fromBox.cx < toBox.cx) {
                            x1 = fromBox.right + 4;
                            y1 = fromBox.cy;
                            x2 = toBox.left - 4;
                            y2 = toBox.cy;
                            const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
                            c1x = x1 + dx; c1y = y1;
                            c2x = x2 - dx; c2y = y2;
                        } else {
                            x1 = fromBox.left - 4;
                            y1 = fromBox.cy;
                            x2 = toBox.right + 4;
                            y2 = toBox.cy;
                            const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
                            c1x = x1 - dx; c1y = y1;
                            c2x = x2 + dx; c2y = y2;
                        }

                        const mx = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
                        const my = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2;
                        edgesOut.push({
                            x1, y1, c1x, c1y, c2x, c2y, x2, y2, mx, my,
                            minX: Math.min(x1, x2, c1x, c2x),
                            maxX: Math.max(x1, x2, c1x, c2x),
                            minY: Math.min(y1, y2, c1y, c2y),
                            maxY: Math.max(y1, y2, c1y, c2y),
                            color,
                            dashed: edge.kind === 'ref',
                            order: edge.order || 0
                        });
                    }

                    cachedFlowArrowGeometry = edgesOut;
                    paintCallFlowCanvas();
                }


                function escapeRegex(string) {
                    return string.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
                }

                function highlightAllMatchesInFile(fileGroup, searchQuery) {
                    if (!fileGroup || !searchQuery) return;
                    
                    fileGroup.querySelectorAll('.entity-item').forEach(entityItem => {
                        highlightSearchMatches(entityItem, searchQuery);
                    });
                }

                function buildFolderFilesHtmlForPath(folderPath, episodeIndex) {
                    const currentEpisode = episodes[episodeIndex];
                    if (!currentEpisode || !Array.isArray(currentEpisode.files)) return '';
                    const matchingFiles = [];
                    for (const f of currentEpisode.files) {
                        const norm = f.filePath.replace(/\\\\/g, '/');
                        const lastSlash = norm.lastIndexOf('/');
                        const fpFolder = lastSlash > -1 ? norm.substring(0, lastSlash) : '.';
                        if (fpFolder === folderPath) {
                            matchingFiles.push(resolveSlimFile(f, episodeIndex));
                        }
                    }
                    if (matchingFiles.length === 0) return '';
                    const visibleFiles = new Map(matchingFiles.map(f => [f.filePath, f]));
                    const folderSettings = folderSpecificSettings.get(folderPath) || {};
                    const sortedFilePaths = sortFiles(matchingFiles.map(f => f.filePath), visibleFiles, episodeIndex, folderSettings.sortMode || globalSortMode);
                    const fileCount = sortedFilePaths.length;
                    const folderCols = fileCount <= 3 ? 1 : fileCount <= 8 ? 2 : fileCount <= 18 ? 3 : 4;
                    const colBuckets = Array.from({ length: folderCols }, () => '');
                    let colIdx = 0;
                    for (const fp of sortedFilePaths) {
                        const file = visibleFiles.get(fp);
                        if (!file) continue;
                        const isInherited = currentEpisode.files.find(x => x.filePath === fp) === undefined;
                        const fileToRender = isInherited ? { ...file, changeType: 'unchanged' } : file;
                        colBuckets[colIdx % folderCols] += renderFileGroup(fileToRender, { x: 0, y: 0 }, episodeIndex);
                        colIdx++;
                    }
                    return colBuckets
                        .filter(b => b.length > 0)
                        .map(b => \`<div class="files-column">\${b}</div>\`)
                        .join('');
                }

                function highlightCodeBlocksChunked(rootEl) {
                    if (!rootEl || !window.hljs) return;
                    const blocks = Array.from(rootEl.querySelectorAll('pre code'));
                    if (blocks.length === 0) return;
                    const CHUNK = 12;
                    let idx = 0;
                    const step = () => {
                        if (!rootEl.isConnected) return;
                        const end = Math.min(idx + CHUNK, blocks.length);
                        for (let i = idx; i < end; i++) {
                            try { hljs.highlightElement(blocks[i]); } catch {}
                        }
                        idx = end;
                        if (idx < blocks.length) requestAnimationFrame(step);
                    };
                    requestAnimationFrame(step);
                }

                // Instant in-place folder collapse/expand (< 1ms): never rebuilds or re-highlights other folders!
                function applyFolderCollapseInPlace(folderEl, shouldCollapse) {
                    if (!folderEl) return;
                    const folderPath = folderEl.dataset.folderPath;
                    if (!folderPath) return;
                    const contentEl = folderEl.querySelector('.folder-content');
                    const chevronBtn = folderEl.querySelector('.folder-collapse-btn');
                    if (!contentEl) return;

                    const currentlyCollapsed = folderEl.classList.contains('folder-collapsed');
                    if (currentlyCollapsed === shouldCollapse) return;

                    if (shouldCollapse) {
                        const existingFiles = contentEl.querySelector('.files-section');
                        if (existingFiles) existingFiles.remove();
                        if (!contentEl.querySelector('.folder-collapsed-summary')) {
                            const fileCount = parseInt(folderEl.dataset.fileCount || '0', 10);
                            const changedCount = parseInt(folderEl.dataset.changedCount || '0', 10);
                            const summary = document.createElement('div');
                            summary.className = 'folder-collapsed-summary no-pan';
                            summary.dataset.folderPath = folderPath;
                            const span = document.createElement('span');
                            span.textContent = \`\${fileCount} \${i18n.filesShort}\${changedCount > 0 ? \` · \${changedCount} \${i18n.changedShort}\` : ''}\`;
                            summary.appendChild(span);
                            contentEl.appendChild(summary);
                        }
                        folderEl.classList.add('folder-collapsed');
                        if (chevronBtn) chevronBtn.textContent = '▸';
                    } else {
                        const existingSummary = contentEl.querySelector('.folder-collapsed-summary');
                        if (existingSummary) existingSummary.remove();
                        if (!contentEl.querySelector('.files-section')) {
                            const filesSection = document.createElement('div');
                            filesSection.className = 'files-section';
                            filesSection.innerHTML = buildFolderFilesHtmlForPath(folderPath, currentEpisodeIndex);
                            contentEl.appendChild(filesSection);
                            highlightCodeBlocksChunked(filesSection);
                        }
                        folderEl.classList.remove('folder-collapsed');
                        if (chevronBtn) chevronBtn.textContent = '▾';
                    }
                }

                function handleMainCanvasClick(e) {
                    if (isDragging) {
                        isDragging = false;
                        return;
                    }

                    const fileHeader = e.target.closest('.file-header');
                    if (fileHeader && !e.target.closest('.menu-icon, .dropdown-menu')) {
                            e.stopPropagation();
                            const fileGroup = fileHeader.closest('.file-group');
                            const filePath = fileGroup.dataset.filePath;
                            let fileSettings = fileSpecificSettings.get(filePath) || {};

                            if (fileGroup.classList.contains('display-title-only')) {
                                let targetMode = globalTitleClickAction;
                                const isTextFile = filePath.endsWith('.md') || filePath.endsWith('.txt');
                                if (isTextFile && targetMode === 'elements') {
                                    targetMode = 'preview';
                                }
                                fileSettings.displayMode = targetMode;
                                fileSpecificSettings.set(filePath, fileSettings);
                            } else {
                                fileSettings.displayMode = 'title';
                                fileSpecificSettings.set(filePath, fileSettings);
                            }

                            const fileData = getVisibleFileState(filePath, currentEpisodeIndex);
                            if (fileData) {
                                const isInherited = episodes[currentEpisodeIndex].files?.find(f => f.filePath === filePath) === undefined;
                                const fileToRender = isInherited ? { ...fileData, changeType: 'unchanged' } : fileData;
                                const position = { x: fileGroup.offsetLeft, y: fileGroup.offsetTop };
                                const newHtml = renderFileGroup(fileToRender, position, currentEpisodeIndex);
                                
                                const tempDiv = document.createElement('div');
                                tempDiv.innerHTML = newHtml;
                                const newFileGroup = tempDiv.firstElementChild;

                                const anchorFolder = fileGroup.closest('.folder-container');
                                fileGroup.replaceWith(newFileGroup);
                                
                                newFileGroup.querySelectorAll('pre code').forEach(block => hljs.highlightElement(block));
                                const activeLayer = document.querySelector('.canvas-layer.active');
                                if (activeLayer && globalLayoutMode === 'folder') {
                                    resolveOverlapsAroundAnchor(activeLayer, anchorFolder);
                                    if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                        requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                                    }
                                } else {
                                    updateCanvasSize();
                                }
                            }
                            return;
                        }

                    const diffBtn = e.target.closest('.entity-diff-btn');
                    if (diffBtn) {
                        e.stopPropagation();
                        const entityItem = diffBtn.closest('.entity-item');
                        const fileGroup = entityItem.closest('.file-group');
                        const filePath = fileGroup?.dataset.filePath;
                        
                        const entityPath = entityItem.dataset.entityPath || entityItem.dataset.originalIndex;
                        const fileState = getVisibleFileState(filePath, currentEpisodeIndex);
                        const entity = resolveEntityByPath(fileState, entityPath);
                        
                        if (entity) {
                            const diffView = entityItem.querySelector('.diff-view');
                            const contentView = entityItem.querySelector('.entity-content');
                            
                            if (diffView && diffView.style.display === 'none') {
                                diffView.innerHTML = '<span style="color: var(--vscode-descriptionForeground); font-size: 11px;">' + i18n.loadingDiff + '</span>';
                                diffView.style.display = 'block';
                                if (contentView) contentView.style.display = 'none';

                                const before = entity.contentBefore || '';
                                const after = entity.content || '';

                                requestDiff(before, after, (patchLines, error) => {
                                    if (error) {
                                        diffView.innerHTML = '<span style="color: var(--vscode-errorForeground); font-size: 11px;">' + i18n.errorLoadingDiff + '</span>';
                                        return;
                                    }
                                    try {
                                        const lang = getLanguageClass(filePath);
                                        const html = renderDiffContext(before, patchLines, lang);
                                        diffView.innerHTML = html;
                                    } catch (renderErr) {
                                        console.error('renderDiffContext failed:', renderErr);
                                        diffView.innerHTML = '<span style="color: var(--vscode-errorForeground); font-size: 11px;">' + i18n.errorLoadingDiff + '</span>';
                                    }
                                });
                            } else if (diffView) {
                                diffView.style.display = 'none';
                                if (contentView) contentView.style.display = 'block';
                            }
                        }
                        return;
                    }

                    const classCollapseTrigger = e.target.closest('.class-header-row, .class-collapse-btn, .class-collapsed-summary');
                    if (classCollapseTrigger) {
                        e.stopPropagation();
                        const classKey = classCollapseTrigger.dataset.classKey || classCollapseTrigger.closest('.class-container')?.dataset.classKey;
                        const classContainer = classCollapseTrigger.closest('.class-container');
                        if (classKey && classContainer) {
                            const nowCollapsed = !classContainer.classList.contains('class-collapsed');
                            classContainer.classList.toggle('class-collapsed', nowCollapsed);
                            const btn = classContainer.querySelector('.class-collapse-btn');
                            if (btn) btn.textContent = nowCollapsed ? '▸' : '▾';
                            if (nowCollapsed) collapsedClasses.add(classKey);
                            else collapsedClasses.delete(classKey);
                            persistSettingPatch({ collapsedClasses: Array.from(collapsedClasses) });
                            const activeLayer = document.querySelector('.canvas-layer.active');
                            const anchorFolder = classContainer.closest('.folder-container');
                            if (activeLayer && globalLayoutMode === 'folder') {
                                resolveOverlapsAroundAnchor(activeLayer, anchorFolder);
                                if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                    requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                                }
                            } else {
                                updateCanvasSize();
                            }
                        }
                        return;
                    }

                    const elementActionsBtn = e.target.closest('.element-actions-btn');
                    if (elementActionsBtn) {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        const menu = elementActionsBtn.closest('.settings-menu-container').querySelector('.dropdown-menu');
                        menu.classList.toggle('show');
                        return;
                    }

                    const collapseTrigger = e.target.closest('.folder-collapse-btn, .folder-collapsed-summary');
                    if (collapseTrigger) {
                        e.stopPropagation();
                        const folderEl = collapseTrigger.closest('.folder-container');
                        const folderPath = collapseTrigger.dataset.folderPath || folderEl?.dataset.folderPath;
                        if (folderPath && folderEl) {
                            const willCollapse = !folderEl.classList.contains('folder-collapsed');
                            if (willCollapse) collapsedFolders.add(folderPath);
                            else collapsedFolders.delete(folderPath);
                            applyFolderCollapseInPlace(folderEl, willCollapse);
                            updateCollapseAllButtonLabel();
                            persistSettingPatch({ collapsedFolders: Array.from(collapsedFolders) });
                            updateCanvasSize();
                            if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                const activeLayer = document.querySelector('.canvas-layer.active');
                                if (activeLayer) {
                                    applyCallFlowOverlay(activeLayer);
                                    spreadOverlappingFoldersForOverlay(activeLayer);
                                    requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                                }
                            }
                        }
                        return;
                    }

                const focusBtn = e.target.closest('.entity-focus-btn');
                if (focusBtn) {
                    e.stopPropagation();
                    const entityItem = focusBtn.closest('.entity-item');
                    const fileGroup = focusBtn.closest('.file-group');
                    
                    if (entityItem && fileGroup) {
                        const filePath = fileGroup.dataset.filePath;
                        const entityPath = entityItem.dataset.entityPath || entityItem.dataset.originalIndex;
                        if (filePath && entityPath !== undefined && entityPath !== '') {
                            activateCallFlow(filePath, entityPath, true);
                        }
                    }
                    return;
                }



                    const entityItem = e.target.closest('.entity-item');
                    if (entityItem) {
                        if (!e.target.closest('.dropdown-menu')) {
                            e.stopPropagation();
                            if (entityItem === focusedEntityElement) {
                                defocusEntity(entityItem);
                            } else {
                                if (focusedEntityElement) {
                                    defocusEntity(focusedEntityElement);
                                }
                                focusEntity(entityItem);
                            }
                        }
                    } else {
                        if (focusedEntityElement) {
                            defocusEntity(focusedEntityElement);
                        }
                    }
                    
                    const menuItem = e.target.closest('.dropdown-menu .menu-item');
                    if (menuItem && menuItem.closest('.element-actions-menu')) {
                        e.stopPropagation();
                        const action = menuItem.dataset.action;
                        const element = menuItem.closest('.entity-item');
                        const fileGroup = menuItem.closest('.file-group');
                        
                        if (action === 'copy-element-content' && element && fileGroup) {
                            const filePath = fileGroup.dataset.filePath;
                            const entityPath = element.dataset.entityPath || element.dataset.originalIndex;
                            const fileState = getVisibleFileState(filePath, currentEpisodeIndex);
                            const entity = resolveEntityByPath(fileState, entityPath);
                            
                            if (entity) {
                                const content = entity.content || '';
                                navigator.clipboard.writeText(content);
                            }
                        } else if (action === 'open-at-element' && element && fileGroup) {
                            const filePath = fileGroup.dataset.filePath;
                            const entityPath = element.dataset.entityPath || element.dataset.originalIndex;
                            const fileState = getVisibleFileState(filePath, currentEpisodeIndex);
                            const entity = resolveEntityByPath(fileState, entityPath);

                            if (entity && typeof entity.startLine === 'number') {
                                vscode.postMessage({
                                    command: 'chronex:evolutionMap.openFileAtLine',
                                    payload: {
                                        filePath: filePath,
                                        lineNumber: entity.startLine,
                                        episodeIndex: currentEpisodeIndex 
                                    }
                                });
                            }
                        } else if (action === 'collect-versions' && element && fileGroup) {
                            const filePath = fileGroup.dataset.filePath;
                            const entitySignature = element.dataset.entitySignature;
                            const entityLabel = element.dataset.entityLabel;                            
                            const allSameSig = Array.from(fileGroup.querySelectorAll(\`.entity-item[data-entity-signature="\${entitySignature.replace(/"/g, '\\\\"')}"]\`));
                            const occurrenceIndex = allSameSig.indexOf(element);
                            console.log('[UI] Collect Versions -> Label:', entityLabel, 'Index:', occurrenceIndex);

                            vscode.postMessage({
                                command: 'evolutionMap:getElementHistory',
                                payload: { 
                                    filePath, 
                                    entitySignature,
                                    entityLabel,
                                    occurrenceIndex: occurrenceIndex > -1 ? occurrenceIndex : 0
                                }
                            });
                        }

                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        return;
                    }

                    const filterBtn = e.target.closest('.entity-filter-btn');
                    if (filterBtn) {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        const menu = filterBtn.closest('.settings-menu-container').querySelector('.dropdown-menu');
                        menu.classList.toggle('show');
                        return;
                    }

                    const actionsBtn = e.target.closest('.file-actions-btn');
                    if (actionsBtn) {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        const menu = actionsBtn.closest('.settings-menu-container').querySelector('.dropdown-menu');
                        menu.classList.toggle('show');
                        return;
                    }

                    const folderSettingsBtn = e.target.closest('.folder-settings-btn');
                    if (folderSettingsBtn) {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        const menu = folderSettingsBtn.closest('.settings-menu-container').querySelector('.dropdown-menu');
                        updateMenuCheckmarks(menu);
                        menu.classList.toggle('show');
                        return;
                    }
                    
                    const filterCheckbox = e.target.closest('.entity-filter-checkbox');
                    if(filterCheckbox) {
                        e.stopPropagation();
                        const type = filterCheckbox.dataset.type;
                        const isChecked = filterCheckbox.checked;
                        entityFilterSettings[type] = isChecked;
                        renderLayerContent(currentEpisodeIndex); 
                        return;
                    }

                    const btn = e.target.closest('.file-settings-btn');
                    if (btn) {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        
                        const filePath = btn.dataset.filePath;
                        const normalizedPath = filePath.replace(/\\\\/g, '/');
                        
                        const menu = btn.closest('.file-header').querySelector('.file-settings-menu');
                        updateMenuCheckmarks(menu);
                        menu.classList.toggle('show');
                        return;
                    }
                    
                    if (menuItem) {
                        e.stopPropagation();
                        const setting = menuItem.dataset.setting;
                        const value = menuItem.dataset.value;
                        
                        const fileGroup = menuItem.closest('.file-group');
                        const folderContainer = menuItem.closest('.folder-container');
                        const fileActionsMenu = menuItem.closest('.file-actions-menu');

                        if (fileActionsMenu) {
                            const action = menuItem.dataset.action;
                            const filePath = menuItem.dataset.filePath;
                            const trackId = menuItem.dataset.trackId;

                            switch (action) {
                                case 'copy-content':
                                    const content = getFileContentFromEpisode(filePath, currentEpisodeIndex);
                                    if (content !== null) {
                                        navigator.clipboard.writeText(content);
                                    }
                                    break;
                                case 'open-editor':
                                    vscode.postMessage({
                                        command: 'chronex:evolutionMap.openFile',
                                        payload: { filePath, trackId, episodeIndex: currentEpisodeIndex, side: false }
                                    });
                                    break;
                                case 'open-to-side':
                                    vscode.postMessage({
                                        command: 'chronex:evolutionMap.openFile',
                                        payload: { filePath, trackId, episodeIndex: currentEpisodeIndex, side: true }
                                    });
                                    break;
                                case 'show-history':
                                    vscode.postMessage({
                                        command: 'chronex:evolutionMap.showHistory',
                                        payload: { filePath, trackId }
                                    });
                                    break;
                            }
                            menuItem.closest('.dropdown-menu').classList.remove('show');
                            return;
                        }
                        
                        if (fileGroup) {
                            const filePath = fileGroup.dataset.filePath;
                            let fileSettings = fileSpecificSettings.get(filePath) || {};

                            if (setting === 'display') {
                                if (value === 'inherit') {
                                    delete fileSettings.displayMode;
                                } else {
                                    fileSettings.displayMode = value;
                                }
                            }
                            
                            if (setting === 'layout') {
                                if (value === 'inherit') {
                                    delete fileSettings.layoutMode;
                                } else {
                                    fileSettings.layoutMode = value;
                                }
                            }
                            
                            if (Object.keys(fileSettings).length > 0) {
                                fileSpecificSettings.set(filePath, fileSettings);
                            } else {
                                fileSpecificSettings.delete(filePath);
                            }
                            persistSettingPatch({ fileSpecificSettings: Object.fromEntries(fileSpecificSettings) });

                            const fileData = getVisibleFileState(filePath, currentEpisodeIndex);
                            
                            if (fileData) {
                                const isInherited = episodes[currentEpisodeIndex].files?.find(f => f.filePath === filePath) === undefined;
                                const fileToRender = isInherited ? { ...fileData, changeType: 'unchanged' } : fileData;
                                
                                const position = { x: fileGroup.offsetLeft, y: fileGroup.offsetTop };
                                const newHtml = renderFileGroup(fileToRender, position, currentEpisodeIndex);
                                
                                const tempDiv = document.createElement('div');
                                tempDiv.innerHTML = newHtml;
                                const newFileGroup = tempDiv.firstElementChild;

                                const anchorFolder = fileGroup.closest('.folder-container');
                                fileGroup.replaceWith(newFileGroup);
                                
                                newFileGroup.querySelectorAll('pre code').forEach(block => hljs.highlightElement(block));
                                const activeLayer = document.querySelector('.canvas-layer.active');
                                if (activeLayer && globalLayoutMode === 'folder') {
                                    resolveOverlapsAroundAnchor(activeLayer, anchorFolder);
                                    if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                        requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                                    }
                                } else {
                                    updateCanvasSize();
                                }
                            }
                        } else if (folderContainer) {
                            const folderPath = folderContainer.dataset.folderPath;
                            let folderSettings = folderSpecificSettings.get(folderPath) || {};

                            if (setting === 'display') {
                                if (value === 'inherit') {
                                    delete folderSettings.displayMode;
                                } else {
                                    folderSettings.displayMode = value;
                                }
                            }
                            
                            if (setting === 'sort') {
                                if (value === 'inherit') delete folderSettings.sortMode; else folderSettings.sortMode = value;
                            }

                            if (Object.keys(folderSettings).length > 0) {
                                folderSpecificSettings.set(folderPath, folderSettings);
                            } else {
                                folderSpecificSettings.delete(folderPath);
                            }
                            persistSettingPatch({ folderSpecificSettings: Object.fromEntries(folderSpecificSettings) });
                            
                            renderLayerContent(currentEpisodeIndex);
                        }
                        
                        menuItem.closest('.dropdown-menu').classList.remove('show');
                    }
                }

                function searchInCurrentEpisode(searchQuery) {
                    const currentEpisode = episodes[currentEpisodeIndex];
                    if (!currentEpisode || !currentEpisode.files) {
                        return;
                    }

                    const allEntities = [];
                    currentEpisode.files.forEach(file => {
                        if (file.entities) {
                            file.entities.forEach((entity, index) => {
                                allEntities.push({
                                    filePath: file.filePath,
                                    entity: entity,
                                    entityIndex: index
                                });
                            });
                        }
                    });

                    const results = allEntities.filter(item => {
                        const entity = item.entity;
                        const searchText = searchQuery.toLowerCase();
                        
                        if (entity.label && entity.label.toLowerCase().includes(searchText)) return true;
                        if (entity.content && entity.content.toLowerCase().includes(searchText)) return true;
                        if (entity.signature && entity.signature.toLowerCase().includes(searchText)) return true;
                        
                        return false;
                    });
                    // console.log(\`[EvolutionMap] Found \${results.length} matches\`);                    
                    focusedEntities = results.map(item => ({
                        filePath: item.filePath,
                        versions: [{
                            signature: item.entity.signature || item.entity.label
                        }]
                    }));
                    
                    results.forEach(item => {
                        const fileSettings = fileSpecificSettings.get(item.filePath) || {};
                        fileSettings.displayMode = 'preview';
                        fileSpecificSettings.set(item.filePath, fileSettings);
                    });
                    
                    applyFocusMode();
                }

                function initializeFolderDrag(e) {
                    if (globalLayoutMode !== 'folder') return;

                    const label = e.currentTarget;
                    if (!label) return;

                    const element = label.closest('.folder-container');
                    if (!element) return;

                    e.preventDefault();
                    e.stopPropagation();

                    const panzoom = panzoomInstances.get(currentEpisodeIndex);
                    if (!panzoom) return;
                    
                    try {
                        panzoom.pause();

                        const transform = panzoom.getTransform();
                        const startX = e.clientX;
                        const startY = e.clientY;
                        const elementStartX = element.offsetLeft;
                        const elementStartY = element.offsetTop;

                        element.classList.add('folder-dragging');
                        document.body.style.cursor = 'grabbing';
                        let arrowRafPending = false;

                        function onDragMove(moveEvent) {
                            if ((moveEvent.buttons & 1) === 0) {
                                onDragEnd();
                                return;
                            }
                            const dx = (moveEvent.clientX - startX) / transform.scale;
                            const dy = (moveEvent.clientY - startY) / transform.scale;
                            element.style.left = \`\${Math.round(elementStartX + dx)}px\`;
                            element.style.top = \`\${Math.round(elementStartY + dy)}px\`;
                            if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay' && !arrowRafPending) {
                                arrowRafPending = true;
                                requestAnimationFrame(() => {
                                    arrowRafPending = false;
                                    const activeLayer = document.querySelector('.canvas-layer.active');
                                    if (activeLayer) drawCallFlowArrows(activeLayer);
                                });
                            }
                        }

                        function onDragEnd() {
                            panzoom.resume();
                            element.classList.remove('folder-dragging');
                            document.body.style.cursor = '';

                            const path = element.dataset.folderPath;
                            const epMap = getEpisodeFolderMap(currentEpisodeIndex);
                            epMap[path] = { x: element.offsetLeft, y: element.offsetTop };
                            persistEpisodeFolderPositions();

                            updateCanvasSize();
                            if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                const activeLayer = document.querySelector('.canvas-layer.active');
                                if (activeLayer) drawCallFlowArrows(activeLayer);
                            }

                            document.removeEventListener('mousemove', onDragMove);
                            document.removeEventListener('mouseup', onDragEnd);
                            window.removeEventListener('blur', onDragEnd);
                        }

                        document.addEventListener('mousemove', onDragMove);
                        document.addEventListener('mouseup', onDragEnd);
                        window.addEventListener('blur', onDragEnd);
                    } catch (error) {
                        console.error('Error during folder drag:', error);
                        panzoom.resume();
                    }
                }

                function handleMainCanvasMouseEvents(e) {
                    if (e.type === 'mousedown') {
                        isDragging = false;
                        mouseDownPos.x = e.clientX;
                        mouseDownPos.y = e.clientY;
                    } else if (e.type === 'mousemove' && e.buttons === 1) {
                        const dx = Math.abs(e.clientX - mouseDownPos.x);
                        const dy = Math.abs(e.clientY - mouseDownPos.y);
                        if (dx > 5 || dy > 5) {
                            isDragging = true;
                        }
                    }
                }

                function resetView() {
                    cameraStates.clear();
                    autoFittedLayers.clear();
                    if (fitLayerToContent(currentEpisodeIndex)) {
                        autoFittedLayers.add(currentEpisodeIndex);
                        return;
                    }
                    const container = document.getElementById('main-canvas-container');
                    if (!container) return;
                    const containerRect = container.getBoundingClientRect();
                    const centerX = containerRect.width / 4;
                    const centerY = containerRect.height / 4;
                    const defaultScale = 0.8;
                    const activeInstance = ensurePanzoom(currentEpisodeIndex);
                    if (activeInstance) {
                        activeInstance.zoomAbs(0, 0, defaultScale);
                        activeInstance.moveTo(centerX, centerY);
                    }
                }

                function setupEventListeners() {
                    const mainCanvasContainer = document.getElementById('main-body');
                    if (mainCanvasContainer) {
                        mainCanvasContainer.addEventListener('contextmenu', (e) => {
                            e.preventDefault();
                        });
                    }

                    // Right-mouse-button (RMB) drag panning on the Evolution Map canvas
                    const canvasPanHost = document.getElementById('main-canvas-container');
                    if (canvasPanHost) {
                        let rmbPanning = false;
                        let rmbLastX = 0;
                        let rmbLastY = 0;
                        const stopRmbPan = () => {
                            if (!rmbPanning) return;
                            rmbPanning = false;
                            canvasPanHost.style.cursor = '';
                            saveCameraState(currentEpisodeIndex);
                            schedulePersistCamera(currentEpisodeIndex);
                        };
                        canvasPanHost.addEventListener('mousedown', (e) => {
                            if (e.button !== 2) return;
                            if (e.target && e.target.closest && e.target.closest('.no-pan')) return;
                            rmbPanning = true;
                            rmbLastX = e.clientX;
                            rmbLastY = e.clientY;
                            canvasPanHost.style.cursor = 'grabbing';
                            e.preventDefault();
                        });
                        window.addEventListener('mousemove', (e) => {
                            if (!rmbPanning) return;
                            if ((e.buttons & 2) === 0) {
                                stopRmbPan();
                                return;
                            }
                            const dx = e.clientX - rmbLastX;
                            const dy = e.clientY - rmbLastY;
                            rmbLastX = e.clientX;
                            rmbLastY = e.clientY;
                            const inst = ensurePanzoom(currentEpisodeIndex);
                            if (inst && (dx !== 0 || dy !== 0)) {
                                inst.moveBy(dx, dy, false);
                                if (cachedFlowArrowGeometry.length > 0) {
                                    schedulePaintCallFlowCanvas();
                                }
                            }
                        });
                        window.addEventListener('mouseup', (e) => {
                            if (rmbPanning && e.button === 2) {
                                stopRmbPan();
                            }
                        });
                        window.addEventListener('blur', stopRmbPan);
                    }

                    const sponsorBtn = document.getElementById('sponsor-btn');
                    const sponsorMenu = document.getElementById('sponsor-menu');
                    if (sponsorBtn && sponsorMenu) {
                        sponsorBtn.addEventListener('click', (e) => {
                            e.stopPropagation(); 
                            
                            document.querySelectorAll('.dropdown-menu').forEach(m => {
                                if (m !== sponsorMenu) m.classList.remove('visible');
                            });
                            
                            sponsorMenu.classList.toggle('visible');
                            // console.log('Sponsor menu toggled');
                        });
                    }
                    document.querySelectorAll('.sponsor-link').forEach(item => {
                        item.addEventListener('click', (e) => {
                            const url = e.currentTarget.getAttribute('data-url');
                            if (url) {
                                vscode.postMessage({ 
                                    command: 'chronex:evolutionMap.openExternal', 
                                    payload: { url: url } 
                                });
                            }
                            if (sponsorMenu) sponsorMenu.classList.remove('visible');
                        });
                    });

                    document.getElementById('refresh-btn').addEventListener('click', () => {
                        vscode.postMessage({ command: 'evolutionMap:refresh' });
                    });

                    const filesModeBtn = document.getElementById('files-mode-btn');
                    if (filesModeBtn) {
                        updateFilesModeLabel();
                        filesModeBtn.addEventListener('click', () => {
                            showOnlyChanges = !showOnlyChanges;
                            persistSettingPatch({ showOnlyChanges });
                            updateFilesModeLabel();
                            reloadCurrentEpisode();
                        });
                    }

                    const foldersCollapseBtn = document.getElementById('folders-collapse-btn');
                    if (foldersCollapseBtn) {
                        foldersCollapseBtn.addEventListener('click', () => {
                            const activeLayer = document.querySelector('.canvas-layer.active');
                            const folders = activeLayer ? Array.from(activeLayer.children).filter(el => el.classList && el.classList.contains('folder-container')) : [];
                            if (folders.length === 0) return;
                            const allCollapsed = folders.every(f => f.classList.contains('folder-collapsed'));
                            const willCollapse = !allCollapsed;
                            folders.forEach(f => {
                                const fp = f.dataset.folderPath;
                                if (!fp) return;
                                if (willCollapse) collapsedFolders.add(fp);
                                else collapsedFolders.delete(fp);
                                applyFolderCollapseInPlace(f, willCollapse);
                            });
                            updateCollapseAllButtonLabel();
                            persistSettingPatch({ collapsedFolders: Array.from(collapsedFolders) });
                            updateCanvasSize();
                            if (activeFlowTarget && activeFlowGraph && flowMode === 'overlay') {
                                applyCallFlowOverlay(activeLayer);
                                spreadOverlappingFoldersForOverlay(activeLayer);
                                requestAnimationFrame(() => drawCallFlowArrows(activeLayer));
                            }
                        });
                    }

                    const zoomByFactor = (factor) => {
                        const inst = ensurePanzoom(currentEpisodeIndex);
                        const container = document.getElementById('main-canvas-container');
                        if (!inst || !container) return;
                        const rect = container.getBoundingClientRect();
                        const cx = rect.width / 2;
                        const cy = rect.height / 2;
                        const cur = inst.getTransform();
                        const nextScale = Math.max(0.03, Math.min(2.5, (cur.scale || 1) * factor));
                        inst.zoomAbs(cx, cy, nextScale);
                        saveCameraState(currentEpisodeIndex);
                        updateZoomIndicator(nextScale);
                        schedulePersistCamera(currentEpisodeIndex);
                    };

                    const zoomInBtn = document.getElementById('zoom-in');
                    if (zoomInBtn) zoomInBtn.addEventListener('click', () => zoomByFactor(1.25));
                    const zoomOutBtn = document.getElementById('zoom-out');
                    if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => zoomByFactor(0.75));
                    const fitViewBtn = document.getElementById('fit-view');
                    if (fitViewBtn) {
                        fitViewBtn.addEventListener('click', () => {
                            fitLayerToContent(currentEpisodeIndex);
                            autoFittedLayers.add(currentEpisodeIndex);
                            schedulePersistCamera(currentEpisodeIndex);
                        });
                    }

                    document.addEventListener('keydown', (e) => {
                        if (e.key === 'Escape' && activeFlowTarget) {
                            clearCallFlow();
                        }
                    });

                    document.getElementById('nav-up-btn').addEventListener('click', () => setActiveNode(activeNodeIndex - 1));
                    document.getElementById('nav-down-btn').addEventListener('click', () => setActiveNode(activeNodeIndex + 1));
                    const navCenterBtn = document.getElementById('nav-center-btn');
                    if (navCenterBtn) navCenterBtn.addEventListener('click', () => centerNavigatorOnNode(activeNodeIndex, true));
                    const navZoomInBtn = document.getElementById('nav-zoom-in-btn');
                    if (navZoomInBtn) navZoomInBtn.addEventListener('click', () => zoomNavigatorBy(1.2));
                    const navZoomOutBtn = document.getElementById('nav-zoom-out-btn');
                    if (navZoomOutBtn) navZoomOutBtn.addEventListener('click', () => zoomNavigatorBy(0.83));
                    const navZoomPct = document.getElementById('nav-zoom-percent');
                    if (navZoomPct) navZoomPct.addEventListener('click', () => resetNavigatorZoom());
                    setupNavigatorCanvasInteractions();

                    document.getElementById('nav-toggle-btn').addEventListener('click', () => {
                        const panel = document.getElementById('navigator-panel');
                        panel.classList.toggle('collapsed');
                        setTimeout(() => {
                            centerNavigatorOnNode(activeNodeIndex, false);
                            updateCanvasSize();
                        }, 250);
                    });
                    
                    document.getElementById('reset-view').addEventListener('click', () => {
                        const epKey = getEpisodeLayoutKey(currentEpisodeIndex);
                        episodeFolderPositions.delete(epKey);
                        folderPositions.clear();
                        persistSettingPatch({
                            folderPositions: {},
                            episodeFolderPositions: Object.fromEntries(episodeFolderPositions),
                            lastCamera: null,
                            lastCameraEpisodeIndex: null
                        });
                        if (globalLayoutMode === 'folder') {
                            renderLayerContent(currentEpisodeIndex);
                        }
                        resetView();
                    });
                    
                    const globalSettingsBtn = document.getElementById('global-settings-btn');
                    const globalSettingsMenu = document.getElementById('global-settings-menu');
                    globalSettingsBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        updateMenuCheckmarks(globalSettingsMenu);
                        globalSettingsMenu.classList.toggle('show');
                    });

                    const themeSelect = document.getElementById('syntax-theme-select');
                    if (themeSelect) {
                        availableThemes.forEach(theme => {
                            const option = document.createElement('option');
                            option.value = theme;
                            option.textContent = theme; 
                            if (theme === currentSyntaxTheme) {
                                option.selected = true;
                            }
                            themeSelect.appendChild(option);
                        });

                        themeSelect.addEventListener('change', (e) => {
                            const selectedTheme = e.target.value;
                            
                            if (themeUris[selectedTheme]) {
                                document.getElementById('highlight-theme-link').href = themeUris[selectedTheme];
                            }

                            vscode.postMessage({ 
                                command: 'evolutionMap:saveSetting', 
                                payload: { key: 'syntaxTheme', value: selectedTheme } 
                            });
                            
                        });
                        
                        themeSelect.addEventListener('click', (e) => {
                            e.stopPropagation();
                        });
                    }
                    
                    globalSettingsMenu.addEventListener('click', e => {
                        const menuItem = e.target.closest('.menu-item');
                        if (menuItem) {
                            const setting = menuItem.dataset.setting;
                            const value = menuItem.dataset.value;
                            let settingKey = ''; 
                            if (setting === 'display') {
                                globalDisplayMode = value;
                                settingKey = 'displayMode';
                                renderLayerContent(currentEpisodeIndex);
                            } else if (setting === 'layout') {
                                globalLayoutMode = value;
                                settingKey = 'layoutMode';
                                filePositions.clear();
                                calculateStablePositions(globalLayoutMode);
                                updateEpisodeView(currentEpisodeIndex);
                            } else if (setting === 'sort') {
                                globalSortMode = value;
                                settingKey = 'sortMode';
                                renderLayerContent(currentEpisodeIndex);
                            }
                            else if (setting === 'elements-sort') {
                                globalElementsSortMode = value;
                                settingKey = 'elementsSortMode';
                                renderLayerContent(currentEpisodeIndex);
                            }

                            if (settingKey) {
                                vscode.postMessage({ 
                                    command: 'evolutionMap:saveSetting', 
                                    payload: { key: settingKey, value: value } 
                                });
                            }
                            updateMenuCheckmarks(globalSettingsMenu);
                        }
                    });

                    const appSettingsBtn = document.getElementById('app-settings-btn');
                    const appSettingsMenu = document.getElementById('app-settings-menu');
                    appSettingsBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
                        updateMenuCheckmarks(appSettingsMenu);
                        appSettingsMenu.classList.toggle('show');
                    });

                    appSettingsMenu.addEventListener('click', e => {
                        const target = e.target;
                        if (target.matches('input[type="checkbox"]')) {
                            e.stopPropagation();
                            const setting = target.dataset.setting;
                            const isChecked = target.checked;
                            let settingKey = '';

                            if (setting === 'show-added') {
                                globalShowAddedAsFull = isChecked;
                                settingKey = 'showAddedAsFull';
                            } else if (setting === 'show-modified') {
                                globalShowModifiedAsFull = isChecked;
                                settingKey = 'showModifiedAsFull';
                            }
                            
                            if (settingKey) {
                                vscode.postMessage({ 
                                    command: 'evolutionMap:saveSetting', 
                                    payload: { key: settingKey, value: isChecked } 
                                });
                                renderLayerContent(currentEpisodeIndex);
                            }
                            return;
                        }
                        const menuItem = e.target.closest('.menu-item');
                        if (menuItem && menuItem.dataset.setting) {
                            const setting = menuItem.dataset.setting;
                            const value = menuItem.dataset.value;
                            let settingKey = '';

                            if (setting === 'initial-episode') {
                                globalInitialEpisode = value;
                                settingKey = 'initialEpisode';
                            } else if (setting === 'defocus-behavior') {
                                globalDefocusBehavior = value;
                                settingKey = 'defocusBehavior';
                            } else if (setting === 'title-click-action') {
                                globalTitleClickAction = value;
                                settingKey = 'titleClickAction';
                            }

                            if (settingKey) {
                                vscode.postMessage({ 
                                    command: 'evolutionMap:saveSetting', 
                                    payload: { key: settingKey, value: value } 
                                });
                            }
                            updateMenuCheckmarks(appSettingsMenu);
                        }
                    });

                    const mainCanvas = document.getElementById('main-canvas');
                    mainCanvas.addEventListener('mousedown', handleMainCanvasMouseEvents);
                    mainCanvas.addEventListener('mousemove', handleMainCanvasMouseEvents);
                    
                    mainCanvas.addEventListener('click', handleMainCanvasClick);
                    
                    window.addEventListener('click', () => {
                        document.querySelectorAll('.dropdown-menu.show').forEach(menu => menu.classList.remove('show'));
                    });

                    const popup = document.getElementById('element-detail-popup');
                    if (popup) {
                        popup.querySelector('.close-popup-btn').addEventListener('click', () => {
                            popup.classList.add('hidden');
                        });
                        popup.addEventListener('click', (e) => {
                            if (e.target.matches('.popup-button')) {
                                const checkpointId = e.target.dataset.checkpointId;
                                if (checkpointId) {
                                    vscode.postMessage({
                                        command: 'evolutionMap:openAttachmentFolder',
                                        payload: { checkpointId }
                                    });
                                }
                            }
                        });
                    }

                    const welcomeFirstEpBtn = document.getElementById('welcome-first-episode-btn');
                    if (welcomeFirstEpBtn) {
                        welcomeFirstEpBtn.addEventListener('click', (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const firstEpIdx = mapNodes.findIndex(n => n.type === 'EPISODE_START');
                            if (firstEpIdx !== -1) {
                                setActiveNode(firstEpIdx);
                            }
                        });
                    }

                    const welcomeResumeBtn = document.getElementById('welcome-resume-btn');
                    if (welcomeResumeBtn) {
                        welcomeResumeBtn.addEventListener('click', (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const resumeIdx = findSavedResumeNodeIndex();
                            if (resumeIdx !== -1) {
                                if (savedSettings.lastCamera && typeof savedSettings.lastCameraEpisodeIndex === 'number') {
                                    restoredSavedCameraForEpisode = savedSettings.lastCameraEpisodeIndex;
                                }
                                setActiveNode(resumeIdx);
                            }
                        });
                    }

                    const searchInput = document.getElementById('search-input');
                    if (searchInput) {
                        searchInput.addEventListener('keydown', (e) => {
                            if (e.key === 'Enter') {
                                const query = searchInput.value;                                
                                vscode.postMessage({
                                    command: 'evolutionMap:performSearch',
                                    payload: { query: query }
                                });
                                if (query === '') {
                                    focusedEntities = [];
                                    applyFocusMode();
                                }
                            }
                        });
                    }

                    let resizeTimeout;
                    window.addEventListener('resize', () => {
                        clearTimeout(resizeTimeout);
                        resizeTimeout = setTimeout(() => {
                            updateCanvasSize();
                            restoreCameraState(currentEpisodeIndex);
                            const flowBar = document.getElementById('call-flow-bar');
                            if (flowBar && !flowBar.classList.contains('hidden')) {
                                applyFlowBarGeometry(flowBar);
                            }
                        }, 250);
                    });
                }

                function renderMainstreamBar() {
                    const bar = document.getElementById('mainstream-path-bar');
                    if (!bar) return;
                    if (!mainstreamPath || mainstreamPath.length === 0) {
                        bar.style.display = 'none';
                        return;
                    }
                    bar.style.display = 'flex';
                    bar.innerHTML = '';
                    bar.title = i18n.mainstreamPathTooltip;

                    const labelSpan = document.createElement('span');
                    labelSpan.className = 'ms-label';
                    labelSpan.textContent = i18n.mainstreamPathLabel;
                    bar.appendChild(labelSpan);

                    const stepsDiv = document.createElement('div');
                    stepsDiv.className = 'ms-steps';

                    mainstreamPath.forEach((step, idx) => {
                        if (idx > 0) {
                            const arrow = document.createElement('span');
                            arrow.className = 'ms-arrow';
                            arrow.textContent = '→';
                            stepsDiv.appendChild(arrow);
                        }
                        const stepSpan = document.createElement('span');
                        stepSpan.className = 'ms-step' + (step.id === mainstreamTrackId ? ' ms-head' : '');
                        stepSpan.textContent = step.name;
                        stepSpan.addEventListener('click', () => {
                            const targetIdx = mapNodes.findIndex(n => n.type === 'TRACK_START' && n.trackId === step.id);
                            if (targetIdx !== -1) {
                                setActiveNode(targetIdx);
                            }
                        });
                        stepsDiv.appendChild(stepSpan);
                    });

                    bar.appendChild(stepsDiv);
                }

                function renderNavigator() {
                    renderMainstreamBar();
                    const container = document.getElementById('metro-map-container');
                    if (!container || !mapNodes.length) return;

                    const mapHeight = (mapNodes.length - 1) * PADDING_Y + 140;
                    container.style.height = \`\${mapHeight}px\`;

                    const nodeYPosition = new Map();
                    mapNodes.forEach((node, index) => {
                        nodeYPosition.set(node.id, (index * PADDING_Y) + 50);
                    });

                    const tracks = new Map();
                    trackColumns.clear();
                    const trackTimeSpans = new Map();
                    const nodesByTrack = new Map();
                    
                    mapNodes.forEach(node => {
                        if (!nodesByTrack.has(node.trackId)) nodesByTrack.set(node.trackId, []);
                        nodesByTrack.get(node.trackId).push(node);
                    });

                    const trackTree = mapNodes.filter(n => n.type === 'TRACK_START');

                    trackTree.forEach(trackNode => {
                        const trackNodes = nodesByTrack.get(trackNode.trackId) || [];
                        if (trackNodes.length > 0) {
                            const startTime = trackNodes[0].timestamp;
                            const endTime = trackNodes[trackNodes.length - 1].timestamp;
                            trackTimeSpans.set(trackNode.trackId, { start: startTime, end: endTime });
                        }
                    });

                    const sortedTracks = [...trackTree].sort((a, b) => a.timestamp - b.timestamp);

                    sortedTracks.forEach(trackNode => {
                        const parentId = trackNode.parentId;
                        const parentColumn = parentId ? trackColumns.get(parentId) : -1;
                        let targetColumn = (parentColumn === undefined) ? 0 : parentColumn + 1;
                        
                        const myTimeSpan = trackTimeSpans.get(trackNode.trackId);
                        if (!myTimeSpan) {
                            trackColumns.set(trackNode.trackId, targetColumn);
                            return;
                        }

                        while (true) {
                            let hasCollision = false;
                            for (const [otherTrackId, otherColumn] of trackColumns.entries()) {
                                if (otherColumn === targetColumn) {
                                    const otherTimeSpan = trackTimeSpans.get(otherTrackId);
                                    if (otherTimeSpan && Math.max(myTimeSpan.start, otherTimeSpan.start) <= Math.min(myTimeSpan.end, otherTimeSpan.end)) {
                                        hasCollision = true;
                                        break;
                                    }
                                }
                            }

                            if (hasCollision) {
                                targetColumn++;
                            } else {
                                break;
                            }
                        }
                        trackColumns.set(trackNode.trackId, targetColumn);
                    });
                    
                    // Цвет трека берётся из его поля color (ключ темы VS Code, напр. "charts.blue"),
                    // чтобы совпадать с цветом в проводнике Chronex; в вебвью это CSS-переменная --vscode-*.
                    const trackColorMap = new Map();
                    let colorIndex = 0;
                    for (const trackId of trackColumns.keys()) {
                        const trackNode = trackTree.find(t => t.trackId === trackId);
                        const colorKey = trackNode && trackNode.color;
                        if (colorKey) {
                            trackColorMap.set(trackId, \`var(--vscode-\${String(colorKey).replace(/\\./g, '-')})\`);
                        } else {
                            trackColorMap.set(trackId, \`var(--track-line-color-\${(colorIndex % 6) + 1})\`);
                            colorIndex++;
                        }
                    }

                    const trackEffectiveEndYs = new Map();
                    for (const trackId of trackColumns.keys()) {
                        const trackNodes = nodesByTrack.get(trackId) || [];
                        
                        let maxY = 0;
                        if (trackNodes.length > 0) {
                            maxY = nodeYPosition.get(trackNodes[trackNodes.length - 1].id);
                        }

                        const children = trackTree.filter(childNode => childNode.parentId === trackId);
                        
                        for (const child of children) {
                            const childStartNode = (nodesByTrack.get(child.trackId) || [])[0];
                            if (childStartNode) {
                                const childStartY = nodeYPosition.get(childStartNode.id);
                                maxY = Math.max(maxY, childStartY);
                            }
                        }
                        trackEffectiveEndYs.set(trackId, maxY);
                    }

                    let html = '';
                    let lastRenderedDate = null;
                    const trackYRanges = [];

                    for (const [trackId, column] of trackColumns.entries()) {
                        const trackNodes = nodesByTrack.get(trackId) || [];
                        if (trackNodes.length === 0) continue;
                        const trackColorVar = trackColorMap.get(trackId);
                        const posX = column * TRACK_WIDTH;
                        const startY = nodeYPosition.get(trackNodes[0].id);
                        
                        const endY = trackEffectiveEndYs.get(trackId);
                        const height = endY - startY;

                        if (height >= 0) {
                             trackYRanges.push({ col: column, startY, endY });
                             html += \`<div class="track-line-container" style="left: \${posX}px; top: \${startY}px; height: \${height}px; --track-color: \${trackColorVar};"></div>\`;
                        }
                    }

                    trackTree.forEach(trackInfo => {
                        const column = trackColumns.get(trackInfo.trackId);
                        if (trackInfo.parentId && trackColumns.has(trackInfo.parentId)) {
                            const trackColorVar = trackColorMap.get(trackInfo.trackId);
                            const posX = column * TRACK_WIDTH;
                            const parentColumn = trackColumns.get(trackInfo.parentId);
                            const parentX = parentColumn * TRACK_WIDTH;
                            const branchY = nodeYPosition.get(trackInfo.id);
                            const branchWidth = posX - parentX;
                            html += \`<div class="track-branch-line" style="left: \${parentX}px; top: \${branchY}px; width: \${branchWidth}px; --track-color: \${trackColorVar};"></div>\`;
                        }
                    });

                    mapNodes.forEach((node, index) => {
                        const column = trackColumns.get(node.trackId) || 0;
                        const posX = column * TRACK_WIDTH;
                        const posY = nodeYPosition.get(node.id);
                        const trackColorVar = trackColorMap.get(node.trackId);
                        
                        const trackInfo = trackTree.find(t => t.trackId === node.trackId);
                        const trackName = trackInfo ? trackInfo.label.replace("Track '", "").replace("' started", "").replace("Начало трека '", "").replace(/'$/g, "") : node.trackId;
                        const isMainstreamHead = node.trackId === mainstreamTrackId;
                        const isOnMainstreamPath = Array.isArray(mainstreamLineageIds) && mainstreamLineageIds.includes(node.trackId);
                        const formattedLabel = formatNodeLabel(node.label);
                        let tooltipText = \`${i18n.track || 'Track'}: \${trackName}\`;
                        if (isMainstreamHead) {
                            tooltipText += \` (★ \${i18n.mainstreamLabel})\`;
                        } else if (isOnMainstreamPath) {
                            tooltipText += \` (◆ \${i18n.mainstreamLabel})\`;
                        }
                        if (node.type === 'EPISODE_START' && node.data) {
                            const startTime = new Date(node.data.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            const endTime = new Date(node.data.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                            tooltipText += \`\\n${i18n.period || 'Period'}: \${startTime} - \${endTime}\`;
                        } else {
                            tooltipText += \`\\n${i18n.event || 'Event'}: \${formattedLabel}\\n${i18n.time || 'Time'}: \${new Date(node.timestamp).toLocaleString()}\`;
                        }
                        const mainstreamBadge = node.type === 'TRACK_START'
                            ? (isMainstreamHead ? ' ★' : (isOnMainstreamPath ? ' ◆' : ''))
                            : '';
                        const label = node.type === 'EPISODE_START' ? '' : (formattedLabel + mainstreamBadge);
                        const mainstreamClasses = isMainstreamHead ? 'mainstream-head mainstream-path' : (isOnMainstreamPath ? 'mainstream-path' : '');

                        html += \`
                            <div class="metro-node \${node.type} \${mainstreamClasses}" data-node-index="\${index}" 
                                 style="left: \${posX}px; top: \${posY}px; --track-color: \${trackColorVar};"
                                 title="\${escapeHtml(tooltipText)}">
                                <div class="node-icon"></div>
                                <span class="node-label">\${escapeHtml(label)}</span>
                            </div>
                        \`;

                        if (node.type === 'EPISODE_START' && node.data) {
                            const startDate = new Date(node.data.startTime);
                            const endDate = new Date(node.data.endTime);
                            
                            const options = { hour: '2-digit', minute: '2-digit' };
                            const timeFormat = new Intl.DateTimeFormat(undefined, options);

                            const startTimeStr = timeFormat.format(startDate);
                            const endTimeStr = timeFormat.format(endDate);
                            const dateStr = startDate.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' });

                            let displayStr = '';
                            if (lastRenderedDate !== dateStr) {
                                displayStr = \`\${dateStr} \${startTimeStr} - \${endTimeStr}\`;
                                lastRenderedDate = dateStr;
                            } else {
                                displayStr = \`\${startTimeStr} - \${endTimeStr}\`;
                            }
                            
                            const nodeIconOffset = 15;
                            // Clear any parallel track lines running to the right of this node at the same vertical row
                            let maxActiveColAtRow = column;
                            for (let ri = 0; ri < trackYRanges.length; ri++) {
                                const tr = trackYRanges[ri];
                                if (posY >= tr.startY - 4 && posY <= tr.endY + 4 && tr.col > maxActiveColAtRow) {
                                    maxActiveColAtRow = tr.col;
                                }
                            }
                            const leaderW = Math.max(24, (maxActiveColAtRow - column) * TRACK_WIDTH + 24);
                            html += \`
                                <div class="timestamp-container" style="top: \${posY}px; left: \${posX + nodeIconOffset}px;">
                                    <div class="timestamp-line" style="width: \${leaderW}px;"></div>
                                    <div class="timestamp-text">\${displayStr}</div>
                                </div>
                            \`;
                        }
                    });

                    let maxCol = 0;
                    for (const col of trackColumns.values()) { if (col > maxCol) maxCol = col; }
                    navMapWidth = Math.max(320, (maxCol + 1) * TRACK_WIDTH + 280);
                    navMapHeight = mapHeight;
                    container.style.width = \`\${navMapWidth}px\`;
                    container.innerHTML = html;
                    applyNavTransform(false);
                    
                    container.querySelectorAll('.metro-node').forEach(nodeEl => {
                        nodeEl.addEventListener('click', (e) => {
                            if (navJustDragged) {
                                e.preventDefault();
                                e.stopPropagation();
                                return;
                            }
                            e.preventDefault();
                            e.stopPropagation();
                            const nodeIndex = parseInt(nodeEl.dataset.nodeIndex, 10);
                            const nodeData = mapNodes[nodeIndex];
                            if (nodeData && nodeData.type === 'CHECKPOINT' && nodeData.data?.checkpointId) {
                                vscode.postMessage({
                                    command: 'evolutionMap:getCheckpointDetails',
                                    payload: { checkpointId: nodeData.data.checkpointId }
                                });
                            }
                            setActiveNode(nodeIndex);
                        });
                    });
                }

                // --- Interactive Pannable & Zoomable Navigator Canvas ---
                const navView = { x: 30, y: 0, scale: 1 };
                let navMapWidth = 360;
                let navMapHeight = 600;
                let navJustDragged = false;
                let navCanvasListenersBound = false;

                function clampNavView() {
                    const host = document.getElementById('navigator-content');
                    if (!host) return;
                    const vw = host.clientWidth || 300;
                    const vh = host.clientHeight || 400;
                    const scaledW = navMapWidth * navView.scale;
                    const scaledH = navMapHeight * navView.scale;
                    const minX = Math.min(30, vw - scaledW - 24);
                    const maxX = Math.max(36, vw * 0.65);
                    const minY = Math.min(0, vh - scaledH - 40);
                    const maxY = Math.max(40, vh * 0.35);
                    navView.x = Math.max(minX, Math.min(maxX, navView.x));
                    navView.y = Math.max(minY, Math.min(maxY, navView.y));
                }

                function applyNavTransform(smooth = false) {
                    const metro = document.getElementById('metro-map-container');
                    if (!metro) return;
                    clampNavView();
                    metro.classList.toggle('nav-smooth', !!smooth);
                    metro.style.transform = \`translate3d(\${Math.round(navView.x)}px, \${Math.round(navView.y)}px, 0) scale(\${navView.scale})\`;
                    const pctEl = document.getElementById('nav-zoom-percent');
                    if (pctEl) pctEl.textContent = Math.round(navView.scale * 100) + '%';
                }

                function centerNavigatorOnNode(index, smooth = true) {
                    const host = document.getElementById('navigator-content');
                    if (!host || !mapNodes || index < 0 || index >= mapNodes.length) return;
                    const node = mapNodes[index];
                    const col = trackColumns.get(node.trackId) || 0;
                    const nodeX = col * TRACK_WIDTH;
                    const nodeY = (index * PADDING_Y) + 50;
                    const vw = host.clientWidth || 300;
                    const vh = host.clientHeight || 400;
                    // Place node around ~20% from left (or centered if collapsed) so timestamp to its right stays readable
                    const panel = document.getElementById('navigator-panel');
                    const targetScreenX = (panel && panel.classList.contains('collapsed')) ? (vw * 0.5) : Math.min(72, vw * 0.22);
                    navView.x = targetScreenX - nodeX * navView.scale;
                    navView.y = (vh * 0.45) - nodeY * navView.scale;
                    applyNavTransform(smooth);
                }

                function autoSlideNavXToVisibleBranch() {
                    const host = document.getElementById('navigator-content');
                    if (!host || !mapNodes || mapNodes.length === 0) return;
                    const vw = host.clientWidth || 300;
                    const vh = host.clientHeight || 400;
                    const topY = (-navView.y) / navView.scale;
                    const botY = (vh - navView.y) / navView.scale;

                    let minNodeX = Infinity;
                    let maxNodeX = -Infinity;
                    let count = 0;
                    for (let i = 0; i < mapNodes.length; i++) {
                        const y = (i * PADDING_Y) + 50;
                        if (y < topY - PADDING_Y || y > botY + PADDING_Y) continue;
                        const x = (trackColumns.get(mapNodes[i].trackId) || 0) * TRACK_WIDTH;
                        if (x < minNodeX) minNodeX = x;
                        if (x > maxNodeX) maxNodeX = x;
                        count++;
                    }
                    if (count === 0 || !isFinite(minNodeX)) return;

                    // If the visible branch drifted off to the right or left, gently glide it into view!
                    const screenMinX = minNodeX * navView.scale + navView.x;
                    const screenMaxX = maxNodeX * navView.scale + navView.x;
                    const desiredLeft = Math.min(56, vw * 0.2);
                    if (screenMinX > vw - 120 || screenMaxX < 20) {
                        const targetX = desiredLeft - minNodeX * navView.scale;
                        navView.x += (targetX - navView.x) * 0.35;
                    }
                }

                function zoomNavigatorBy(factor, clientX, clientY) {
                    const host = document.getElementById('navigator-content');
                    if (!host) return;
                    const rect = host.getBoundingClientRect();
                    const px = (typeof clientX === 'number' ? clientX - rect.left : rect.width / 2);
                    const py = (typeof clientY === 'number' ? clientY - rect.top : rect.height / 2);
                    const prevScale = navView.scale;
                    const nextScale = Math.max(0.35, Math.min(1.6, Number((prevScale * factor).toFixed(3))));
                    if (nextScale === prevScale) return;
                    const worldX = (px - navView.x) / prevScale;
                    const worldY = (py - navView.y) / prevScale;
                    navView.scale = nextScale;
                    navView.x = px - worldX * nextScale;
                    navView.y = py - worldY * nextScale;
                    applyNavTransform(false);
                }

                function resetNavigatorZoom() {
                    navView.scale = 1;
                    centerNavigatorOnNode(activeNodeIndex, true);
                }

                function setupNavigatorCanvasInteractions() {
                    if (navCanvasListenersBound) return;
                    const host = document.getElementById('navigator-content');
                    if (!host) return;
                    navCanvasListenersBound = true;

                    let dragging = false;
                    let dragButton = -1;
                    let startX = 0;
                    let startY = 0;
                    let lastX = 0;
                    let lastY = 0;
                    let moved = false;

                    const stopDrag = () => {
                        if (!dragging) return;
                        dragging = false;
                        dragButton = -1;
                        host.classList.remove('nav-panning');
                        if (moved) {
                            navJustDragged = true;
                            setTimeout(() => { navJustDragged = false; }, 60);
                        }
                    };

                    host.addEventListener('mousedown', (e) => {
                        if (e.button !== 0 && e.button !== 2) return;
                        dragging = true;
                        dragButton = e.button;
                        moved = false;
                        startX = lastX = e.clientX;
                        startY = lastY = e.clientY;
                    });

                    window.addEventListener('mousemove', (e) => {
                        if (!dragging) return;
                        const mask = dragButton === 2 ? 2 : 1;
                        if ((e.buttons & mask) === 0) {
                            stopDrag();
                            return;
                        }
                        const dx = e.clientX - lastX;
                        const dy = e.clientY - lastY;
                        if (!moved && (Math.abs(e.clientX - startX) > 4 || Math.abs(e.clientY - startY) > 4)) {
                            moved = true;
                            host.classList.add('nav-panning');
                        }
                        if (moved) {
                            lastX = e.clientX;
                            lastY = e.clientY;
                            navView.x += dx;
                            navView.y += dy;
                            applyNavTransform(false);
                        }
                    });

                    window.addEventListener('mouseup', () => stopDrag());
                    window.addEventListener('blur', () => stopDrag());

                    host.addEventListener('wheel', (e) => {
                        e.preventDefault();
                        const dy = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
                        const dx = e.deltaMode === 1 ? e.deltaX * 32 : e.deltaX;
                        if (e.ctrlKey) {
                            const factor = dy < 0 ? 1.12 : 0.89;
                            zoomNavigatorBy(factor, e.clientX, e.clientY);
                        } else if (e.shiftKey) {
                            navView.x -= dy;
                            applyNavTransform(false);
                        } else {
                            navView.y -= dy;
                            if (dx) navView.x -= dx;
                            autoSlideNavXToVisibleBranch();
                            applyNavTransform(false);
                        }
                    }, { passive: false });
                }

                function getNodePersistenceKey(node) {
                    if (!node) return null;
                    const epId = node.data && typeof node.data.episodeId === 'number' ? node.data.episodeId : '';
                    return \`\${node.trackId || ''}:\${node.type || ''}:\${epId}:\${node.timestamp || ''}\`;
                }

                function findSavedResumeNodeIndex() {
                    if (!savedSettings.lastActiveNodeKey || !Array.isArray(mapNodes)) return -1;
                    const idx = mapNodes.findIndex(n =>
                        (n.type === 'EPISODE_START' || n.type === 'CHECKPOINT')
                        && getNodePersistenceKey(n) === savedSettings.lastActiveNodeKey
                    );
                    return idx;
                }

                function setActiveNode(index, scroll = true) {
                    if (index < 0 || index >= mapNodes.length) return;
                    activeNodeIndex = index;
                    const targetNode = mapNodes[index];
                    if (targetNode && (targetNode.type === 'EPISODE_START' || targetNode.type === 'CHECKPOINT')) {
                        const persistNodeKey = getNodePersistenceKey(targetNode);
                        if (persistNodeKey) {
                            savedSettings.lastActiveNodeKey = persistNodeKey;
                            persistSettingPatch({ lastActiveNodeKey: persistNodeKey });
                        }
                    }
                    
                    document.querySelectorAll('.metro-node').forEach((nodeEl) => {
                        nodeEl.classList.toggle('active', parseInt(nodeEl.dataset.nodeIndex, 10) === index);
                    });
                    
                    if (scroll) {
                        centerNavigatorOnNode(index, true);
                    }

                    const activeNode = mapNodes[index];
                    const detailsPanel = document.getElementById('navigator-details-panel');
                    const detailsTitle = document.getElementById('navigator-details-title');
                    const detailsContent = document.getElementById('navigator-details-content');

                    switch (activeNode.type) {
                        case 'EPISODE_START': {
                            const episodeIndex = activeNode.data.episodeId;
                            updateEpisodeView(episodeIndex);

                            const episode = episodes[episodeIndex];
                            if (episode && episode.files) {
                                const changedFiles = episode.files.filter(f => f.changeType !== 'unchanged');
                                detailsTitle.textContent = isRuLocale
                                    ? \`Детали эпизода \${episodeIndex + 1} (изменено: \${changedFiles.length})\`
                                    : \`Episode \${episodeIndex + 1} Details (\${changedFiles.length} changed)\`;

                                if (changedFiles.length > 0) {
                                    let html = '<ul class="details-list">';
                                    changedFiles.forEach(file => {
                                        const badgeType = file.changeType;
                                        const filePath = file.filePath;
                                        const trackId = file.trackId;

                                        html += \`
                                            <li class="detail-item" data-file-path="\${escapeAttr(filePath)}" data-track-id="\${escapeAttr(trackId)}">
                                                <span class="detail-item-badge \${badgeType}">\${formatChangeType(badgeType)}</span>
                                                <span class="detail-item-label" title="\${escapeAttr(filePath)}">\${escapeHtml(filePath.split(/[\\\\/]/).pop())}</span>
                                                <div class="detail-item-actions settings-menu-container">
                                                    <div class="menu-icon detail-actions-btn no-pan" title="${i18n.actions}">
                                                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM3 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm10 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z"></path></svg>
                                                    </div>
                                                    <div class="dropdown-menu detail-actions-menu">
                                                        <div class="menu-item" data-action="center">${i18n.centerOnFile}</div>
                                                        <div class="menu-separator"></div>
                                                        <div class="menu-item" data-action="open-editor">${i18n.openInEditor}</div>
                                                        <div class="menu-item" data-action="show-history">${i18n.showFileHistory}</div>
                                                    </div>
                                                </div>
                                            </li>
                                        \`;
                                    });
                                    html += '</ul>';
                                    detailsContent.innerHTML = html;
                                } else {
                                    detailsContent.innerHTML = '<div class="no-details">' + i18n.noFilesChangedInEpisode + '</div>';
                                }
                                detailsPanel.classList.add('expanded');
                            }
                            break;
                        }
                        case 'TRACK_START': {
                            const parentId = activeNode.parentId;
                            let episodeToShow = -1;

                            if (parentId !== null) {
                                for (let i = index - 1; i >= 0; i--) {
                                    const prevNode = mapNodes[i];
                                    if (prevNode.trackId === parentId && prevNode.type === 'EPISODE_START') {
                                        episodeToShow = prevNode.data.episodeId;
                                        break;
                                    }
                                }
                            }
                            
                            updateEpisodeView(episodeToShow);

                            detailsTitle.textContent = i18n.episodeDetails;
                            detailsContent.innerHTML = '';
                            detailsPanel.classList.remove('expanded');
                            break;
                        }
                        case 'CHECKPOINT': {
                            const trackId = activeNode.trackId;
                            let episodeToShow = -1;

                            for (let i = index - 1; i >= 0; i--) {
                                const prevNode = mapNodes[i];
                                if ((prevNode.trackId === trackId || prevNode.trackId === activeNode.parentId) && prevNode.type === 'EPISODE_START') {
                                    episodeToShow = prevNode.data.episodeId;
                                    break;
                                }
                            }
                            if (episodeToShow === -1) {
                                for (let i = index - 1; i >= 0; i--) {
                                    const prevNode = mapNodes[i];
                                    if (prevNode.type === 'EPISODE_START') {
                                        episodeToShow = prevNode.data.episodeId;
                                        break;
                                    }
                                }
                            }
                            
                            updateEpisodeView(episodeToShow);

                            detailsTitle.textContent = i18n.episodeDetails;
                            detailsContent.innerHTML = '';
                            detailsPanel.classList.remove('expanded');
                            break;
                        }
                    }
                }

                function centerOnFp(filePath) {
                    const activeLayer = document.querySelector('.canvas-layer.active');
                    const fileGroup = activeLayer.querySelector(\`.file-group[data-file-path="\${escapeAttr(filePath)}"]\`);
                    
                    if (!fileGroup) return;
                    
                    const container = document.getElementById('main-canvas-container');
                    const containerRect = container.getBoundingClientRect();
                    const fileRect = fileGroup.getBoundingClientRect();
                    const instance = panzoomInstances.get(currentEpisodeIndex);
                    const transform = instance.getTransform();

                    const x = (containerRect.width / 2) - (fileGroup.offsetLeft * transform.scale) - (fileRect.width / 2 * transform.scale);
                    const y = (containerRect.height / 2) - (fileGroup.offsetTop * transform.scale) - (fileRect.height / 2 * transform.scale);

                    instance.smoothMoveTo(x, y);
                    
                    const cameraState = { x, y, scale: transform.scale };
                    
                    panzoomInstances.forEach((_, episodeIndex) => {
                        cameraStates.set(episodeIndex, cameraState);
                        
                        if (episodeIndex !== currentEpisodeIndex) {
                            const otherInstance = panzoomInstances.get(episodeIndex);
                            if (otherInstance) {
                                otherInstance.zoomAbs(0, 0, transform.scale);
                                otherInstance.moveTo(x, y);
                            }
                        }
                    });
                    
                    saveCameraState(currentEpisodeIndex);
                }

                function initialize(isRefresh = false) {

                    if (!mapNodes || !mapNodes.length) {
                        document.body.innerHTML = '<div style="padding: 40px; text-align: center; color: #8b949e;">' + i18n.noHistoryAvailable + '</div>';
                        return;
                    }

                    if (typeof panzoom === 'undefined') { return; }
                    
                    if (!isRefresh) {
                        cameraStates.clear();
                        trackColumns.clear();
                    }
                    
                    panzoomInstances.forEach(inst => { try { inst.dispose(); } catch {} });
                    panzoomInstances.clear();
                    buildFileDataIndex();
                    calculateStablePositions(globalLayoutMode);
                    
                    const canvas = document.getElementById('main-canvas');
                    canvas.innerHTML = ''; 

                    episodes.forEach((_, index) => {
                        const layer = document.createElement('div');
                        layer.className = 'canvas-layer';
                        layer.id = \`layer-\${index}\`;
                        canvas.appendChild(layer);
                    });

                    renderNavigator(); 
                    
                    if (!isRefresh) {
                        const rootTrackIndex = mapNodes.findIndex(n => n.type === 'TRACK_START' && !n.parentId);
                        const welcomeStartIndex = rootTrackIndex !== -1 ? rootTrackIndex : 0;
                        let startIndex = welcomeStartIndex;
                        if (globalInitialEpisode === 'end' && mapNodes.length > 0) {
                            startIndex = mapNodes.length - 1;
                        } else if (globalInitialEpisode === 'resume') {
                            const foundIdx = findSavedResumeNodeIndex();
                            if (foundIdx !== -1) {
                                startIndex = foundIdx;
                                if (savedSettings.lastCamera && typeof savedSettings.lastCameraEpisodeIndex === 'number') {
                                    restoredSavedCameraForEpisode = savedSettings.lastCameraEpisodeIndex;
                                }
                            }
                        }
                        if (!isInitialized) {
                            setupEventListeners();
                            setupResizer();
                            setupDisplayModeHandlers(); 
                            isInitialized = true;
                        }
                        setActiveNode(startIndex);
                    } else {
                        // console.log('Refreshing view via setTimeout...');
                        
                        if (activeNodeIndex >= mapNodes.length) {
                            activeNodeIndex = mapNodes.length - 1;
                        }
                        if (currentEpisodeIndex >= episodes.length) {
                            currentEpisodeIndex = episodes.length - 1;
                        }

                        const activeNodeElement = document.querySelector(\`.metro-node[data-node-index="\${activeNodeIndex}"]\`);
                        if (activeNodeElement) {
                            document.querySelectorAll('.metro-node').forEach(n => n.classList.remove('active'));
                            activeNodeElement.classList.add('active');
                        }

                        // updateEpisodeView(currentEpisodeIndex);
                        setActiveNode(activeNodeIndex, false);
                        
                        restoreCameraState(currentEpisodeIndex);
                    }

                    const showAddedCheckbox = document.getElementById('setting-show-added');
                    if (showAddedCheckbox) showAddedCheckbox.checked = globalShowAddedAsFull;
                    const showModifiedCheckbox = document.getElementById('setting-show-modified');
                    if (showModifiedCheckbox) showModifiedCheckbox.checked = globalShowModifiedAsFull;
                    updateFilesModeLabel();
                }

                document.addEventListener('DOMContentLoaded', () => {
                    // хост держит сообщения до этого сигнала: раньше слушателя нет и они теряются
                    vscode.postMessage({ command: 'evolutionMap:ready' });
                    if (!IS_LOADING) { initialize(false); }
                });
            </script>
        </body>
        </html>
    `;
    }
}

function renderDiffContext(originalContent: string, patchLines: string[], language: string) {
    const esc = (s: string) => (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeHighlight = (text: string, lang: string): string => {
        try {
            const hl = (globalThis as any).hljs || (globalThis as any).window?.hljs;
            if (hl && typeof hl.highlight === 'function') {
                const targetLang = (lang === 'html' ? 'xml' : lang) || 'plaintext';
                if (typeof hl.getLanguage === 'function' && !hl.getLanguage(targetLang)) {
                    return esc(text);
                }
                return hl.highlight(text, { language: targetLang, ignoreIllegals: true })?.value || esc(text);
            }
        } catch {
            // Fallback safely to escaped text
        }
        return esc(text);
    };

    if (!patchLines || patchLines.length === 0) { return '<span style="opacity:0.6">No changes</span>'; }
    const cleanContent = (originalContent || '').replace(/[\r\n]+$/, '');
    const sourceLines = cleanContent.length > 0 ? cleanContent.split(/\r?\n/) : [];
    const deletions = new Set();
    const additions = new Map();

    const blockRegex = new RegExp('^(\\d+)\\s+([ADX]\\+)\\s+(\\d+)$');
    const singleRegex = new RegExp('^(\\d+)\\s+([ADX])\\s(.*)$', 's');

    for (let i = 0; i < patchLines.length; i++) {
        const line = patchLines[i];
        const blockMatch = line.match(blockRegex);
        const singleMatch = !blockMatch ? line.match(singleRegex) : null;

        if (blockMatch) {
            const lineNum = parseInt(blockMatch[1], 10);
            const type = blockMatch[2];
            const count = parseInt(blockMatch[3], 10);

            if (type === 'D+' || type === 'X+') {
                for (let k = 0; k < count; k++) { deletions.add(lineNum + k); }
                i += count;
            } else if (type === 'A+') {
                const contentBlock = [];
                for (let k = 1; k <= count; k++) {
                    if (i + k < patchLines.length) { contentBlock.push(patchLines[i + k]); }
                }
                for (let k = 0; k < contentBlock.length; k++) {
                    const targetLine = lineNum + k;
                    if (!additions.has(targetLine)) { additions.set(targetLine, []); }
                    additions.get(targetLine).push(contentBlock[k]);
                }
                i += count;
            }
        } else if (singleMatch) {
            const lineNum = parseInt(singleMatch[1], 10);
            const type = singleMatch[2];
            const content = singleMatch[3];

            if (type === 'D' || type === 'X') {
                deletions.add(lineNum);
            } else if (type === 'A') {
                if (!additions.has(lineNum)) { additions.set(lineNum, []); }
                additions.get(lineNum).push(content);
            }
        }
    }

    let html = '';
    let originalIndex = 0;
    let finalLineNum = 1;
    let safetyCounter = 0;

    while (originalIndex < sourceLines.length || additions.has(finalLineNum)) {
        if (++safetyCounter > 100000) { break; }
        const currentOriginalLineNum = originalIndex + 1;
        if (originalIndex < sourceLines.length && deletions.has(currentOriginalLineNum)) {
            const lineContent = sourceLines[originalIndex];
            const highlighted = safeHighlight(lineContent, language);
            html += `<div class="diff-line diff-remove"><div class="diff-content">${highlighted || '&nbsp;'}</div></div>`;

            originalIndex++;
            continue;
        }

        if (additions.has(finalLineNum)) {
            const addedLines = additions.get(finalLineNum);
            const addedLinesArr: string[] = Array.isArray(addedLines) ? (addedLines as string[]) : [];
            addedLinesArr.forEach((content: string) => {
                const lineContent: string = content ?? '';
                const highlighted = safeHighlight(lineContent, language);
                html += `<div class="diff-line diff-add"><div class="diff-content">${highlighted || '&nbsp;'}</div></div>`;
            });
            finalLineNum++;
            continue;
        }

        if (originalIndex < sourceLines.length) {
            const lineContent = sourceLines[originalIndex];
            const highlighted = safeHighlight(lineContent, language);
            html += `<div class="diff-line"><div class="diff-content">${highlighted || '&nbsp;'}</div></div>`;

            originalIndex++;
            finalLineNum++;
        } else {
            break;
        }
    }

    return html;
}
