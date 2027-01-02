// src/extension.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as vscode from 'vscode';
import { FileItem, ChronexItemType } from './models/FileItem';
import { ChronexFileExplorerProvider } from './providers/ChronexFileExplorerProvider';
import { WorkshopProvider } from './providers/WorkshopProvider';
import { ChroniclesProvider } from './providers/ChronicleProvider';
import { NotesEditorViewProvider } from './providers/NotesEditorViewProvider';
import { OpenEditorsProvider, OpenEditorItem } from './providers/OpenEditorsProvider';
import { ReadOnlyContentProvider } from './providers/ReadOnlyContentProvider';
import { registerDeletedFileCommands } from './providers/deletedFileActions';
import { NotesContentProvider } from './providers/NotesContentProvider';
import { NotesFileSystemProvider } from './providers/NotesFileSystemProvider';
import { copyAgentPrompt } from './agentPrompt';
import { ChronicleService } from './services/ChronicleService';
import { HistoryService } from './services/HistoryService';
import { TrackService } from './services/TrackService';
import { ChronexDiskReader } from './mcp/disk-reader';
import { updateStatusBar } from './statusBar';
import { ChronicleTreeItem } from './models/chronicle.models';
import { WebViewProvider } from './webview/WebViewProvider';
import { ParserService } from './services/ParserService';
import { IndexingService } from './services/IndexingService';
import { TransferService } from './services/TransferService';
import { McpBridgeService } from './mcp/bridge';
import { LicenseService } from './services/LicenseService';
import { FeedbackService } from './services/FeedbackService';
import { MarginNotesService } from './services/MarginNotesService';
import { resolveSafeSubpath, resolveSafeWorkspacePath } from './utils';

export function activate(context: vscode.ExtensionContext) {
    const licenseService = new LicenseService(context);
    const feedbackService = new FeedbackService(context);
    context.subscriptions.push(
        vscode.commands.registerCommand('chronex.license.manage', () => licenseService.showManageDialog()),
        vscode.commands.registerCommand('chronex.license.checkStatus', () => licenseService.checkLicenseStatusOnline()),
        vscode.commands.registerCommand('chronex.sendFeedback', () => feedbackService.showSendFeedbackDialog()),
        vscode.commands.registerCommand('chronex.verifyStorage', async () => {
            const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (!workspaceRoot) {
                vscode.window.showWarningMessage('Open a workspace folder to verify Chronex storage.');
                return;
            }
            const found = ChronexDiskReader.findChroniclesDir(workspaceRoot);
            if (!found) {
                vscode.window.showInformationMessage('No .chronicles storage found in this workspace.');
                return;
            }
            const report = ChronexDiskReader.verifyStorageOnDisk(found.chroniclesDir);
            if (report.ok) {
                vscode.window.showInformationMessage(
                    `Chronex storage OK: ${report.tracksChecked} tracks, ${report.logFilesChecked} log files, ${report.commitsChecked} commits, ${report.chunkRefsChecked} chunk refs verified.`
                );
            } else {
                const channel = vscode.window.createOutputChannel('Chronex Verify Storage');
                channel.clear();
                channel.appendLine(`Chronex Storage Verification Report (${found.chroniclesDir})`);
                channel.appendLine(`Tracks: ${report.tracksChecked} | Logs: ${report.logFilesChecked} | Commits: ${report.commitsChecked} | Chunks: ${report.chunkRefsChecked}`);
                channel.appendLine(`Issues found: ${report.issues.length}`);
                channel.appendLine('---');
                for (const issue of report.issues) {
                    channel.appendLine(`[${issue.severity.toUpperCase()}] ${issue.file}: ${issue.message}`);
                }
                channel.show(true);
                vscode.window.showWarningMessage(`Chronex storage verification found ${report.issues.length} issue(s). See "Chronex Verify Storage" output.`);
            }
        }),
        vscode.commands.registerCommand('chronex.copyAgentPrompt', () => copyAgentPrompt(context)),
        vscode.commands.registerCommand('chronex.copyMcpConfig', async () => {
            const serverPath = path.join(context.extensionPath, 'out', 'mcp', 'server.js');
            const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '${workspaceFolder}';
            const configSnippet = {
                mcpServers: {
                    chronex: {
                        command: "node",
                        args: [serverPath, "--workspace", workspaceRoot]
                    }
                }
            };
            const jsonStr = JSON.stringify(configSnippet, null, 2);
            await vscode.env.clipboard.writeText(jsonStr);
            vscode.window.showInformationMessage(vscode.l10n.t('Chronex MCP Server config copied to clipboard! Ready to paste into Claude Code, Antigravity, or Cursor settings.'));
        }),
        vscode.commands.registerCommand('chronex.openWalkthrough', async () => {
            const extId = context.extension?.id || 'fishan.chronex';
            try {
                await vscode.commands.executeCommand('workbench.action.openWalkthrough', { category: `${extId}#chronex.welcome` }, false);
            } catch {
                await vscode.commands.executeCommand('workbench.action.openWalkthrough', `${extId}#chronex.welcome`, false);
            }
        })
    );
    // console.log('[Chronicle Explorer] Activating extension...');
    if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
        initializeExtension(context);
    } else {
        const disposable = vscode.workspace.onDidChangeWorkspaceFolders(e => {
            if (e.added.length > 0) {
                initializeExtension(context);
                disposable.dispose();
            }
        });
        context.subscriptions.push(disposable);
    }
}

export function initializeExtension(context: vscode.ExtensionContext) {
    // console.log('[CHRONEX DEBUG] ==> initializeExtension START');
    // console.log('[Chronicle Explorer] Activating extension...');

    try {
        const historyService = new HistoryService();
        const trackService = new TrackService(historyService);
        const parserService = new ParserService(vscode.workspace.workspaceFolders![0].uri.fsPath);
        const indexingService = new IndexingService(historyService, parserService);
        const chronicleService = new ChronicleService(context, historyService, trackService, indexingService, parserService);
        const transferService = new TransferService(trackService, historyService, chronicleService);
        const webViewProvider = new WebViewProvider(context, historyService, trackService);
        const notesEditorViewProvider = new NotesEditorViewProvider(context.extensionUri);
        const notesContentProvider = new NotesContentProvider(() => chronexFileExplorerProvider.getRootPath());
        const notesFileSystemProvider = new NotesFileSystemProvider(
            () => chronexFileExplorerProvider.getRootPath()
        );

        // console.log('[Chronicle Explorer] Services initialized.');

        historyService.setDependencies(chronicleService, trackService, indexingService, parserService);
        trackService.setDependencies(chronicleService);
        notesFileSystemProvider.setNotesEditorProvider(notesEditorViewProvider);

        const workshopProvider = new WorkshopProvider();
        workshopProvider.setTrackService(trackService);
        const openEditorsProvider = new OpenEditorsProvider();
        const chroniclesProvider = new ChroniclesProvider(
            chronicleService,
            trackService,
            historyService
        );
        const chronexFileExplorerProvider = new ChronexFileExplorerProvider(chronicleService, trackService, workshopProvider);
        workshopProvider.setChronexExplorerProvider(chronexFileExplorerProvider);
        const readOnlyProvider = new ReadOnlyContentProvider(historyService);

        const workspaceRoot = vscode.workspace.workspaceFolders![0].uri.fsPath;
        const marginNotesService = new MarginNotesService(context, workspaceRoot);
        context.subscriptions.push(marginNotesService, ...marginNotesService.registerCommands());
        const chroniclesDir = chronicleService.chroniclesDir || path.join(workspaceRoot, '.chronicles');
        const mcpBridge = new McpBridgeService(
            workspaceRoot,
            chroniclesDir,
            trackService,
            historyService,
            chronicleService,
            parserService,
            indexingService,
            workshopProvider,
            notesEditorViewProvider,
            marginNotesService
        );
        mcpBridge.start();
        context.subscriptions.push({ dispose: () => mcpBridge.stop() });

        // Prompt once if workspace .vscode/settings.json references an external storagePath not yet trusted
        chronicleService.promptTrustExternalStorageIfNeeded().then(trusted => {
            if (trusted && chronicleService.chroniclesDir) {
                mcpBridge.updateChroniclesDir(chronicleService.chroniclesDir);
                chroniclesProvider.refresh();
                chronexFileExplorerProvider.refresh();
            }
        }).catch(err => {
            console.warn('[Chronex] External storage trust check failed:', err);
        });

        // console.log('[Chronicle Explorer] Providers initialized.');

        const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
        context.subscriptions.push(statusBarItem);
        // console.log('[Chronicle Explorer] Status bar item created.');

        const treeView = vscode.window.createTreeView('chronex', {
            treeDataProvider: chronexFileExplorerProvider,
            dragAndDropController: chronexFileExplorerProvider,
            canSelectMany: true
        });
        // console.log('[Chronicle Explorer] Tree view created.');

        const getRootFileItem = (): FileItem | undefined => {
            const rootPath = chronexFileExplorerProvider.getRootPath();
            if (!rootPath) {
                return undefined;
            }
            try {
                const stats = fs.statSync(rootPath);
                return new FileItem(
                    path.basename(rootPath),
                    ChronexItemType.Folder,
                    vscode.Uri.file(rootPath),
                    rootPath,
                    stats,
                    false
                );
            } catch (e) {
                return undefined;
            }
        };

        treeView.onDidExpandElement(async (e: vscode.TreeViewExpansionEvent<FileItem>) => {
            const element = e.element;
            if (element && element.itemType === ChronexItemType.Folder && !element.isWorkshopItem) {
                const children = await chronexFileExplorerProvider.getChildren(element);
                if (children && children.length > 0) {
                    const urisToUpdate = children.map(child => child.resourceUri);
                    chronexFileExplorerProvider.updateDecorationsForUris(urisToUpdate);
                }
            }
        });

        const initialRefreshListener = treeView.onDidChangeVisibility(e => {
            if (e.visible) {
                chronexFileExplorerProvider.refresh();
                initialRefreshListener.dispose();
            }
        });
        context.subscriptions.push(initialRefreshListener);

        context.subscriptions.push(
            vscode.workspace.onDidRenameFiles(async (e: vscode.FileRenameEvent) => {
                if (chronicleService.isTrackingActive) {
                    for (const file of e.files) {
                        await chronicleService.handleFileRename(file.oldUri, file.newUri);
                    }
                }
            })
        );

        context.subscriptions.push(
            vscode.workspace.onDidDeleteFiles(async (e: vscode.FileDeleteEvent) => {
                if (chronicleService.isTrackingActive) {
                    for (const uri of e.files) {
                        await chronicleService.handleFileDelete(uri);
                    }
                }
            })
        );

        const workshopTreeView = vscode.window.createTreeView('chronex.workshop', {
            treeDataProvider: workshopProvider,
            dragAndDropController: workshopProvider
        });

        let changeListener: vscode.Disposable | undefined;
        let saveListener: vscode.Disposable | undefined;
        let openListener: vscode.Disposable | undefined;

        const disposeListeners = () => {
            changeListener?.dispose();
            saveListener?.dispose();
            openListener?.dispose();
        };

        workshopProvider.setTreeView(workshopTreeView);
        // console.log('[Chronicle Explorer] Workshop tree view created.');

        vscode.window.createTreeView('chronex.openEditors', {
            treeDataProvider: openEditorsProvider
        });
        // console.log('[Chronicle Explorer] Open Editors tree view created.');

        registerDeletedFileCommands(context, trackService, historyService);

        context.subscriptions.push(
            vscode.commands.registerCommand('chronex.purgeHistory', async () => {
                if (!chronicleService.chroniclesDir) {
                    vscode.window.showInformationMessage(vscode.l10n.t('No .chronicles storage found in this workspace.'));
                    return;
                }

                const allFiles = trackService.getAllTrackedFilePathsWithStatus();
                if (allFiles.length === 0) {
                    vscode.window.showInformationMessage(vscode.l10n.t('No recorded files found in Chronex history.'));
                    return;
                }

                const excludedFiles = allFiles.filter(f => chronicleService.isExcluded(f.path));
                const excludedDeleted = excludedFiles.filter(f => f.hasDeleted).length;
                const excludedActive = excludedFiles.filter(f => f.hasPresent).length;

                // Aggregate files by folder (immediate parent + top-level folder)
                const folderStats = new Map<string, { deleted: number; active: number }>();
                const addFolderCount = (dir: string, hasDeleted: boolean, hasPresent: boolean) => {
                    if (!dir || dir === '.') { return; }
                    let rec = folderStats.get(dir);
                    if (!rec) { rec = { deleted: 0, active: 0 }; folderStats.set(dir, rec); }
                    if (hasDeleted) { rec.deleted++; }
                    if (hasPresent) { rec.active++; }
                };
                for (const f of allFiles) {
                    const immediate = path.posix.dirname(f.path);
                    addFolderCount(immediate, f.hasDeleted, f.hasPresent);
                    const slashIdx = f.path.indexOf('/');
                    if (slashIdx > 0) {
                        const top = f.path.slice(0, slashIdx);
                        if (top !== immediate) {
                            addFolderCount(top, f.hasDeleted, f.hasPresent);
                        }
                    }
                }

                interface IPurgePick extends vscode.QuickPickItem {
                    kindType: 'excluded' | 'folder';
                    folder?: string;
                    matchCount: number;
                }

                const picks: IPurgePick[] = [];
                if (excludedFiles.length > 0) {
                    picks.push({
                        label: `$(trash) ${vscode.l10n.t('Purge all files matching chronex.exclude')}`,
                        description: vscode.l10n.t('{0} file(s)', excludedFiles.length),
                        detail: vscode.l10n.t('{0} deleted, {1} active', excludedDeleted, excludedActive),
                        kindType: 'excluded',
                        matchCount: excludedFiles.length
                    });
                }

                const sortedFolders = Array.from(folderStats.entries())
                    .sort((a, b) => (b[1].deleted - a[1].deleted) || ((b[1].deleted + b[1].active) - (a[1].deleted + a[1].active)))
                    .slice(0, 25);

                for (const [folder, st] of sortedFolders) {
                    const total = st.deleted + st.active;
                    picks.push({
                        label: `$(folder) ${vscode.l10n.t('Exclude & purge "{0}"', `${folder}/**`)}`,
                        description: vscode.l10n.t('{0} deleted, {1} active', st.deleted, st.active),
                        detail: vscode.l10n.t('Adds "{0}" to chronex.exclude and removes all recorded history for this folder.', `${folder}/**`),
                        kindType: 'folder',
                        folder,
                        matchCount: total
                    });
                }

                if (picks.length === 0) {
                    vscode.window.showInformationMessage(vscode.l10n.t('No excluded files or subfolders found to purge.'));
                    return;
                }

                const chosen = await vscode.window.showQuickPick(picks, {
                    placeHolder: vscode.l10n.t('Select excluded files or a noisy folder to permanently purge from Chronex history'),
                    matchOnDescription: true,
                    matchOnDetail: true
                });
                if (!chosen) { return; }

                const confirmBtn = vscode.l10n.t('Purge');
                const confirmMsg = chosen.kindType === 'excluded'
                    ? vscode.l10n.t('Permanently remove {0} excluded file(s) from Chronex history? Files on disk will NOT be deleted.', chosen.matchCount)
                    : vscode.l10n.t('Exclude "{0}" and permanently remove {1} file(s) from Chronex history? Files on disk will NOT be deleted.', `${chosen.folder}/**`, chosen.matchCount);

                const confirmed = await vscode.window.showWarningMessage(confirmMsg, { modal: true }, confirmBtn);
                if (confirmed !== confirmBtn) { return; }

                if (chosen.kindType === 'folder' && chosen.folder) {
                    await chronicleService.addExcludePattern(`${chosen.folder}/**`);
                    const targetFolder = chosen.folder;
                    const stats = await chronicleService.purgeHistoryByFilter(p => p === targetFolder || p.startsWith(targetFolder + '/'));
                    vscode.window.showInformationMessage(
                        vscode.l10n.t(
                            'Excluded "{0}" and purged {1} file(s), {2} delta folder(s), and {3} index shard(s) from history.',
                            `${targetFolder}/**`,
                            stats.purgedFiles,
                            stats.removedDeltas,
                            stats.removedShards
                        )
                    );
                } else {
                    const stats = await chronicleService.purgeHistoryByFilter(p => chronicleService.isExcluded(p));
                    vscode.window.showInformationMessage(
                        vscode.l10n.t(
                            'Purged {0} file(s), {1} delta folder(s), and {2} index shard(s) from Chronex history.',
                            stats.purgedFiles,
                            stats.removedDeltas,
                            stats.removedShards
                        )
                    );
                }
            })
        );

        const chronicleTreeView = vscode.window.createTreeView('chronex.chronicle', {
            treeDataProvider: chroniclesProvider
        });
        // console.log('[Chronicle Explorer] Chronicle tree view registered.');

        const nativeChronicleTreeView = vscode.window.createTreeView('chronex.chronicle.native', {
            treeDataProvider: chroniclesProvider
        });
        // console.log('[Chronicle Explorer] Native Chronicle tree view registered.');

        vscode.window.createTreeView('chronex.workshop.native', {
            treeDataProvider: workshopProvider,
            dragAndDropController: workshopProvider
        });
        // console.log('[Chronicle Explorer] Native Workshop tree view registered.');

        chronexFileExplorerProvider.setTreeView(treeView);
        context.subscriptions.push(vscode.window.registerFileDecorationProvider(chronexFileExplorerProvider));
        // console.log('[Chronicle Explorer] UI registered.');

        context.subscriptions.push(vscode.window.registerFileDecorationProvider(chroniclesProvider));
        // console.log('[Chronicle Explorer] Chronicle UI registered.');

        context.subscriptions.push(vscode.window.registerFileDecorationProvider(workshopProvider));
        // console.log('[Chronicle Explorer] Workshop UI registered.');

        context.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                chronicleService.handleEditorFocus(editor);
            })
        );

        const wrapSelection = (char: string) => {
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document.uri.fsPath.includes(path.join('.chronicles'))) {
                editor.edit(editBuilder => {
                    editor.selections.forEach(selection => {
                        const text = editor.document.getText(selection);
                        editBuilder.replace(selection, char + text + char);
                    });
                });
            }
        };

        const checkedTodoDecoration = vscode.window.createTextEditorDecorationType({
            light: { color: '#098416' },
            dark: { color: '#3fb950' }
        });

        const uncheckedTodoDecoration = vscode.window.createTextEditorDecorationType({
            light: { color: '#B51600' },
            dark: { color: '#FF7B72' }
        });

        const tagDecoration = vscode.window.createTextEditorDecorationType({
            light: { color: '#005cc5', fontWeight: 'bold' },
            dark: { color: '#79c0ff', fontWeight: 'bold' }
        });

        const boldDecoration = vscode.window.createTextEditorDecorationType({
            fontWeight: 'bold'
        });

        const italicDecoration = vscode.window.createTextEditorDecorationType({
            fontStyle: 'italic'
        });

        const inlineCodeDecoration = vscode.window.createTextEditorDecorationType({
            light: { color: '#005cc5' },
            dark: { color: '#79c0ff' }
        });

        const updateDecorations = (editor: vscode.TextEditor | undefined) => {
            if (!editor || !editor.document.uri.fsPath.includes(path.join('.chronicles'))) {
                return;
            }

            const text = editor.document.getText();
            const checkedItems: vscode.DecorationOptions[] = [];
            const uncheckedItems: vscode.DecorationOptions[] = [];
            const tags: vscode.DecorationOptions[] = [];
            const boldItems: vscode.DecorationOptions[] = [];
            const italicItems: vscode.DecorationOptions[] = [];
            const inlineCodeItems: vscode.DecorationOptions[] = [];

            const checkedRegex = /-\s*\[x\]/g;
            const uncheckedRegex = /-\s*\[\s\]/g;
            const tagRegex = /#[\w-]+/g;
            const boldRegex = /\*\*(.*?)\*\*/g;
            const italicRegex = /(?<!\*)\*(?!\*)(.*?)(?<!\*)\*(?!\*)/g;
            const inlineCodeRegex = /`([^`]+?)`/g;


            let match;

            while (match = checkedRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                checkedItems.push({ range: new vscode.Range(startPos, endPos) });
            }

            while (match = uncheckedRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                uncheckedItems.push({ range: new vscode.Range(startPos, endPos) });
            }

            while (match = tagRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                tags.push({ range: new vscode.Range(startPos, endPos) });
            }

            while (match = boldRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                boldItems.push({ range: new vscode.Range(startPos, endPos) });
            }

            while (match = italicRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                italicItems.push({ range: new vscode.Range(startPos, endPos) });
            }
            while (match = inlineCodeRegex.exec(text)) {
                const startPos = editor.document.positionAt(match.index);
                const endPos = editor.document.positionAt(match.index + match[0].length);
                inlineCodeItems.push({ range: new vscode.Range(startPos, endPos) });
            }

            editor.setDecorations(checkedTodoDecoration, checkedItems);
            editor.setDecorations(uncheckedTodoDecoration, uncheckedItems);
            editor.setDecorations(tagDecoration, tags);
            editor.setDecorations(boldDecoration, boldItems);
            editor.setDecorations(italicDecoration, italicItems);
            editor.setDecorations(inlineCodeDecoration, inlineCodeItems);
        };

        const revealActiveTrack = () => {
            const activeId = trackService.getActiveTrackId();
            const rootTrack = trackService.getRootTrack();

            if (activeId && rootTrack) {
                const activeTrack = trackService.findTrackById(rootTrack, activeId);
                if (activeTrack) {
                    let type: any = 'track-inactive';
                    if (activeTrack.id === rootTrack.id) { type = 'track-main'; }
                    else { type = 'track-active'; }

                    const trackUri = vscode.Uri.from({ scheme: 'chronex-chronicle', authority: activeTrack.id, path: `/${activeTrack.name}` });

                    const itemToReveal = new ChronicleTreeItem(
                        activeTrack.name,
                        vscode.TreeItemCollapsibleState.Collapsed,
                        type,
                        activeTrack.id,
                        undefined,
                        trackUri
                    );

                    setTimeout(() => {
                        if (chronicleTreeView.visible) {
                            try {
                                chronicleTreeView.reveal(itemToReveal, { select: false, focus: false, expand: true });
                            } catch (e) { /* ignore */ }
                        }
                        if (nativeChronicleTreeView.visible) {
                            try {
                                nativeChronicleTreeView.reveal(itemToReveal, { select: false, focus: false, expand: true });
                            } catch (e) { /* ignore */ }
                        }
                    }, 500);
                }
            }
        };

        vscode.window.onDidChangeActiveTextEditor(async editor => {
            if (editor) {
                setTimeout(() => {
                    chronicleService.checkForExternalChanges(editor.document);
                }, 500);
            }
        }),

            vscode.window.onDidChangeActiveTextEditor(editor => {
                updateDecorations(editor);
            }, null, context.subscriptions);

        vscode.workspace.onDidChangeTextDocument(event => {
            if (vscode.window.activeTextEditor && event.document === vscode.window.activeTextEditor.document) {
                updateDecorations(vscode.window.activeTextEditor);
            }
        }, null, context.subscriptions);

        updateDecorations(vscode.window.activeTextEditor);

        context.subscriptions.push(
            vscode.workspace.registerTextDocumentContentProvider('chronex', readOnlyProvider)
        );

        context.subscriptions.push(
            vscode.workspace.registerTextDocumentContentProvider('chronex-note-readonly', notesContentProvider)
        );

        context.subscriptions.push(
            vscode.workspace.registerFileSystemProvider('chronex-note', notesFileSystemProvider, { isCaseSensitive: true, isReadonly: false })
        );

        context.subscriptions.push(
            vscode.window.registerWebviewViewProvider(NotesEditorViewProvider.viewType, notesEditorViewProvider)
        );

        context.subscriptions.push(
            vscode.window.registerWebviewViewProvider('chronex.notesEditor.native', notesEditorViewProvider)
        );

        context.subscriptions.push(
            vscode.window.onDidChangeWindowState(windowState => {
                if (windowState.focused) {
                    // // console.log('[Chronex Extension] Window regained focus, checking active editor.');
                    chronicleService.handleEditorFocus(vscode.window.activeTextEditor);
                }
            })
        );

        context.subscriptions.push(
            new vscode.Disposable(() => {
                notesEditorViewProvider.dispose();
            })
        );


        context.subscriptions.push(vscode.commands.registerCommand('chronex.openSettings', async () => {
            const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
            const config = vscode.workspace.getConfiguration('chronex');
            const currentDebounce = config.get('commitDebounceTime');
            const currentEpisode = config.get('episodeEndDelay');
            const currentStorage = config.get('storagePath') || (isRu ? 'По умолчанию (корень проекта)' : 'Default (Project Folder)');
            const showWorkshop = config.get('showWorkshopInNativeExplorer') ? (isRu ? 'Виден' : 'Visible') : (isRu ? 'Скрыт' : 'Hidden');
            const showChronicle = config.get('showChronicleInNativeExplorer') ? (isRu ? 'Виден' : 'Visible') : (isRu ? 'Скрыт' : 'Hidden');

            type SettingsItem = vscode.QuickPickItem & { actionId?: string };
            const items: SettingsItem[] = [
                { label: isRu ? '--- Параметры отслеживания ---' : '--- Tracking Parameters ---', kind: vscode.QuickPickItemKind.Separator },
                {
                    actionId: 'debounce',
                    label: isRu ? '$(watch) Задержка коммита (Commit Debounce)' : '$(watch) Commit Debounce Time',
                    description: `${currentDebounce}ms`,
                    detail: isRu ? 'Задержка после сохранения файла перед записью версии в историю.' : 'Delay after typing before a history version is saved.',
                    alwaysShow: true
                },
                {
                    actionId: 'episode',
                    label: isRu ? '$(history) Задержка завершения эпизода' : '$(history) Episode Delay',
                    description: `${currentEpisode}ms`,
                    detail: isRu ? 'Время неактивности для группировки коммитов в новый эпизод.' : 'Time of inactivity to group commits into a new episode.',
                    alwaysShow: true
                },
                {
                    actionId: 'exclude',
                    label: isRu ? '$(exclude) Шаблоны исключений' : '$(exclude) Exclude Patterns',
                    description: isRu ? 'Настроить игнорируемые файлы и папки' : 'Configure ignored files/folders',
                    detail: isRu ? 'Glob-шаблоны (например, **/node_modules/**)' : 'Glob patterns (e.g. **/node_modules/**)',
                    alwaysShow: true
                },
                {
                    actionId: 'storage',
                    label: isRu ? '$(database) Папка хранения истории' : '$(database) Storage Location',
                    description: String(currentStorage),
                    detail: isRu ? 'Где хранятся данные истории. Нажмите для проверки или переноса.' : 'Where history data is stored. Click to verify or move.',
                    alwaysShow: true
                },

                { label: isRu ? '--- Интеграция со стандартным проводником ---' : '--- Native Explorer Integration ---', kind: vscode.QuickPickItemKind.Separator },
                {
                    actionId: 'workshopView',
                    label: isRu ? '$(tools) Панель Мастерской (Workshop)' : '$(tools) Workshop View',
                    description: showWorkshop,
                    detail: isRu ? 'Показать/скрыть Мастерскую в стандартном проводнике VS Code' : 'Toggle Workshop visibility in VS Code Explorer',
                    alwaysShow: true
                },
                {
                    actionId: 'chronicleView',
                    label: isRu ? '$(history) Панель Хроники (Chronicle)' : '$(history) Chronicle View',
                    description: showChronicle,
                    detail: isRu ? 'Показать/скрыть Хронику в стандартном проводнике VS Code' : 'Toggle Chronicle visibility in VS Code Explorer',
                    alwaysShow: true
                },

                { label: isRu ? '--- Опасная зона ---' : '--- Danger Zone ---', kind: vscode.QuickPickItemKind.Separator },
                {
                    actionId: 'reset',
                    label: isRu ? '$(trash) Сбросить Хронику' : '$(trash) Reset Chronicle',
                    description: isRu ? 'Сбросить настройки и/или удалить историю' : 'Reset settings and/or delete history',
                    detail: isRu ? 'Полный сброс состояния Хроники для этой рабочей области.' : 'Completely reset Chronicle state for this workspace.',
                    alwaysShow: true
                },

                { label: isRu ? '--- Система ---' : '--- System ---', kind: vscode.QuickPickItemKind.Separator },
                {
                    actionId: 'allSettings',
                    label: isRu ? '$(settings-gear) Открыть все настройки' : '$(settings-gear) Open All Settings',
                    description: isRu ? 'Открыть интерфейс настроек VS Code' : 'Open VS Code Settings UI',
                    alwaysShow: true
                }
            ];

            const choice = await vscode.window.showQuickPick(items, {
                placeHolder: isRu ? 'Настройки Chronex' : 'Chronicle Explorer Settings'
            });

            if (!choice || !choice.actionId) { return; }

            if (choice.actionId === 'debounce') {
                const val = await vscode.window.showInputBox({
                    value: String(currentDebounce),
                    prompt: isRu ? 'Введите задержку коммита в миллисекундах (например, 5000)' : 'Enter debounce time in milliseconds (e.g., 5000)'
                });
                if (val) { config.update('commitDebounceTime', parseInt(val), vscode.ConfigurationTarget.Global); }
            }
            else if (choice.actionId === 'episode') {
                const val = await vscode.window.showInputBox({
                    value: String(currentEpisode),
                    prompt: isRu ? 'Введите задержку эпизода в миллисекундах (например, 300000 для 5 мин)' : 'Enter episode delay in milliseconds (e.g., 300000 for 5 min)'
                });
                if (val) { config.update('episodeEndDelay', parseInt(val), vscode.ConfigurationTarget.Global); }
            }
            else if (choice.actionId === 'exclude') {
                const currentExcludes = config.get<string[]>('exclude', []);
                const val = await vscode.window.showInputBox({
                    value: currentExcludes.join(', '),
                    prompt: isRu ? 'Шаблоны через запятую (например: **/dist/**, **/*.log)' : 'Comma-separated patterns (e.g. **/dist/**, **/*.log)'
                });
                if (val !== undefined) {
                    const arr = val.split(',').map(s => s.trim()).filter(Boolean);
                    config.update('exclude', arr, vscode.ConfigurationTarget.Workspace);
                }
            }
            else if (choice.actionId === 'storage') {
                const changeBtn = isRu ? 'Изменить расположение' : 'Change Location';
                const cancelBtn = isRu ? 'Отмена' : 'Cancel';
                const warningMessage = isRu
                    ? 'Изменение папки хранения переключит контекст истории. Существующая история останется в старой папке, но не будет видна в новом месте.\n\nРекомендация: экспортируйте важные треки перед сменой расположения.'
                    : 'Changing the storage location will switch the history context. Your existing history will remain in the old folder but will not be visible in the new location.\n\nRecommendation: Export important tracks before changing location if you need to migrate them.';

                const action = await vscode.window.showWarningMessage(
                    warningMessage,
                    { modal: true },
                    changeBtn,
                    cancelBtn
                );

                if (action !== changeBtn) {
                    return;
                }

                if (chronicleService.isTrackingActive) {
                    await vscode.commands.executeCommand('chronex.chronicle.stopTracking');
                }

                const success = await chronicleService.runStorageSetupWizard();

                if (success) {
                    const yesBtn = isRu ? 'Да' : 'Yes';
                    const noBtn = isRu ? 'Нет' : 'No';
                    const startNow = await vscode.window.showInformationMessage(
                        isRu ? 'Расположение хранилища обновлено. Запустить отслеживание в новом месте?' : 'Storage location updated. Start tracking in the new location?',
                        yesBtn, noBtn
                    );

                    if (startNow === yesBtn) {
                        await vscode.commands.executeCommand('chronex.chronicle.startTracking');
                    } else {
                        chroniclesProvider.refresh();
                    }
                }
            }
            else if (choice.actionId === 'workshopView') {
                const current = config.get('showWorkshopInNativeExplorer');
                config.update('showWorkshopInNativeExplorer', !current, vscode.ConfigurationTarget.Global);
            }
            else if (choice.actionId === 'chronicleView') {
                const current = config.get('showChronicleInNativeExplorer');
                config.update('showChronicleInNativeExplorer', !current, vscode.ConfigurationTarget.Global);
            }
            else if (choice.actionId === 'reset') {
                const resetOnlyBtn = isRu ? 'Только сбросить настройки' : 'Reset Settings Only';
                const resetDeleteBtn = isRu ? 'Сбросить и удалить данные' : 'Reset & Delete Data';
                const action = await vscode.window.showWarningMessage(
                    isRu
                        ? 'Это остановит отслеживание и сбросит конфигурацию Хроники. Вы также хотите УДАЛИТЬ файлы истории с диска?'
                        : 'This will stop tracking and reset Chronicle configuration. Do you also want to DELETE the history files from the disk?',
                    { modal: true },
                    resetOnlyBtn,
                    resetDeleteBtn
                );

                if (!action) { return; }

                if (chronicleService.isTrackingActive) {
                    await vscode.commands.executeCommand('chronex.chronicle.stopTracking');
                }

                if (action === resetDeleteBtn) {
                    const workspaceRootFs = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                    let targetPath = config.get<string>('storagePath');
                    if (!targetPath && workspaceRootFs) {
                        targetPath = path.join(workspaceRootFs, '.chronicles');
                    }

                    if (targetPath && fs.existsSync(targetPath)) {
                        const resolvedTarget = path.resolve(targetPath);
                        const fsRoot = path.parse(resolvedTarget).root;
                        const homeDir = path.resolve(os.homedir());
                        const resolvedWorkspace = workspaceRootFs ? path.resolve(workspaceRootFs) : null;
                        const hasChronexMarker = fs.existsSync(path.join(resolvedTarget, '.chronexed'));
                        const isDangerousPath =
                            resolvedTarget === fsRoot ||
                            resolvedTarget === homeDir ||
                            (resolvedWorkspace !== null && resolvedTarget === resolvedWorkspace) ||
                            !hasChronexMarker;

                        if (isDangerousPath) {
                            vscode.window.showErrorMessage(
                                isRu
                                    ? `Отказ в удалении небезопасной папки (нет .chronexed или системный/корневой путь): ${resolvedTarget}`
                                    : `Refused to delete unsafe storage path (missing .chronexed marker or root/workspace directory): ${resolvedTarget}`
                            );
                        } else {
                            const confirmDeleteBtn = isRu ? 'Да, удалить эту папку' : 'Yes, Delete This Folder';
                            const confirmPath = await vscode.window.showWarningMessage(
                                isRu
                                    ? `Подтвердите безвозвратное удаление папки истории Chronex:\n${resolvedTarget}`
                                    : `Confirm permanent deletion of Chronex history folder:\n${resolvedTarget}`,
                                { modal: true },
                                confirmDeleteBtn
                            );
                            if (confirmPath === confirmDeleteBtn) {
                                try {
                                    fs.rmSync(resolvedTarget, { recursive: true, force: true });
                                    vscode.window.showInformationMessage(isRu ? `Данные истории удалены: ${resolvedTarget}` : `Deleted history data at: ${resolvedTarget}`);
                                } catch (e) {
                                    vscode.window.showErrorMessage(isRu ? `Не удалось удалить данные: ${e}` : `Failed to delete data: ${e}`);
                                }
                            }
                        }
                    } else {
                        vscode.window.showInformationMessage(isRu ? 'Папка истории для удаления не найдена.' : 'No history folder found to delete.');
                    }
                }

                await config.update('storagePath', undefined, vscode.ConfigurationTarget.Global);
                await config.update('storagePath', undefined, vscode.ConfigurationTarget.Workspace);

                trackService.resetState();
                chroniclesProvider.refresh();

                const reloadBtn = isRu ? 'Перезагрузить окно' : 'Reload Window';
                const laterBtn = isRu ? 'Позже' : 'Later';
                const reload = await vscode.window.showInformationMessage(
                    isRu ? 'Хроника сброшена. Перезагрузить окно для применения изменений?' : 'Chronicle has been reset. Reload window to apply changes cleanly?',
                    reloadBtn, laterBtn
                );
                if (reload === reloadBtn) {
                    vscode.commands.executeCommand('workbench.action.reloadWindow');
                }
            }
            else if (choice.actionId === 'allSettings') {
                vscode.commands.executeCommand('workbench.action.openSettings', '@ext:fishan.chronex');
            }
        }));

        context.subscriptions.push(
            vscode.commands.registerCommand('chronex.refreshWorkshop', () => workshopProvider.refresh()),
            vscode.commands.registerCommand('chronex.refresh', () => chronexFileExplorerProvider.refresh()),

            vscode.commands.registerCommand('chronex.copy', (item, items) => {
                const selectedItems = items || [item];
                if (selectedItems.length > 0) {
                    chronexFileExplorerProvider.copy(selectedItems);
                }
            }),
            vscode.commands.registerCommand('chronex.cut', (item, items) => {
                const selectedItems = items || [item];
                if (selectedItems.length > 0) {
                    chronexFileExplorerProvider.cut(selectedItems);
                }
            }),
            vscode.commands.registerCommand('chronex.paste', (targetItem) => {
                let effectiveTarget = targetItem;
                if (!effectiveTarget && treeView.selection.length > 0) {
                    effectiveTarget = treeView.selection[0];
                }
                if (!effectiveTarget) {
                    effectiveTarget = getRootFileItem();
                }
                chronexFileExplorerProvider.paste(effectiveTarget);
            }),

            vscode.commands.registerCommand('chronex.findInExplorer', () => {
                chronexFileExplorerProvider.findInExplorer();
            }),
            vscode.commands.registerCommand('chronex.workshop.findInWorkshop', () => workshopProvider.findInWorkshop()),
            vscode.commands.registerCommand('chronex.chronicle.findInChronicle', () => chroniclesProvider.findInChronicle()),
            vscode.commands.registerCommand('chronex.collectLinks', (item: FileItem) => {
                chronexFileExplorerProvider.collectLinks(item);
            }),
            vscode.commands.registerCommand('chronex.removeLinks', (item: FileItem) => {
                chronexFileExplorerProvider.removeLinks(item);
            }),
            vscode.commands.registerCommand('chronex.resolveAndOpenFile',
                (originalFilePath: string, unresolvedLink: string) => {
                    chronexFileExplorerProvider.resolveAndOpenFile(originalFilePath, unresolvedLink);
                }),
            vscode.commands.registerCommand('chronex.changeRootFolder', () => {
                chronexFileExplorerProvider.changeRootFolder();
            }),
            vscode.commands.registerCommand('chronex.openWith', (item: FileItem) => vscode.commands.executeCommand('explorer.openWith', item.resourceUri)),
            vscode.commands.registerCommand('chronex.openToSide', (item: FileItem) => chronexFileExplorerProvider.openToSide(item)),
            vscode.commands.registerCommand('chronex.openInTerminal', (item: FileItem) => {
                const target = item || getRootFileItem();
                if (target?.resourceUri) {
                    vscode.commands.executeCommand('openInIntegratedTerminal', target.resourceUri);
                }
            }),
            vscode.commands.registerCommand('chronex.showRootActions', async () => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                type CustomQuickPickItem = vscode.QuickPickItem & { id?: string };
                const items: (CustomQuickPickItem | { kind: vscode.QuickPickItemKind.Separator })[] = [
                    { id: 'newFile', label: isRu ? '$(new-file) Создать файл' : '$(new-file) New File' },
                    { id: 'newFolder', label: isRu ? '$(new-folder) Создать папку' : '$(new-folder) New Folder' },
                ];

                const clipboardContent = await vscode.env.clipboard.readText();
                if (clipboardContent) {
                    items.push({ id: 'paste', label: isRu ? '$(clippy) Вставить' : '$(clippy) Paste' });
                }

                items.push(
                    { kind: vscode.QuickPickItemKind.Separator, label: isRu ? 'Действия' : 'Actions' },
                    {
                        id: 'toggleFolderSort',
                        label: isRu ? 'Переключить сортировку папок' : 'Toggle Folder Sort',
                        iconPath: vscode.Uri.file(path.join(context.extensionUri.fsPath, 'media', 'sort.svg')),
                    },
                    { id: 'toggleFileSort', label: isRu ? '$(list-ordered) Переключить сортировку файлов' : '$(list-ordered) Toggle File Sort' },
                    { id: 'setColor', label: isRu ? '$(symbol-color) Выбрать цвет' : '$(symbol-color) Set Color' }
                );

                const selected = await vscode.window.showQuickPick(items as vscode.QuickPickItem[], {
                    placeHolder: isRu ? 'Выберите действие для корневой папки' : 'Select an action for the root folder',
                });

                if (selected && 'id' in selected && selected.id) {
                    vscode.commands.executeCommand(`chronex.${selected.id}`);
                }
            }),

            vscode.commands.registerCommand('chronex.workshop.openToSide', (item: FileItem) => {
                const itemId = item?.id;
                if (!itemId) {
                    vscode.window.showErrorMessage('Cannot open to side: item ID is missing.');
                    return;
                }

                const linkData = workshopProvider.findLinkById(itemId);
                if (linkData) {
                    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                    const safeLink = wsRoot ? resolveSafeWorkspacePath(wsRoot, linkData.path) : null;
                    if (!safeLink) {
                        vscode.window.showErrorMessage(`Refused to open file outside workspace root: "${linkData.path}".`);
                        return;
                    }
                    const realUri = vscode.Uri.file(safeLink.absPath);
                    vscode.commands.executeCommand('vscode.open', realUri, { viewColumn: vscode.ViewColumn.Beside });
                } else {
                    vscode.window.showErrorMessage(`Cannot open to side: item with ID ${itemId} not found.`);
                }
            }),
            vscode.commands.registerCommand('chronex.workshop.openWith', (item: FileItem) => {
                const itemId = item?.id;
                if (!itemId) {
                    vscode.window.showErrorMessage('Cannot open with: item ID is missing.');
                    return;
                }

                const linkData = workshopProvider.findLinkById(itemId);
                if (linkData) {
                    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                    const safeLink = wsRoot ? resolveSafeWorkspacePath(wsRoot, linkData.path) : null;
                    if (!safeLink) {
                        vscode.window.showErrorMessage(`Refused to open file outside workspace root: "${linkData.path}".`);
                        return;
                    }
                    const realUri = vscode.Uri.file(safeLink.absPath);
                    vscode.commands.executeCommand('explorer.openWith', realUri);
                } else {
                    vscode.window.showErrorMessage(`Cannot open with: item with ID ${itemId} not found.`);
                }
            }),
            vscode.commands.registerCommand('chronex.native.addToWorkshop', async (uri: vscode.Uri, selectedUris?: vscode.Uri[]) => {
                // // console.log('[Chronex Command] "chronex.native.addToWorkshop" triggered.');
                const uris = selectedUris || (uri ? [uri] : []);
                if (uris.length === 0) {
                    // // console.log('[Chronex Command] No URIs provided. Aborting.');
                    return;
                }
                // // console.log(`[Chronex Command] Initial URIs selected: ${uris.map(u => u.fsPath).join(', ')}`);

                const allUrisToProcess: vscode.Uri[] = [];

                for (const itemUri of uris) {
                    allUrisToProcess.push(itemUri);

                    try {
                        const stats = await vscode.workspace.fs.stat(itemUri);
                        if (stats.type === vscode.FileType.Directory) {
                            // // console.log(`[Chronex Command] '${itemUri.fsPath}' is a directory. Reading its contents...`);
                            const entries = await vscode.workspace.fs.readDirectory(itemUri);
                            for (const [name, type] of entries) {
                                const childUri = vscode.Uri.joinPath(itemUri, name);
                                // // console.log(`[Chronex Command] Adding child URI: ${childUri.fsPath}`);
                                allUrisToProcess.push(childUri);
                            }
                        }
                    } catch (e) {
                        console.error(`[Chronex Command] Failed to process URI ${itemUri.fsPath}`, e);
                    }
                }

                const uniqueUris = Array.from(new Set(allUrisToProcess.map(u => u.toString()))).map(s => vscode.Uri.parse(s));
                // // console.log(`[Chronex Command] Total unique URIs to process: ${uniqueUris.length}. Calling provider...`);

                if (uniqueUris.length > 0) {
                    await workshopProvider.addUrisToWorkshop(uniqueUris);
                }
                // // console.log('[Chronex Command] "chronex.native.addToWorkshop" finished.');
            }),

            vscode.commands.registerCommand('chronex.addToWorkshop', (item, items) => workshopProvider.addToWorkshop(items || [item])),
            vscode.commands.registerCommand('chronex.newWorkbench', (item) => workshopProvider.createWorkbench(item)),
            vscode.commands.registerCommand('chronex.removeFromWorkshop', (item) => workshopProvider.removeFromWorkshop(item)),
            vscode.commands.registerCommand('chronex.renameWorkbench', (item) => workshopProvider.renameWorkbench(item)),

            vscode.commands.registerCommand('chronex.cutWorkbench', (item) => workshopProvider.cutWorkbench(item)),
            vscode.commands.registerCommand('chronex.copyWorkbench', (item) => workshopProvider.copyWorkbench(item)),
            vscode.commands.registerCommand('chronex.pasteWorkbench', (item) => workshopProvider.pasteWorkbench(item)),

            vscode.commands.registerCommand('chronex.cutWorkshopItem', (item) => workshopProvider.cutWorkshopItem(item)),
            vscode.commands.registerCommand('chronex.copyWorkshopItem', (item) => workshopProvider.copyWorkshopItem(item)),
            vscode.commands.registerCommand('chronex.pasteWorkshopItem', (item) => workshopProvider.pasteWorkshopItem(item)),

            vscode.commands.registerCommand('chronex.deleteWorkbench', (item) => workshopProvider.deleteWorkbench(item)),
            vscode.commands.registerCommand('chronex.workshop.clearWorkbenchFiles', (item) => workshopProvider.clearWorkbenchFiles(item)),


            vscode.commands.registerCommand('chronex.toggleFolderSort', (item) => chronexFileExplorerProvider.toggleFolderSort(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.toggleFileSort', (item) => chronexFileExplorerProvider.toggleFileSort(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.newFile', (item) => chronexFileExplorerProvider.newFile(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.newFolder', (item) => chronexFileExplorerProvider.newFolder(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.revealInOS', (item) => chronexFileExplorerProvider.revealInOS(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.workshop.revealInCExplorer', (item: FileItem) => {
                const itemId = item?.id;
                if (!itemId) { return; }

                const linkData = workshopProvider.findLinkById(itemId);
                if (linkData) {
                    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                    const safeLink = wsRoot ? resolveSafeWorkspacePath(wsRoot, linkData.path) : null;
                    if (!safeLink) {
                        vscode.window.showErrorMessage(`Refused to reveal file outside workspace root: "${linkData.path}".`);
                        return;
                    }
                    const realAbsolutePath = safeLink.absPath;
                    const realUri = vscode.Uri.file(realAbsolutePath);

                    try {
                        const stats = fs.statSync(realAbsolutePath);
                        const itemType = stats.isDirectory() ? ChronexItemType.Folder : ChronexItemType.File;

                        const explorerEquivalentItem = new FileItem(
                            path.basename(realAbsolutePath),
                            itemType,
                            realUri,
                            realUri.fsPath
                        );
                        chronexFileExplorerProvider.revealInCExplorer(explorerEquivalentItem);

                    } catch (error) {
                        vscode.window.showErrorMessage(`Cannot reveal item: File not found at ${realAbsolutePath}`);
                    }
                }
            }),
            vscode.commands.registerCommand('chronex.rename', (item) => chronexFileExplorerProvider.rename(item)),
            vscode.commands.registerCommand('chronex.copyPath', (item) => chronexFileExplorerProvider.copyPath(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.copyRelativePath', (item) => chronexFileExplorerProvider.copyRelativePath(item || getRootFileItem())),
            vscode.commands.registerCommand('chronex.delete', (item: FileItem, selectedItems?: FileItem[]) => {
                const itemsToDelete = selectedItems && selectedItems.length > 0 ? selectedItems : [item];
                chronexFileExplorerProvider.delete(itemsToDelete);
            }),
            vscode.commands.registerCommand('chronex.clearClipboard', () => chronexFileExplorerProvider.clearClipboard()),
            vscode.commands.registerCommand('chronex.openEditors.closeEditor', (item: OpenEditorItem) => {
                if (item && item.tab) {
                    vscode.window.tabGroups.close(item.tab);
                }
            }),


            vscode.commands.registerCommand('chronex.chronicle.startTracking', async () => {
                try {
                    await chronicleService.startTracking(true);

                    if (chronicleService.isTrackingActive) {
                        openListener = vscode.workspace.onDidOpenTextDocument(document => {
                            chronicleService.handleDidOpenTextDocument(document);
                        });
                        changeListener = vscode.workspace.onDidChangeTextDocument(event => {
                            chronicleService.handleChangeTextDocument(event);
                        });
                        saveListener = vscode.workspace.onWillSaveTextDocument(event => {
                            chronicleService.handleWillSaveTextDocument(event);
                        });
                        context.subscriptions.push(openListener, changeListener, saveListener);
                        if (vscode.window.activeTextEditor) {
                            chronicleService.handleDidOpenTextDocument(vscode.window.activeTextEditor.document);
                        }

                        trackService.loadIndex();
                        chroniclesProvider.refresh();
                        chroniclesProvider.updateTrackingStatus(true);
                        updateStatusBar(trackService, statusBarItem);
                    }
                } catch (error: any) {
                    console.error("Error executing 'chronex.chronicle.startTracking':", error);
                    vscode.window.showErrorMessage(`Failed to start tracking: ${error.message}`);
                }
            }),

            vscode.commands.registerCommand('chronex.chronicle.stopTracking', async () => {
                disposeListeners();
                await chronicleService.stopTracking();
                chroniclesProvider.updateTrackingStatus(false);
            }),

            vscode.commands.registerCommand('chronex.aiMode.enable', async () => {
                if (!chronicleService.isTrackingActive) {
                    vscode.window.showWarningMessage(vscode.l10n.t('Start Chronicle tracking first, then turn on AI mode.'));
                    return;
                }
                await vscode.workspace.getConfiguration('chronex').update('aiMode.enabled', true, vscode.ConfigurationTarget.Workspace);
                chronicleService.syncAiModeWithConfig();
                vscode.window.showInformationMessage(vscode.l10n.t('AI mode is on: changes made to files on disk are committed automatically, without dialogs.'));
            }),

            vscode.commands.registerCommand('chronex.aiMode.disable', async () => {
                await vscode.workspace.getConfiguration('chronex').update('aiMode.enabled', false, vscode.ConfigurationTarget.Workspace);
                chronicleService.syncAiModeWithConfig();
                vscode.window.showInformationMessage(vscode.l10n.t('AI mode is off.'));
            }),

            vscode.commands.registerCommand('chronex.rebuildIndex', async () => {
                const answer = await vscode.window.showWarningMessage(
                    "Are you sure you want to completely rebuild the search index? This may take some time.",
                    "Yes", "Cancel"
                );
                if (answer === "Yes") {
                    await indexingService.buildFullIndex();
                }
            }),

            vscode.commands.registerCommand('chronex.showHistory', async (item: FileItem | ChronicleTreeItem) => {
                let resourceUri: vscode.Uri | undefined;
                let fileLabel: string;

                if (item && item.resourceUri) {
                    resourceUri = item.resourceUri;
                    fileLabel = item.label as string;
                } else {
                    const activeEditor = vscode.window.activeTextEditor;
                    if (activeEditor) {
                        resourceUri = activeEditor.document.uri;
                        fileLabel = path.basename(resourceUri.fsPath);
                    } else {
                        vscode.window.showErrorMessage("Select a file in the explorer or open a file to view its history.");
                        return;
                    }
                }
                if (!resourceUri) {
                    return;
                }
                const activeTrackId = trackService.getActiveTrackId();
                if (!activeTrackId) {
                    vscode.window.showErrorMessage("No active track. Switch to a track to see file history.");
                    return;
                }
                const relativePath = path.relative(vscode.workspace.workspaceFolders![0].uri.fsPath, resourceUri.fsPath);
                const history = await historyService.getFileHistory(activeTrackId, relativePath);
                if (history.length === 0) {
                    vscode.window.showInformationMessage(`No Chronicle history found for this file in the current track.`);
                    return;
                }
                const quickPickItems = history.reverse().map(version => ({
                    label: `📅 ${new Date(version.timestamp).toLocaleString()}`,
                    description: `Commit: ${version.commitId.substring(0, 13)}`,
                    detail: version.content === null ? "File was deleted in this version" : undefined,
                    version: version
                }));
                const selected = await vscode.window.showQuickPick(quickPickItems, {
                    placeHolder: `Select a version of '${fileLabel}' to compare`,
                    title: "File History"
                });
                if (!selected) { return; }
                try {
                    const diffTmpDir = path.join(os.tmpdir(), 'chronex-diff');
                    fs.mkdirSync(diffTmpDir, { recursive: true });
                    const parsedLabel = path.parse(fileLabel);
                    const safeBase = parsedLabel.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'file';
                    const safeCommitId = String(selected.version.commitId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || String(Date.now());
                    const safeExt = parsedLabel.ext.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16);
                    const tempFileName = `${safeBase}-${safeCommitId}${safeExt}`;
                    const tempFilePath = resolveSafeSubpath(diffTmpDir, tempFileName);
                    if (!tempFilePath) {
                        throw new Error('Refused to write diff temp file outside temporary directory.');
                    }

                    const contentToWrite = selected.version.content ?? "";
                    fs.writeFileSync(tempFilePath, contentToWrite, 'utf8');

                    const tempFileUri = vscode.Uri.file(tempFilePath);

                    const diffTitle = `${fileLabel} @ ${new Date(selected.version.timestamp).toLocaleTimeString()} ↔ Current`;

                    await vscode.commands.executeCommand('vscode.diff', tempFileUri, resourceUri, diffTitle);

                } catch (error: any) {
                    vscode.window.showErrorMessage(`Failed to show diff: ${error.message}`);
                }
            }),

            vscode.commands.registerCommand('chronex.chronicle.showAllHistory', () => {
                webViewProvider.showProjectGraph();
            }),

            vscode.commands.registerCommand(
                'chronex.chronicle.showFileHistory',
                (item: { entityId?: string, relativePath?: string }) => {
                    if (
                        item &&
                        item.entityId &&
                        item.relativePath
                    ) {
                        webViewProvider.showFileHistory(
                            item.entityId,
                            item.relativePath
                        );
                    } else {
                        console.warn(
                            '[Chronex] ShowHistory called with insufficient data:',
                            item
                        );
                        vscode.window.showErrorMessage("Cannot show history: missing trackId or file path.");
                    }
                }
            ),

            vscode.commands.registerCommand('chronex.chronicle.showFileCurrentHistory', async (item: FileItem) => {
                if (!item || !item.resourceUri) {
                    vscode.window.showErrorMessage("Cannot show history: Invalid file selected.");
                    return;
                }
                const activeTrackId = trackService.getActiveTrackId();
                if (!activeTrackId) {
                    vscode.window.showWarningMessage("No active track found. Please start tracking or select a track first.");
                    return;
                }
                const workspaceRoot = trackService.getWorkspaceRoot();
                const relativePath = path.relative(workspaceRoot, item.resourceUri.fsPath);
                webViewProvider.showFileHistory(
                    activeTrackId,
                    relativePath,
                    'full'
                );
            }),

            vscode.commands.registerCommand(
                'chronex.track.showTrackHistory',
                (item: { entityId?: string }) => {
                    if (item && item.entityId) {
                        webViewProvider.showTrackTimeline(item.entityId);
                    } else {
                        console.warn(
                            '[Chronex] showTrackHistory called without a track item:',
                            item
                        );
                        vscode.window.showErrorMessage("Cannot show track history: missing trackId.");
                    }
                }
            ),

            vscode.commands.registerCommand(
                'chronex.chronicle.createTrack',
                async (context?: vscode.Uri) => {
                    const fileUri = context instanceof vscode.Uri ? context : undefined;
                    await trackService.createTrack(fileUri);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            ),

            vscode.commands.registerCommand('chronex.track.cloneTrack', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.cloneTrack(item.entityId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.track.switchTrack', async (item: ChronicleTreeItem | string) => {
                const trackId = typeof item === 'string' ? item : item?.entityId;
                if (trackId) {
                    await trackService.switchTrack(trackId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.quickAccess.pin', async (item?: ChronicleTreeItem) => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                let targetTrackId = item?.entityId;
                if (!targetTrackId) {
                    const allTracks = trackService.getAllTracksAsFlatList().filter(t => t.status !== 'archived');
                    const picks = allTracks.map(t => ({
                        label: t.name,
                        description: t.id,
                        track: t
                    }));
                    const selected = await vscode.window.showQuickPick(picks, {
                        placeHolder: isRu ? 'Выберите трек для закрепления в быстром доступе' : 'Select track to pin to Quick Access'
                    });
                    if (!selected) {return;}
                    targetTrackId = selected.track.id;
                }

                const track = trackService.findTrackById(trackService.getRootTrack(), targetTrackId);
                if (!track) {return;}

                const aliasInput = await vscode.window.showInputBox({
                    prompt: isRu ? 'Псевдоним для быстрого доступа (оставьте пустым для оригинального имени)' : 'Alias for quick access (leave blank to use track name)',
                    value: track.name
                });
                const alias = aliasInput && aliasInput.trim() !== track.name ? aliasInput.trim() : undefined;
                trackService.pinTrack(targetTrackId, alias);
                chroniclesProvider.refresh();
                vscode.window.showInformationMessage(
                    isRu
                        ? `Трек '${track.name}' закреплён в быстром доступе.`
                        : `Track '${track.name}' pinned to Quick Access.`
                );
            }),

            vscode.commands.registerCommand('chronex.quickAccess.unpin', async (item?: ChronicleTreeItem) => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const trackId = item?.entityId;
                if (!trackId) {return;}
                const track = trackService.findTrackById(trackService.getRootTrack(), trackId);
                trackService.unpinTrack(trackId);
                chroniclesProvider.refresh();
                vscode.window.showInformationMessage(
                    isRu
                        ? `Ярлык трека '${track?.name || trackId}' убран из быстрого доступа.`
                        : `Track shortcut '${track?.name || trackId}' removed from Quick Access.`
                );
            }),

            vscode.commands.registerCommand('chronex.quickAccess.renameAlias', async (item?: ChronicleTreeItem) => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const trackId = item?.entityId;
                if (!trackId) {return;}
                const pinned = trackService.getQuickAccessTracks().find(p => p.trackId === trackId);
                const track = trackService.findTrackById(trackService.getRootTrack(), trackId);
                const currentName = pinned?.aliasName || track?.name || '';
                const input = await vscode.window.showInputBox({
                    prompt: isRu ? 'Новое имя ярлыка' : 'New shortcut name',
                    value: currentName
                });
                if (input !== undefined && input.trim()) {
                    trackService.renamePinnedTrack(trackId, input.trim());
                    chroniclesProvider.refresh();
                }
            }),

            vscode.commands.registerCommand('chronex.quickAccess.revealInTree', async (item?: ChronicleTreeItem) => {
                const trackId = item?.entityId;
                if (!trackId) {return;}
                const treeItem = chroniclesProvider.getTrackTreeItem(trackId);
                if (treeItem && chronicleTreeView) {
                    try {
                        await chronicleTreeView.reveal(treeItem, { select: true, focus: true, expand: true });
                    } catch {}
                }
            }),

            vscode.commands.registerCommand('chronex.workshop.attachTrackLink', async (item?: ChronicleTreeItem) => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const trackId = item?.entityId;
                if (!trackId) {return;}
                const track = trackService.findTrackById(trackService.getRootTrack(), trackId);
                if (!track) {return;}

                const workbenches = workshopProvider.getAllWorkbenchesFlat();
                const items = workbenches.map(wb => ({
                    label: `$(briefcase) ${wb.name}`,
                    description: wb.id,
                    workbench: wb
                }));
                const selectedWb = await vscode.window.showQuickPick(items, {
                    placeHolder: isRu ? 'Выберите верстак для прикрепления ссылки на трек' : 'Select workbench to attach track link to'
                });
                if (!selectedWb) {return;}

                workshopProvider.attachTrackLinkToWorkbench(selectedWb.workbench.id, {
                    trackId: track.id,
                    trackName: track.name
                });
                vscode.window.showInformationMessage(
                    isRu
                        ? `Ссылка на трек '${track.name}' добавлена в верстак '${selectedWb.workbench.name}'.`
                        : `Track link for '${track.name}' added to workbench '${selectedWb.workbench.name}'.`
                );
            }),

            vscode.commands.registerCommand('chronex.track.setMainstream', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    trackService.setMainstreamTrack(item.entityId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.track.renameTrack', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.renameTrack(item.entityId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.track.archiveTrack', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.archiveTrack(item.entityId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.track.restoreTrack', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.restoreTrack(item.entityId);
                    chroniclesProvider.refresh();
                    updateStatusBar(trackService, statusBarItem);
                }
            }),

            vscode.commands.registerCommand('chronex.renameCheckpoint', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.renameCheckpoint(item.entityId);
                    chroniclesProvider.refresh();
                }
            }),

            vscode.commands.registerCommand('chronex.deleteCheckpoint', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.deleteCheckpoint(item.entityId);
                    chroniclesProvider.refresh();
                }
            }),

            vscode.commands.registerCommand(
                'chronex.track.openTrackFile',
                async (fileData: { trackId: string, relativePath: string }) => {
                    if (!fileData || !fileData.trackId || !fileData.relativePath) {
                        return;
                    }

                    const activeTrackId = trackService.getActiveTrackId();
                    const rootTrack = trackService.getRootTrack();
                    const track = trackService.findTrackById(rootTrack, fileData.trackId);
                    const fileEntry = track?.files.find(f => f.path === fileData.relativePath);

                    const shouldOpenFileFromWorkspace =
                        fileData.trackId === activeTrackId &&
                        fileEntry?.status === 'present';

                    if (shouldOpenFileFromWorkspace) {
                        const workspaceRootPath = trackService.getWorkspaceRoot();
                        if (workspaceRootPath) {
                            const fileUri = vscode.Uri.joinPath(vscode.Uri.file(workspaceRootPath), fileData.relativePath);
                            try {
                                await vscode.commands.executeCommand('vscode.open', fileUri);
                            } catch (error) {
                                vscode.window.showErrorMessage(`Could not open file: ${fileData.relativePath}. File not found on disk.`);
                            }
                        }
                    } else {
                        try {
                            const normalizedPath = fileData.relativePath.replace(/\\/g, '/');
                            const query = new URLSearchParams({
                                trackId: fileData.trackId,
                                relativePath: fileData.relativePath,
                            }).toString();

                            const readonlyUri = vscode.Uri.from({
                                scheme: 'chronex',
                                path: normalizedPath,
                                query: query,
                            });

                            await vscode.commands.executeCommand('vscode.open', readonlyUri);

                        } catch (error: any) {
                            console.error('[Chronicle Explorer] Failed to open read-only editor:', error);
                            vscode.window.showErrorMessage(`Could not open read-only editor. See dev console for details.`);
                        }
                    }
                }
            ),

            vscode.commands.registerCommand('chronex.createCheckpoint', async () => {
                await trackService.createCheckpoint();
                chroniclesProvider.refresh();
            }),

            vscode.commands.registerCommand('chronex.chronicle.focus', () => {
                vscode.commands.executeCommand('chronex.chronicle.focus');
            }),

            vscode.commands.registerCommand('chronex.checkpoint.createTrack', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.createTrackFromCheckpoint(item.entityId);
                }
            }),

            vscode.commands.registerCommand('chronex.checkpoint.restoreState', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await trackService.restoreTrackToCheckpoint(item.entityId);
                }
            }),

            vscode.commands.registerCommand('chronex.selectForCompare', (item: FileItem) => {
                if (item && item.resourceUri) {
                    chronicleService.selectFileForCompare({ type: 'explorer', uri: item.resourceUri });
                }
            }),

            vscode.commands.registerCommand('chronex.compareWithSelected', async (item: FileItem) => {
                if (!item || !item.resourceUri) { return; }

                const firstFile = chronicleService.getFileForCompare();
                if (!firstFile) {
                    vscode.window.showErrorMessage("No file was selected for comparison. Use 'Select for Compare' first.");
                    return;
                }

                const secondFileUri = item.resourceUri;
                let firstFileUri: vscode.Uri;
                let title: string;

                if (firstFile.type === 'explorer') {
                    firstFileUri = firstFile.uri;
                    title = `${path.basename(firstFileUri.fsPath)} ↔ ${path.basename(secondFileUri.fsPath)}`;
                } else {
                    firstFileUri = vscode.Uri.from({
                        scheme: 'chronex',
                        path: firstFile.relativePath.replace(/\\/g, '/'),
                        query: new URLSearchParams({ trackId: firstFile.trackId, relativePath: firstFile.relativePath }).toString()
                    });
                    const track = trackService.findTrackById(trackService.getRootTrack(), firstFile.trackId);
                    title = `${path.basename(firstFile.relativePath)} (${track?.name}) ↔ ${path.basename(secondFileUri.fsPath)}`;
                }

                await vscode.commands.executeCommand('vscode.diff', firstFileUri, secondFileUri, title);
                chronicleService.clearFileForCompare();
            }),

            vscode.commands.registerCommand('chronex.trackfile.compare', async (item: ChronicleTreeItem) => {
                if (!item || !item.entityId || !item.relativePath) {
                    vscode.window.showErrorMessage("Cannot compare file: required data is missing.");
                    return;
                }

                const { entityId: trackId, relativePath } = item;
                const normalizedPath = relativePath.replace(/\\/g, '/');
                const query = new URLSearchParams({
                    trackId: trackId,
                    relativePath: relativePath,
                }).toString();

                const historicalUri = vscode.Uri.from({
                    scheme: 'chronex',
                    path: normalizedPath,
                    query: query,
                });

                const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
                if (!workspaceRootUri) {
                    vscode.window.showErrorMessage("Cannot compare file: workspace root not found.");
                    return;
                }
                const workspaceFileUri = vscode.Uri.joinPath(workspaceRootUri, relativePath);

                try {
                    await vscode.workspace.fs.stat(workspaceFileUri);
                } catch (error) {
                    vscode.window.showWarningMessage(`File '${relativePath}' does not exist in the current workspace. Cannot perform comparison.`);
                    return;
                }

                const track = trackService.findTrackById(trackService.getRootTrack(), trackId);
                const trackLabel = track ? track.name : `Track ID: ${trackId.substring(0, 7)}`;
                const diffTitle = `${path.basename(relativePath)} (${trackLabel}) ↔ Current Workspace`;

                try {
                    await vscode.commands.executeCommand('vscode.diff', historicalUri, workspaceFileUri, diffTitle);
                } catch (error: any) {
                    console.error('[Chronicle Explorer] Failed to execute vscode.diff:', error);
                    vscode.window.showErrorMessage(`Failed to open diff view: ${error.message}`);
                }
            }),

            vscode.commands.registerCommand('chronex.trackfile.selectForCompare', (item: ChronicleTreeItem) => {
                if (item && item.entityId && item.relativePath) {
                    chronicleService.selectFileForCompare({ type: 'chronicle', trackId: item.entityId, relativePath: item.relativePath });
                }
            }),

            vscode.commands.registerCommand('chronex.trackfile.compareWithSelected', async (item: ChronicleTreeItem) => {
                if (!item || !item.entityId || !item.relativePath) { return; }

                const firstFile = chronicleService.getFileForCompare();
                if (!firstFile) {
                    vscode.window.showErrorMessage("No file was selected for comparison. Use 'Select for Compare' first.");
                    return;
                }

                const createHistoricalUri = (trackId: string, relativePath: string): vscode.Uri => {
                    const normalizedPath = relativePath.replace(/\\/g, '/');
                    const query = new URLSearchParams({ trackId, relativePath }).toString();
                    return vscode.Uri.from({ scheme: 'chronex', path: normalizedPath, query });
                };

                const secondFileUri = createHistoricalUri(item.entityId, item.relativePath);
                let firstFileUri: vscode.Uri;
                let title: string;

                if (firstFile.type === 'chronicle') {
                    firstFileUri = createHistoricalUri(firstFile.trackId, firstFile.relativePath);
                    const track1 = trackService.findTrackById(trackService.getRootTrack(), firstFile.trackId);
                    const track2 = trackService.findTrackById(trackService.getRootTrack(), item.entityId);
                    title = `${path.basename(firstFile.relativePath)} (${track1?.name}) ↔ ${path.basename(item.relativePath)} (${track2?.name})`;
                } else {
                    firstFileUri = firstFile.uri;
                    const track2 = trackService.findTrackById(trackService.getRootTrack(), item.entityId);
                    title = `${path.basename(firstFileUri.fsPath)} ↔ ${path.basename(item.relativePath)} (${track2?.name})`;
                }

                await vscode.commands.executeCommand('vscode.diff', firstFileUri, secondFileUri, title);
                chronicleService.clearFileForCompare();
            }),


            vscode.commands.registerCommand('chronex.trackfile.restore', (item: ChronicleTreeItem) => {
                chronicleService.restoreFile(item);
            }),

            vscode.commands.registerCommand('chronex.chronicle.toggleSortOrder', () => {
                trackService.toggleChroniclesSortOrder();
            }),
            vscode.commands.registerCommand('chronex.chronicle.toggleFilter', () => {
                trackService.toggleFilterMode();
            }),
            vscode.commands.registerCommand('chronex.openAttachmentFolder', (checkpointId: string) => {
                if (checkpointId) {
                    webViewProvider.openAttachmentFolder(checkpointId);
                }
            }),

            vscode.workspace.onDidOpenTextDocument(document => {
                if (document.uri.scheme === 'chronex-note') {
                    vscode.languages.setTextDocumentLanguage(document, 'markdown');
                    vscode.commands.executeCommand('setContext', 'resourceScheme', 'chronex-note');
                }
            }),

            vscode.commands.registerCommand('chronex.notes.addNote', (contextItem?: FileItem) => {
                workshopProvider.addNote(contextItem);
            }),
            vscode.commands.registerCommand('chronex.notes.deleteNote', (noteItem: FileItem) => {
                workshopProvider.deleteNote(noteItem);
            }),
            vscode.commands.registerCommand('chronex.notes.renameNote', (noteItem: FileItem) => {
                workshopProvider.renameNote(noteItem);
            }),


            vscode.commands.registerCommand('chronex.notes.openInWorkshopEditor', (noteItem: FileItem) => {
                workshopProvider.openNote(noteItem, notesEditorViewProvider);
            }),

            vscode.commands.registerCommand('chronex.notes.closeEditor', () => {
                vscode.commands.executeCommand('setContext', 'chronex.notesEditor.isVisible', false);
            }),

            vscode.commands.registerCommand('chronex.workshop.openFile', (itemId: string) => {
                if (!itemId) { return; }
                const linkData = workshopProvider.findLinkById(itemId);
                if (linkData) {
                    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                    const safeLink = wsRoot ? resolveSafeWorkspacePath(wsRoot, linkData.path) : null;
                    if (!safeLink) {
                        vscode.window.showErrorMessage(`Refused to open file outside workspace root: "${linkData.path}".`);
                        return;
                    }
                    vscode.commands.executeCommand('vscode.open', vscode.Uri.file(safeLink.absPath));
                }
            }),

            vscode.commands.registerCommand('chronex.notes.openInMainEditor', async (noteItem: FileItem) => {
                if (!noteItem || !noteItem.id || /[\/\\]|\.\./.test(noteItem.id)) {
                    return;
                }

                const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                if (!workspaceRoot) {
                    vscode.window.showErrorMessage('No workspace folder found');
                    return;
                }

                const workshopNotesDir = resolveSafeSubpath(workspaceRoot, '.workshop', 'notes');
                const legacyNotesDir = resolveSafeSubpath(workspaceRoot, '.chronicles', 'notes');
                const workshopNotePath = workshopNotesDir ? resolveSafeSubpath(workshopNotesDir, `${noteItem.id}.md`) : null;
                const legacyNotePath = legacyNotesDir ? resolveSafeSubpath(legacyNotesDir, `${noteItem.id}.md`) : null;
                if (!workshopNotePath && !legacyNotePath) {
                    vscode.window.showErrorMessage('Refused to open note outside workspace notes folder.');
                    return;
                }
                let noteFileUri = vscode.Uri.file((workshopNotePath || legacyNotePath)!);
                try {
                    await vscode.workspace.fs.stat(noteFileUri);
                } catch {
                    if (legacyNotePath) {
                        noteFileUri = vscode.Uri.file(legacyNotePath);
                    }
                }

                try {
                    await vscode.workspace.fs.stat(noteFileUri);
                    const doc = await vscode.workspace.openTextDocument(noteFileUri);
                    await vscode.window.showTextDocument(doc, { preview: false });

                } catch (error: any) {
                    if (error.code === 'FileNotFound') {
                        vscode.window.showWarningMessage(`Note file for "${noteItem.label}" not found. Removing entry from workshop.`);
                        workshopProvider.removeNoteById(noteItem.id);
                    } else {
                        vscode.window.showErrorMessage(`Failed to open note: ${error.message}`);
                        console.error('Error opening note:', error);
                    }
                }
            }),

            vscode.commands.registerCommand('chronex.notes.addChecklistItem', () => {
                if (notesEditorViewProvider) {
                    notesEditorViewProvider.addChecklistItem();
                }
            }),

            vscode.commands.registerCommand('chronex.notes.toggleCheckbox', () => {
                if (notesEditorViewProvider) {
                    notesEditorViewProvider.toggleCheckbox();
                }
            }),
            vscode.commands.registerCommand('chronex.notes.format.bold', () => wrapSelection('**')),
            vscode.commands.registerCommand('chronex.notes.format.italic', () => wrapSelection('*')),
            vscode.commands.registerCommand('chronex.notes.format.code', () => wrapSelection('`')),

            vscode.commands.registerCommand('chronex.setColor', async (item: FileItem | ChronicleTreeItem) => {
                const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
                const effectiveItem = item || getRootFileItem();
                if (!effectiveItem) { return; }

                let colors = [
                    { label: isRu ? 'Зелёный' : 'Green', colorId: 'charts.green' },
                    { label: isRu ? 'Синий' : 'Blue', colorId: 'charts.blue' },
                    { label: isRu ? 'Фиолетовый' : 'Purple', colorId: 'charts.purple' },
                    { label: isRu ? 'Оранжевый' : 'Orange', colorId: 'charts.orange' },
                    { label: isRu ? 'Красный' : 'Red', colorId: 'charts.red' },
                    { label: isRu ? 'Серый' : 'Grey', colorId: 'charts.gray' },
                    { label: isRu ? 'Нет (Сбросить)' : 'None (Reset)', colorId: undefined }
                ];

                if (effectiveItem instanceof ChronicleTreeItem && effectiveItem.itemType.startsWith('track')) {
                    colors = colors.filter(c => c.colorId !== undefined);
                }

                const selectedOption = await vscode.window.showQuickPick(colors, {
                    placeHolder: isRu ? `Выберите цвет для "${effectiveItem.label}"` : `Select a color for "${effectiveItem.label}"`
                });

                if (!selectedOption) { return; }
                const selectedColorId = selectedOption.colorId;

                try {
                    if (effectiveItem instanceof ChronicleTreeItem && effectiveItem.itemType.startsWith('track')) {
                        const track = trackService.findTrackById(trackService.getRootTrack(), effectiveItem.entityId);
                        if (track && effectiveItem.resourceUri) {
                            track.color = selectedColorId;
                            trackService.saveIndex();
                            chroniclesProvider.updateDecorationsForUris([effectiveItem.resourceUri]);
                            chroniclesProvider.refresh();
                            vscode.window.showInformationMessage(isRu ? `Цвет установлен для трека '${track.name}'.` : `Color set for track '${track.name}'.`);
                        }
                    }
                    else if (effectiveItem.itemType === 'workbench') {
                        if (workshopProvider.rootConfigPath && effectiveItem.id) {
                            const config = workshopProvider.getConfig(workshopProvider.rootConfigPath);
                            const workbench = workshopProvider.findNodeInWorkshop(effectiveItem.id, config.workshop);

                            if (workbench) {
                                let inherit = false;
                                if (selectedColorId) {
                                    const choice = await vscode.window.showQuickPick([
                                        { label: isRu ? 'Только этот верстак' : 'This workbench only', value: false },
                                        { label: isRu ? 'Верстак и его содержимое' : 'Workbench and its contents', value: true }
                                    ], { placeHolder: isRu ? 'Применить цвет к:' : 'Apply color to:' });
                                    if (choice === undefined) { return; }
                                    inherit = choice.value;
                                }

                                workbench.color = selectedColorId;
                                workbench.inheritColor = inherit;
                                workshopProvider.saveConfig(workshopProvider.rootConfigPath, config);
                                const urisToUpdate = workshopProvider.getAllDescendantUrisForWorkbench(workbench);
                                workshopProvider.updateDecorationsForUris(urisToUpdate);
                                chronexFileExplorerProvider.refresh();
                                vscode.window.showInformationMessage(isRu ? `Цвет установлен для верстака '${workbench.name}'.` : `Color set for workbench '${workbench.name}'.`);
                            }
                        }
                    }
                    else if (effectiveItem.itemType === 'folder' && !effectiveItem.isWorkshopItem) {
                        let inherit = false;
                        if (selectedColorId) {
                            const choice = await vscode.window.showQuickPick([
                                { label: isRu ? 'Только эта папка' : 'This folder only', value: false },
                                { label: isRu ? 'Папка и её содержимое' : 'Folder and its contents', value: true }
                            ], { placeHolder: isRu ? 'Применить цвет к:' : 'Apply color to:' });
                            if (choice === undefined) { return; }
                            inherit = choice.value;
                        }

                        const configPath = path.join(effectiveItem.resourceUri.fsPath, '.chronex');
                        let config: any = {};
                        try {
                            if (fs.existsSync(configPath)) {
                                config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
                            }
                        } catch (e) { /* ignore */ }

                        config.folderColor = selectedColorId;
                        config.inheritColor = inherit;
                        fs.writeFileSync(configPath, JSON.stringify(config, null, 4));
                        const urisToUpdate = [effectiveItem.resourceUri];
                        const descendantUris = await chronexFileExplorerProvider.getAllDescendantUris(effectiveItem.resourceUri.fsPath);
                        urisToUpdate.push(...descendantUris);
                        chronexFileExplorerProvider.updateDecorationsForUris(urisToUpdate);
                        workshopProvider.refresh();

                        vscode.window.showInformationMessage(isRu ? `Цвет установлен для папки '${effectiveItem.label}'.` : `Color set for folder '${effectiveItem.label}'.`);
                    }
                    else {
                        vscode.window.showWarningMessage(isRu ? 'Цвет можно задать только для папок, верстаков или треков.' : 'Color can only be set for folders, workbenches, or tracks.');
                    }
                } catch (e: any) {
                    vscode.window.showErrorMessage(isRu ? `Не удалось установить цвет: ${e.message}` : `Failed to set color: ${e.message}`);
                    console.error('[Chronex setColor] CRITICAL FAILURE:', e);
                }
            }),

            vscode.commands.registerCommand('chronex.showEvolutionMap', () => {
                webViewProvider.showEvolutionMap();
            }),


            vscode.commands.registerCommand('chronex:evolutionMap.openFile', async (payload: { filePath: string, trackId: string, episodeIndex: number, side: boolean, timestamp?: number }) => {
                try {
                    const { filePath, trackId, episodeIndex, side } = payload;
                    let endTime = payload.timestamp;
                    if (!endTime) {
                        const evoData = await historyService.getEvolutionMapData();
                        const episode = evoData.episodes[episodeIndex] || (await historyService.getWorkEpisodes())[episodeIndex];
                        if (episode) {
                            endTime = episode.endTime;
                        }
                    }
                    if (!endTime) {
                        vscode.window.showErrorMessage('Could not find the specified episode.');
                        return;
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

                    const viewColumn = side ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
                    await vscode.commands.executeCommand('vscode.open', readonlyUri, { preview: false, viewColumn });

                } catch (error: any) {
                    vscode.window.showErrorMessage(`Failed to open file from Evolution Map: ${error.message}`);
                    console.error('Error opening file from Evolution Map:', error);
                }
            }),

            vscode.commands.registerCommand('chronex:evolutionMap.showHistory', (payload: { filePath: string, trackId: string }) => {
                if (payload && payload.trackId && payload.filePath) {
                    webViewProvider.showFileHistory(payload.trackId, payload.filePath);
                } else {
                    vscode.window.showErrorMessage('Cannot show history: missing trackId or file path.');
                }
            }),

            vscode.commands.registerCommand('chronex.track.export', async (item: ChronicleTreeItem) => {
                if (item && item.entityId) {
                    await transferService.exportTrack(item.entityId);
                } else {
                    const activeId = trackService.getActiveTrackId();
                    if (activeId) {
                        await transferService.exportTrack(activeId);
                    } else {
                        vscode.window.showErrorMessage("No track selected for export.");
                    }
                }
            }),

            vscode.commands.registerCommand('chronex.track.import', async () => {
                await transferService.importTrack();
                chroniclesProvider.refresh();
                updateStatusBar(trackService, statusBarItem);
            })

        );

        chronicleService.tryResumeTracking();

        trackService.onDidTracksChange(async () => {
            // console.log('[Chronex Extension] Detected track change, refreshing UI...');

            chronicleService.clearDivergenceCache();

            chroniclesProvider.refresh();

            updateStatusBar(trackService, statusBarItem);
            chronicleService.handleEditorFocus(vscode.window.activeTextEditor);

            revealActiveTrack();
        });

        if (chronicleService.isTrackingActive) {
            setTimeout(() => {
                revealActiveTrack();
            }, 1000);
        }

        chronicleService.onDidCommit(() => {
            chroniclesProvider.refresh();
            chronexFileExplorerProvider.refresh();
        });
        updateStatusBar(trackService, statusBarItem);
        vscode.commands.executeCommand('setContext', 'chronex.isTrackingActive', chronicleService.isTrackingActive);
        vscode.commands.executeCommand('setContext', 'chronex.aiModeActive', chronicleService.isAiModeActive);
        vscode.commands.executeCommand('setContext', 'chronex.activeTrackId', trackService.getActiveTrackId());

    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[CHRONEX DEBUG] ==> КРИТИЧЕСКАЯ ОШИБКА в initializeExtension:', error);
        console.error(error);
        vscode.window.showErrorMessage(`Chronicle Explorer failed to initialize: ${message}`);
        console.error(error);
    }
};

export function deactivate() {
    // console.log('[Chronicle Explorer] Deactivating extension...');
}

