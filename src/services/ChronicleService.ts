// src/services/ChronicleService.ts
/*
 * Copyright (c) 2025 Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * * Free for personal, non-commercial use.
 * Commercial use requires a paid subscription.
 * See LICENSE file for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as micromatch from 'micromatch';
import { ITrack, TCommitTuple, TChangeTuple, ITrackColors, ChronicleTreeItem, IOperation } from '../models/chronicle.models';
import { CdiffService, CdiffOptions } from '@fishan/cdiff';
import { TrackService } from './TrackService';
import { HistoryService } from './HistoryService';
import { ParserService } from './ParserService';
import { IndexingService } from './IndexingService';
import { normalizePath } from '../utils';

type FileForCompare =
    | { type: 'explorer'; uri: vscode.Uri }
    | { type: 'chronicle'; trackId: string; relativePath: string };

const CdiffOptions: CdiffOptions = {
    debug: false,
    compress: true,
    diffStrategyName: 'preserveStructure',
    deletionStrategy: 'safe', // Default, but explicit
    validationLevel: 'compressed-invert'
};

export class ChronicleService {
    public chroniclesDir!: string;
    public tracksDir!: string;
    private _isTrackingActive = false;
    private workspaceRoot: string;
    private fileWatcher?: vscode.FileSystemWatcher;
    private saveListener?: vscode.Disposable;
    public logsDir!: string;
    public deltasDir!: string;
    public episodesDir!: string;
    public episodesCacheDir!: string;
    public episodesIndexPath!: string;
    private indexPath!: string;
    private stateFilePath!: string;
    public debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    private episodeEndTimers: Map<string, NodeJS.Timeout> = new Map();
    private pendingCommits: Map<string, number> = new Map();
    private trackService: TrackService;
    private historyService: HistoryService;
    private parserService: ParserService;
    private _onDidCommit = new vscode.EventEmitter<void>();
    public readonly onDidCommit: vscode.Event<void> = this._onDidCommit.event;
    private explicitFileCreations = new Set<string>();
    private isCheckingForChanges = new Set<string>();
    private fileToCompare: FileForCompare | null = null;
    private changeListener?: vscode.Disposable;
    private openListener?: vscode.Disposable;
    private initialFileContentCache = new Map<string, string>();
    public longIntervalTimers = new Map<string, NodeJS.Timeout>();
    private resolvedDivergences = new Set<string>();
    private divergenceResolutionCache = new Map<string, string>();
    private pendingAdoptions: Map<string, { parentTrackId: string; parentCommitId: string; }> = new Map();
    private isApplyingProgrammaticChange = false;
    private indexingService: IndexingService;
    private pendingHistoryPromises: Map<string, Promise<void>[]> = new Map();
    private isCommitting: boolean = false;
    private lastKnownFileStates: Map<string, string | null> = new Map();
    private commitLock: Promise<void> = Promise.resolve();


    constructor(
        private context: vscode.ExtensionContext,
        historyService: HistoryService,
        trackService: TrackService,
        indexingService: IndexingService,
        parserService: ParserService
    ) {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders?.[0]) {
            throw new Error("ChronicleService: No workspace folder is open.");
        }
        this.workspaceRoot = workspaceFolders[0].uri.fsPath;

        this.historyService = historyService;
        this.trackService = trackService;
        this.indexingService = indexingService;
        this.parserService = parserService;

        // this.parserService = new ParserService(this.workspaceRoot);
        this.tryInitializeFromConfig();
        this.tryResumeTracking();

        this.context.subscriptions.push(
            vscode.workspace.onDidCloseTextDocument(doc => {
                const relativePath = path.relative(this.workspaceRoot, doc.uri.fsPath);
                if (this.explicitFileCreations.has(relativePath)) {
                    this.explicitFileCreations.delete(relativePath);
                }
            })
        );
    }

    private getStoragePathConfig(): string | null | undefined {
        return vscode.workspace.getConfiguration('chronex').get('storagePath');
    }

    private tryInitializeFromConfig(): boolean {
        const configuredPath = this.getStoragePathConfig();
        if (configuredPath) {
            this.initializePaths(configuredPath);
            return true;
        }
        const defaultPath = path.join(this.workspaceRoot, '.chronicles');
        if (fs.existsSync(path.join(defaultPath, '.chronexed'))) {
            this.initializePaths(defaultPath);
            return true;
        }
        return false;
    }

    public initializePaths(storageRoot: string): void {
        this.chroniclesDir = storageRoot;

        this.tracksDir = path.join(this.chroniclesDir, 'tracks');
        this.logsDir = path.join(this.chroniclesDir, 'logs');
        this.deltasDir = path.join(this.chroniclesDir, 'deltas');

        this.indexPath = path.join(this.chroniclesDir, '.chronexed');
        this.stateFilePath = path.join(this.chroniclesDir, 'state.json');

        this.episodesDir = path.join(this.chroniclesDir, 'episodes');
        this.episodesCacheDir = path.join(this.episodesDir, 'cache');
        this.episodesIndexPath = path.join(this.episodesDir, 'episodes_index.json');

        this.parserService.initialize(this.chroniclesDir);
        this.historyService.initialize(this.chroniclesDir);
        this.trackService.initialize(this.chroniclesDir);
        this.indexingService.initialize(this.chroniclesDir);

        this._ensureDirectoriesExist();
    }


    private _ensureDirectoriesExist(): void {
        fs.mkdirSync(this.chroniclesDir, { recursive: true });
        fs.mkdirSync(this.logsDir, { recursive: true });
        fs.mkdirSync(this.tracksDir, { recursive: true });
        fs.mkdirSync(this.deltasDir, { recursive: true });
        fs.mkdirSync(this.episodesDir, { recursive: true });
        fs.mkdirSync(this.episodesCacheDir, { recursive: true });
    }

    public isCurrentlyCommitting(): boolean {
        return this.isCommitting;
    }

    public async initializeIfNeeded(): Promise<ITrack | null> {
        if (!fs.existsSync(this.indexPath)) {
            const isSetupOk = await this.runFirstTimeSetupWizard();
            if (!isSetupOk) {
                return null;
            }
        }
        return this.loadIndex();
    }

    private loadIndex(): ITrack | null {
        if (fs.existsSync(this.indexPath)) {
            try {
                const rawData = fs.readFileSync(this.indexPath, 'utf-8');
                return JSON.parse(rawData) as ITrack;
            } catch (error) {
                console.error("[Chronex] Failed to load .chronexed:", error);
                return null;
            }
        }
        return null;
    }


    public get isTrackingActive(): boolean {
        return this._isTrackingActive;
    }

    private isExcluded(relativePath: string): boolean {
        if (relativePath.startsWith('.chronicles') || relativePath.startsWith('.workshop')) {
            return true;
        }

        const config = vscode.workspace.getConfiguration('chronex');
        const excludePatterns = config.get<string[]>('exclude', []);

        if (micromatch.isMatch(relativePath, excludePatterns)) {
            return true;
        }

        return false;
    }

    public async startTracking(): Promise<void> {
        if (this._isTrackingActive) { return; }

        let isFirstSetup = false;

        if (!this.getStoragePathConfig()) {
            const welcome = await vscode.window.showInformationMessage(
                "Welcome to Chronicle Explorer!",
                {
                    modal: true,
                    detail: "To start tracking history, let's configure the storage location and exclusion rules."
                },
                "Start Setup"
            );

            if (welcome !== "Start Setup") {
                return;
            }
            const success = await this.runStorageSetupWizard();
            if (!success) {
                return;
            }
            isFirstSetup = true;
        } else {
            if (!this.chroniclesDir) {
                this.initializePaths(this.getStoragePathConfig()!);
            }
        }

        if (isFirstSetup) {
            await this.runExclusionSetupWizard();
        }

        if (!fs.existsSync(this.indexPath)) {
            this.initializeDefaultTrack();
        }

        this.parserService = new ParserService(this.workspaceRoot);
        this.clearFileStateCache();
        this._isTrackingActive = true;
        this.updateStateFile(true);
        vscode.commands.executeCommand('setContext', 'chronex.isTrackingActive', true);

        this.saveListener?.dispose();
        this.changeListener?.dispose();
        this.openListener?.dispose();

        this.openListener = vscode.workspace.onDidOpenTextDocument(document => {
            this.handleDidOpenTextDocument(document);
        });
        this.changeListener = vscode.workspace.onDidChangeTextDocument(event => {
            this.handleChangeTextDocument(event);
        });
        this.saveListener = vscode.workspace.onWillSaveTextDocument(event => {
            this.handleWillSaveTextDocument(event);
        });

        this.fileWatcher = vscode.workspace.createFileSystemWatcher('**/*');

        this.fileWatcher.onDidCreate(uri => {
            // console.log(`[ChronicleService] File created: ${uri.fsPath}`);
            this._onDidCommit.fire();
        });

        this.fileWatcher.onDidDelete(uri => {
            // console.log(`[ChronicleService] File deleted: ${uri.fsPath}`);
            this._onDidCommit.fire();
        });

        this.context.subscriptions.push(this.openListener, this.changeListener, this.saveListener, this.fileWatcher);

        vscode.window.showInformationMessage('Chronicle Tracking Started.');
        // console.log('[Chronex] Tracking started with new 3-level commit system.');
    }

    public async runStorageSetupWizard(): Promise<boolean> {
        const choice = await vscode.window.showQuickPick(
            [
                {
                    label: '$(file-directory) Inside Project',
                    description: 'Store in .chronicles folder within workspace (Portable)',
                    value: 'local'
                },
                {
                    label: '$(folder-opened) External Location',
                    description: 'Choose a folder outside the project (AI-friendly, Cleaner)',
                    value: 'external'
                }
            ],
            {
                placeHolder: 'Step 1/2: Select where to store Chronicle history data',
                ignoreFocusOut: true
            }
        );

        if (!choice) { return false; }

        let selectedPath = '';
        if (choice.value === 'local') {
            selectedPath = path.join(this.workspaceRoot, '.chronicles');
        } else {
            const uris = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: 'Select Storage Folder'
            });
            if (!uris || uris.length === 0) { return false; }
            selectedPath = uris[0].fsPath;
        }

        await vscode.workspace.getConfiguration('chronex').update('storagePath', selectedPath, vscode.ConfigurationTarget.Workspace);
        this.initializePaths(selectedPath);

        return true;
    }

    public async runExclusionSetupWizard(): Promise<void> {
        const config = vscode.workspace.getConfiguration('chronex');
        let currentExcludes: string[] = config.get('exclude', []);

        const gitignorePath = path.join(this.workspaceRoot, '.gitignore');
        if (fs.existsSync(gitignorePath)) {
            const addGitignore = await vscode.window.showQuickPick(
                ["Yes", "No"],
                {
                    title: "Step 2/2: Exclusions Setup",
                    placeHolder: "Import exclusion rules from .gitignore?"
                }
            );

            if (addGitignore === "Yes") {
                try {
                    const gitignoreContent = fs.readFileSync(gitignorePath, 'utf-8');
                    const gitignoreRules = gitignoreContent.split(/\r?\n/)
                        .map(line => line.trim())
                        .filter(line => line && !line.startsWith('#'));

                    const convertedRules = gitignoreRules.map(rule => {
                        if (rule.includes('*')) { return rule; }
                        if (rule.endsWith('/')) { return `**/${rule}**`; }
                        return `**/${rule}`;
                    });

                    currentExcludes = [...new Set([...currentExcludes, ...convertedRules])];
                } catch (e) {
                    console.error("Failed to read .gitignore", e);
                }
            }
        }

        const userExcludes = await vscode.window.showInputBox({
            title: "Step 2/2: Configure Exclusions",
            prompt: "Add or edit glob patterns to exclude from tracking. Separate with commas.",
            value: currentExcludes.join(', '),
            ignoreFocusOut: true
        });

        if (userExcludes !== undefined) {
            const finalExcludes = userExcludes.split(',').map(p => p.trim()).filter(Boolean);
            await config.update('exclude', finalExcludes, vscode.ConfigurationTarget.Workspace);
        }
    }

    public async stopTracking(): Promise<void> {
        if (!this._isTrackingActive) { return; }

        if (this.context.extensionMode !== vscode.ExtensionMode.Test) {
            const choice = await vscode.window.showWarningMessage(
                "Stopping Chronicle Tracking will pause automatic history recording. Are you sure?",
                { modal: true }, "Stop Tracking"
            );
            if (choice !== "Stop Tracking") { return; }
        }

        this._isTrackingActive = false;
        this.clearFileStateCache();
        this.updateStateFile(false);
        vscode.commands.executeCommand('setContext', 'chronex.isTrackingActive', false);

        this.saveListener?.dispose();
        this.changeListener?.dispose();
        this.openListener?.dispose();
        this.fileWatcher?.dispose();

        this.saveListener = undefined;
        this.changeListener = undefined;
        this.openListener = undefined;
        this.fileWatcher = undefined;

        this.debounceTimers.forEach(timer => clearTimeout(timer));
        this.longIntervalTimers.forEach(timer => clearTimeout(timer));
        this.debounceTimers.clear();
        this.longIntervalTimers.clear();
        this.initialFileContentCache.clear();
        this.pendingCommits.clear();

        // console.log('[Chronex] Tracking stopped.');
        vscode.window.showInformationMessage('Chronicle Tracking Stopped.');
    }

    public clearFileStateCache(): void {
        this.lastKnownFileStates.clear();
        // console.log('[Chronex Cache] In-memory file state cache cleared.');
    }


    private updateStateFile(isTracking: boolean): void {
        try {
            fs.writeFileSync(this.stateFilePath, JSON.stringify({ isTrackingActive: isTracking }));
        } catch (error) {
            console.error("[Chronex] Failed to write state file:", error);
        }
    }

    public tryResumeTracking(): void {
        if (!this.stateFilePath) { return; }
        try {
            if (fs.existsSync(this.stateFilePath)) {
                const state = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf-8'));
                if (state.isTrackingActive) {
                    this.startTracking();
                }
            }
        } catch (error) {
            console.error("[Chronex] Failed to read state file:", error);
        }
    }

    private async runFirstTimeSetupWizard(): Promise<boolean> {
        if (this.context.extensionMode === vscode.ExtensionMode.Test) {
            // console.log('[ChronicleService] Test mode detected, skipping first time setup wizard.');
            this._ensureDirectoriesExist();
            this.initializeDefaultTrack();
            return true;
        }
        const welcome = await vscode.window.showInformationMessage(
            "Welcome to Chronicle Explorer!", { modal: true, detail: "To start tracking history, let's set up some initial exclusion rules..." }, "Configure Exclusions"
        );
        if (welcome !== "Configure Exclusions") { return false; }

        const config = vscode.workspace.getConfiguration('chronex');
        let defaultExcludes: string[] = config.get('exclude', []);

        const gitignorePath = path.join(this.workspaceRoot, '.gitignore');
        if (fs.existsSync(gitignorePath)) {
            const addGitignore = await vscode.window.showQuickPick(["Yes", "No"], { title: ".gitignore found", placeHolder: "Add rules from .gitignore to exclusions?" });
            if (addGitignore === "Yes") {
                const gitignoreRules = fs.readFileSync(gitignorePath, 'utf-8').split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
                defaultExcludes.push(...gitignoreRules);
            }
        }

        const userExcludes = await vscode.window.showInputBox({
            title: "Configure Exclusions",
            prompt: "Add or edit glob patterns to exclude. Separate with commas.",
            value: [...new Set(defaultExcludes)].join(', ')
        });
        if (userExcludes === undefined) { return false; }

        const finalExcludes = userExcludes.split(',').map(p => p.trim()).filter(Boolean);
        await config.update('exclude', finalExcludes, vscode.ConfigurationTarget.Workspace);

        this._ensureDirectoriesExist();

        this.initializeDefaultTrack();
        vscode.window.showInformationMessage("Chronicle initialized successfully!");
        return true;
    }

    private initializeDefaultTrack(): void {
        const mainTrack: ITrack = {
            id: `${Date.now()}-main`,
            parentId: null,
            name: 'main',
            createdAt: Date.now(),
            color: ITrackColors[0],
            status: 'active',
            type: 'standard',
            tracks: [],
            checkpoints: [],
            files: [],
            activityPeriods: [{
                startTime: Date.now()
            }]
        };

        fs.mkdirSync(this.chroniclesDir, { recursive: true });
        fs.mkdirSync(this.logsDir, { recursive: true });
        fs.mkdirSync(this.tracksDir, { recursive: true });
        fs.mkdirSync(this.deltasDir, { recursive: true });
        fs.writeFileSync(this.indexPath, JSON.stringify(mainTrack, null, 4));
        this.trackService.initializeFromData(mainTrack);
    }

    public async handleDidOpenTextDocument(document: vscode.TextDocument): Promise<void> {
        if (!this._isTrackingActive || document.uri.scheme !== 'file' || document.isUntitled) {
            return;
        }
        const relativePath = normalizePath(path.relative(this.workspaceRoot, document.uri.fsPath));
        if (this.initialFileContentCache.has(relativePath) || relativePath.startsWith('.chronicles')) {
            return;
        }
        if (this.isExcluded(relativePath) || this.initialFileContentCache.has(relativePath)) {
            return;
        }

        const fileExists = await this.historyService.fileExistsInAnyTrack(relativePath);
        if (!fileExists) {
            this.initialFileContentCache.set(relativePath, document.getText());
            // console.log(`[Chronex] Cached initial content for new file: ${relativePath}`);
        }
    }

    public handleChangeTextDocument(event: vscode.TextDocumentChangeEvent): void {
        if (this.isApplyingProgrammaticChange || this.isCommitting || this.trackService.getIsSwitchingTrack()) {
            return;
        }
        const document = event.document;
        if (!this._isTrackingActive || document.uri.scheme !== 'file' || event.contentChanges.length === 0) {
            return;
        }

        const filePath = document.uri.fsPath;
        const relativePath = normalizePath(path.relative(this.workspaceRoot, filePath));
        if (this.isExcluded(relativePath)) {
            return;
        }

        if (this.episodeEndTimers.has(filePath)) {
            clearTimeout(this.episodeEndTimers.get(filePath)!);
            this.episodeEndTimers.delete(filePath);
        }

        const config = vscode.workspace.getConfiguration('chronex');
        const debounceTime = config.get<number>('commitDebounceTime', 15000);
        const longIntervalTime = 60000;

        if (this.debounceTimers.has(filePath)) {
            clearTimeout(this.debounceTimers.get(filePath)!);
        }

        this.debounceTimers.set(filePath, setTimeout(() => {
            this.debounceTimers.delete(filePath);
            this.createCommitForDocument(document, 'auto-debounce');
        }, debounceTime));

        if (!this.longIntervalTimers.has(filePath)) {
            this.longIntervalTimers.set(filePath, setTimeout(() => {
                this.longIntervalTimers.delete(filePath);
                this.createCommitForDocument(document, 'auto-interval');
            }, longIntervalTime));
        }
    }

    public handleWillSaveTextDocument(event: vscode.TextDocumentWillSaveEvent): void {
        if (!this._isTrackingActive || event.document.uri.scheme !== 'file' || event.reason !== vscode.TextDocumentSaveReason.Manual) {
            return;
        }

        const document = event.document;
        const filePath = document.uri.fsPath;
        const relativePath = normalizePath(path.relative(this.workspaceRoot, filePath));
        if (this.isExcluded(relativePath)) {
            return;
        }

        // console.log(`[Chronex] Manual save detected for: ${path.basename(filePath)}`);

        if (this.debounceTimers.has(filePath)) {
            clearTimeout(this.debounceTimers.get(filePath)!);
            this.debounceTimers.delete(filePath);
        }
        if (this.longIntervalTimers.has(filePath)) {
            clearTimeout(this.longIntervalTimers.get(filePath)!);
            this.longIntervalTimers.delete(filePath);
        }

        event.waitUntil(this.createCommitForDocument(document, 'manual'));
    }

    private async createCommitForDocument(document: vscode.TextDocument, reason: 'manual' | 'auto-debounce' | 'auto-interval'): Promise<void> {

        const executeCommit = async () => {
            this.isCommitting = true;
            try {
                if (document.isClosed) { return; }

                const filePath = document.uri.fsPath;
                const relativePath = normalizePath(path.relative(this.workspaceRoot, filePath));
                const newContent = document.getText();

                if (this.longIntervalTimers.has(filePath)) {
                    clearTimeout(this.longIntervalTimers.get(filePath)!);
                    this.longIntervalTimers.delete(filePath);
                }
                if (reason !== 'auto-debounce' && this.debounceTimers.has(filePath)) {
                    clearTimeout(this.debounceTimers.get(filePath)!);
                    this.debounceTimers.delete(filePath);
                }

                const activeTrackId = this.trackService.getActiveTrackId();
                if (!activeTrackId) { return; }

                const adoptionInfo = this.pendingAdoptions.get(relativePath);
                let previousContent: string | null;

                if (!adoptionInfo) {
                    const diverged = await this.isFileDiverged(relativePath);
                    if (diverged) {
                        // console.log(`[Chronex] Skipped commit for '${relativePath}' (divergence pending user choice).`);
                        return;
                    }
                }

                if (this.divergenceResolutionCache.has(relativePath)) {
                    previousContent = this.divergenceResolutionCache.get(relativePath)!;
                    this.divergenceResolutionCache.delete(relativePath);
                } else if (this.lastKnownFileStates.has(relativePath)) {
                    previousContent = this.lastKnownFileStates.get(relativePath)!;
                } else {
                    previousContent = await this.historyService.reconstructFileState(activeTrackId, relativePath);
                }

                if (adoptionInfo) {
                    const history = await this.historyService.getFileHistory(activeTrackId, relativePath, 'track');
                    if (history.length === 0) {
                        // console.log(`[Chronex] Обнаружен отложенный 'adoption' для ${relativePath}. Создание "Link Commit"...`);
                        const linkCommitTimestamp = Date.now() - 1;
                        const linkCommit: TCommitTuple = [
                            linkCommitTimestamp,
                            activeTrackId,
                            [],
                            {
                                adoptedFrom: {
                                    trackId: adoptionInfo.parentTrackId,
                                    commitId: adoptionInfo.parentCommitId,
                                    path: relativePath
                                }
                            }
                        ];
                        this.appendCommitToLog(linkCommit);
                        this.trackService.updateFileManifest(activeTrackId, relativePath, linkCommitTimestamp, 'create');
                    }
                    this.pendingAdoptions.delete(relativePath);
                }

                if (this.initialFileContentCache.has(relativePath)) {
                    const originalContent = this.initialFileContentCache.get(relativePath)!;
                    this.initialFileContentCache.delete(relativePath);

                    const existingHistory = await this.historyService.getFileHistory(activeTrackId, relativePath, 'track');
                    if (existingHistory.length === 0) {
                        const zeroCommitTimestamp = Date.now() - 2;
                        const zeroCommitChanges: TChangeTuple[] = [];
                        const chunkData = this.writeChunk(relativePath, originalContent, false);
                        zeroCommitChanges.push(['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]);

                        const zeroCommit: TCommitTuple = [zeroCommitTimestamp, activeTrackId, zeroCommitChanges];
                        this.appendCommitToLog(zeroCommit);
                        this.trackService.updateFileManifest(activeTrackId, relativePath, zeroCommit[0], 'create');
                        // console.log(`[Chronex] Created zero-commit for: ${relativePath}`);

                        previousContent = originalContent;
                    }
                }

                if (newContent === previousContent) {
                    if (!this.lastKnownFileStates.has(relativePath)) {
                        this.lastKnownFileStates.set(relativePath, previousContent);
                    }
                    // console.log(`[Chronex] Skipped commit for '${relativePath}' (no content change).`);
                    return;
                }

                const changes: TChangeTuple[] = [];
                if (previousContent === null) {
                    const chunkData = this.writeChunk(relativePath, newContent, false);
                    changes.push(['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]);
                    this.trackService.updateFileManifest(activeTrackId, relativePath, Date.now(), 'create');
                } else {
                    const patch = CdiffService.createPatch(previousContent, newContent, CdiffOptions);
                    if (patch.length === 0) {
                        // console.log(`[Chronex] Empty patch generated for '${relativePath}'. Skipping.`);
                        return;
                    }

                    const chunkData = this.writeChunk(relativePath, patch, true);
                    changes.push(['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]);
                    this.trackService.updateFileManifest(activeTrackId, relativePath, Date.now(), 'modify');
                }

                if (changes.length > 0) {
                    const commit: TCommitTuple = [Date.now(), activeTrackId, changes];
                    // console.log(`[CHRONEX DEBUG | createCommitForDocument] ==> ADDING commit ${commit[0]} to pending. Reason: ${reason}`);
                    this.appendCommitToLog(commit);

                    this.lastKnownFileStates.set(relativePath, newContent);

                    this._onDidCommit.fire();
                    // console.log(`[Chronex] Created commit for: ${relativePath} (Reason: ${reason})`);

                    this.startTrackEpisodeEndTimer(activeTrackId);
                }
            } finally {
                this.isCommitting = false;
            }
        };

        this.commitLock = this.commitLock.then(executeCommit).catch(err => {
            console.error(`[Chronex] Critical error in commit queue:`, err);
            this.isCommitting = false;
        });

        return this.commitLock;
    }

    public async waitForCommitCompletion(): Promise<void> {
        await this.commitLock;
        while (this.isCommitting) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    private startTrackEpisodeEndTimer(trackId: string): void {
        const config = vscode.workspace.getConfiguration('chronex');
        const episodeEndDelay = config.get<number>('episodeEndDelay', 300000);

        if (this.episodeEndTimers.has(trackId)) {
            clearTimeout(this.episodeEndTimers.get(trackId)!);
        }
        // console.log(`[CHRONEX DEBUG | startTrackEpisodeEndTimer] ==> Timer (re)started for track ${trackId}. Will fire in ${episodeEndDelay}ms.`);

        this.episodeEndTimers.set(trackId, setTimeout(() => {
            // console.log(`[CHRONEX DEBUG | startTrackEpisodeEndTimer] ==> Timer FIRED for track ${trackId}. Calling finalizeAndSaveEpisode...`);

            this.historyService.finalizeAndSaveEpisode(trackId).catch(err => {
                console.error(`[Chronex Episodes] Background episode finalization failed for track ${trackId}`, err);
            });
            this.episodeEndTimers.delete(trackId);
        }, episodeEndDelay));
    }

    private async isFileDiverged(relativePath: string): Promise<boolean> {
        const activeTrackId = this.trackService.getActiveTrackId();
        if (!activeTrackId) { return false; }

        const normalizedPath = normalizePath(relativePath);

        const fileCommitsInActiveTrack = this.historyService.getCommitsForFileInTrackAfter(activeTrackId, normalizedPath, 0);
        if (fileCommitsInActiveTrack.length > 0) {
            return false;
        }

        const activeTrack = this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId);
        const parentTrack = activeTrack?.parentId ? this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrack.parentId) : null;

        if (!parentTrack || !activeTrack) { return false; }

        const parentCommitsAfterBranch = this.historyService.getCommitsForFileInTrackAfter(parentTrack.id, normalizedPath, activeTrack.createdAt);

        return parentCommitsAfterBranch.length > 0;
    }

    public clearDivergenceCache(): void {
        this.resolvedDivergences.clear();
        this.divergenceResolutionCache.clear();
    }

    public registerExplicitFileCreation(uri: vscode.Uri): void {
        if (uri.scheme !== 'file' || !this._isTrackingActive) {
            return;
        }
        const relativePath = normalizePath(path.relative(this.workspaceRoot, uri.fsPath));
        // console.log(`[Chronex] Registered explicit creation: ${relativePath}`);
        this.explicitFileCreations.add(relativePath);
    }


    public async handleEditorFocus(editor: vscode.TextEditor | undefined): Promise<void> {
        const functionCallId = `[Focus-${Date.now().toString().slice(-6)}]`;
        // console.log(`%c${functionCallId} START handleEditorFocus`, 'color: #33FF57; font-weight: bold;');

        if (!editor || !this._isTrackingActive) {
            // console.log(`${functionCallId} ABORT: Editor is not defined or tracking is not active.`);
            return;
        }
        const document = editor.document;
        if (document.uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(document.uri)) {
            // console.log(`${functionCallId} ABORT: Document is not a workspace file.`);
            return;
        }

        const relativePath = normalizePath(path.relative(this.workspaceRoot, document.uri.fsPath));
        // console.log(`${functionCallId} -> File: ${relativePath}`);
        if (this.isExcluded(relativePath)) {
            return;
        }

        if (this.isCheckingForChanges.has(relativePath)) {
            // console.log(`%c${functionCallId} ABORT (LOCKED): A check for this file is already in progress.`, 'color: #FF4500; font-weight: bold;');
            return;
        }
        this.isCheckingForChanges.add(relativePath);
        // console.log(`${functionCallId} -> LOCK ACQUIRED for ${relativePath}`);

        try {
            const activeTrackId = this.trackService.getActiveTrackId();
            if (!activeTrackId) { return; }

            const fileCommitsInActiveTrack = this.historyService.getCommitsForFileInTrackAfter(activeTrackId, relativePath, 0);
            if (fileCommitsInActiveTrack.length > 0) {
                return;
            }

            if (relativePath.startsWith('.chronicles')) { return; }

            const activeTrack = this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId);
            const parentTrack = activeTrack?.parentId ? this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrack.parentId) : null;

            if (!parentTrack || !activeTrack) { return; }

            const parentCommitsAfterBranch = this.historyService.getCommitsForFileInTrackAfter(parentTrack.id, relativePath, activeTrack.createdAt);
            if (parentCommitsAfterBranch.length === 0) { return; }

            // console.log(`%c${functionCallId} SHOWING DIALOG... All checks passed.`, 'color: #FF6347; font-weight: bold;');

            const fileExistedAtBranchTime = await this.historyService.fileExistedAt(parentTrack.id, relativePath, activeTrack.createdAt);
            let choice: string | undefined;
            let contentForEditor: string | null = null;
            let adoptionInfo: { parentTrackId: string; parentCommitId: string; } | null = null;

            let messageText = '';
            const messageDetail = `A choice is required to establish a correct history for this file in the current track. You can view the file now, but it will only be added to the track when you manually save it.`;
            let isInitialVersionEmpty = false;

            if (!fileExistedAtBranchTime) {
                const initialVersion = await this.historyService.findFirstCommitDetails(parentTrack.id, relativePath);
                if (initialVersion.content === null || initialVersion.content === '') {
                    isInitialVersionEmpty = true;
                }
                messageText = `File '${relativePath}' was added in parent track '${parentTrack.name}' after this track was created.`;
                if (isInitialVersionEmpty) {
                    messageText += `\n\nNote: The 'Initial Version' is an empty file.`;
                }
            } else {
                messageText = `File '${relativePath}' was modified in parent track '${parentTrack.name}' after this track was created.`;
            }

            while (!choice) {
                if (fileExistedAtBranchTime) {
                    choice = await vscode.window.showWarningMessage(
                        messageText,
                        { modal: true, detail: messageDetail },
                        "Use Latest Version", "Use Version from Track Creation", "Compare Versions", "Close File"
                    );
                } else {
                    choice = await vscode.window.showWarningMessage(
                        messageText,
                        { modal: true, detail: messageDetail },
                        "Use Latest Version", "Use Initial Version", "Compare Versions", "Close File"
                    );
                }
                if (!choice) {
                    // console.log(`${functionCallId} -> User closed the dialog. Showing again.`);
                }
            }

            // console.log(`${functionCallId} -> User selected: [${choice}]`);

            if (choice === "Close File") {
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
                return;
            }

            if (fileExistedAtBranchTime) {
                if (choice === "Use Latest Version" || choice === "Use Version from Track Creation") {
                    const versionAtBranchTime = await this.historyService.reconstructFileAndGetCommitId(parentTrack.id, relativePath, activeTrack.createdAt);
                    const latestVersionInParent = await this.historyService.reconstructFileAndGetCommitId(parentTrack.id, relativePath);
                    if (choice === "Use Latest Version") {
                        contentForEditor = latestVersionInParent.content;
                        adoptionInfo = { parentTrackId: parentTrack.id, parentCommitId: latestVersionInParent.commitId! };
                    } else {
                        contentForEditor = versionAtBranchTime.content;
                        adoptionInfo = { parentTrackId: parentTrack.id, parentCommitId: versionAtBranchTime.commitId! };
                    }
                } else if (choice === "Compare Versions") {
                    const versionAtBranchTime = await this.historyService.reconstructFileAtTime(parentTrack.id, relativePath, activeTrack.createdAt);
                    const latestVersionInParent = await this.historyService.reconstructFileState(parentTrack.id, relativePath);
                    if (versionAtBranchTime !== null && latestVersionInParent !== null) {
                        const tempDir = os.tmpdir();
                        const leftPath = path.join(tempDir, `chronex-compare-left-${path.basename(relativePath)}`);
                        const rightPath = path.join(tempDir, `chronex-compare-right-${path.basename(relativePath)}`);
                        fs.writeFileSync(leftPath, versionAtBranchTime);
                        fs.writeFileSync(rightPath, latestVersionInParent);
                        await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(leftPath), vscode.Uri.file(rightPath), `'${relativePath}' at track creation ↔ Latest in '${parentTrack.name}'`);
                    }
                }
            } else {
                if (choice === "Use Latest Version" || choice === "Use Initial Version") {
                    const latestVersionInParent = await this.historyService.reconstructFileAndGetCommitId(parentTrack.id, relativePath);
                    const initialVersion = await this.historyService.findFirstCommitDetails(parentTrack.id, relativePath);
                    if (choice === "Use Latest Version") {
                        contentForEditor = latestVersionInParent.content;
                        adoptionInfo = { parentTrackId: parentTrack.id, parentCommitId: latestVersionInParent.commitId! };
                    } else {
                        contentForEditor = initialVersion.content;
                        adoptionInfo = { parentTrackId: parentTrack.id, parentCommitId: initialVersion.commitId! };
                    }
                } else if (choice === "Compare Versions") {
                    const latestVersionInParent = await this.historyService.reconstructFileState(parentTrack.id, relativePath);
                    const firstCommit = await this.historyService.findFirstCommitForFileInLineage(parentTrack.id, relativePath);
                    let initialContent: string | null = null;
                    if (firstCommit) {
                        const commitId = this.historyService.getCommitId(firstCommit, firstCommit[2][0]);
                        if (commitId) { initialContent = await this.historyService.reconstructFileAtCommit(parentTrack.id, relativePath, commitId); }
                    }
                    if (initialContent !== null && latestVersionInParent !== null) {
                        const tempDir = os.tmpdir();
                        const leftPath = path.join(tempDir, `chronex-compare-left-${path.basename(relativePath)}`);
                        const rightPath = path.join(tempDir, `chronex-compare-right-${path.basename(relativePath)}`);
                        fs.writeFileSync(leftPath, initialContent);
                        fs.writeFileSync(rightPath, latestVersionInParent);
                        await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(leftPath), vscode.Uri.file(rightPath), `Initial version ↔ Latest in '${parentTrack.name}'`);
                    }
                }
            }

            if (adoptionInfo) {
                // console.log(`${functionCallId} -> Stored choice for ${relativePath}:`, adoptionInfo);

                this.pendingAdoptions.set(relativePath, adoptionInfo);

                if (contentForEditor !== null && document.getText() !== contentForEditor) {
                    // console.log(`${functionCallId} APPLYING CHANGES to editor (Visual Only)...`);
                    this.isApplyingProgrammaticChange = true;
                    try {
                        const edit = new vscode.WorkspaceEdit();
                        const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
                        edit.replace(document.uri, fullRange, contentForEditor);
                        await vscode.workspace.applyEdit(edit);


                        // console.log(`${functionCallId} -> Changes applied to editor buffer.`);
                    } finally {
                        this.isApplyingProgrammaticChange = false;
                    }
                }
            }

            // console.log(`%c${functionCallId} END handleEditorFocus`, 'color: #33FF57; font-weight: bold;');
        } finally {
            this.isCheckingForChanges.delete(relativePath);
            // console.log(`${functionCallId} -> LOCK RELEASED for ${relativePath}`);
        }
    }

    public async checkForExternalChanges(document: vscode.TextDocument): Promise<void> {
        const functionCallId = `[CheckExternal-${Date.now().toString().slice(-6)}]`;
        // console.log(`%c${functionCallId} START checkForExternalChanges for: ${document.uri.fsPath}`, 'color: #00BFFF; font-weight: bold;');

        if (!this._isTrackingActive || document.uri.scheme !== 'file') {
            return;
        }

        const relativePath = normalizePath(path.relative(this.workspaceRoot, document.uri.fsPath));
        if (this.isExcluded(relativePath)) {
            return;
        }
        if (this.isCheckingForChanges.has(relativePath)) {
            // console.log(`%c${functionCallId} ABORT (LOCKED): A check is already in progress for this file.`, 'color: #FF4500;');
            return;
        }
        this.isCheckingForChanges.add(relativePath);
        // console.log(`${functionCallId} -> LOCK ACQUIRED for ${relativePath}`);

        try {
            const activeTrackId = this.trackService.getActiveTrackId();
            if (!activeTrackId) {
                return;
            }

            if (this.debounceTimers.has(relativePath) || this.longIntervalTimers.has(relativePath)) {
                // console.log(`%c${functionCallId} EXIT: Commit timer is pending. Ignoring external check.`, 'color: #FFA500;');
                return;
            }

            if (this.historyService.hasPendingCommits(activeTrackId)) {
                // console.log(`%c${functionCallId} EXIT: Track has pending un-finalized commits. Ignoring external check.`, 'color: #FFA500;');
                return;
            }

            if (await this.isFileDiverged(relativePath)) {
                // console.log(`%c${functionCallId} EXIT: File is in a diverged state, yielding to handleEditorFocus.`, 'color: #FFA500;');
                return;
            }

            const contentInEditor = document.getText();
            // const activeTrackId = this.trackService.getActiveTrackId(); 

            const contentFromHistory = await this.historyService.reconstructFileState(activeTrackId, relativePath);

            if (contentFromHistory === null) {
                // console.log(`%c${functionCallId} EXIT: File has no history in this track yet. Nothing to compare against.`, 'color: #FFA500;');
                return;
            }

            if (contentInEditor === contentFromHistory) {
                // console.log(`%c${functionCallId} EXIT: Content in editor matches history.`, 'color: #00BFFF;');
                return;
            }

            // console.log(`%c${functionCallId} DETECTED external changes. Showing dialog...`, 'color: #FF6347; font-weight: bold;');

            let choice: string | undefined;
            while (!choice) {
                choice = await vscode.window.showWarningMessage(
                    `The content of '${relativePath}' has been modified outside of VS Code.`,
                    {
                        modal: true,
                        detail: "A choice is required to resolve this discrepancy. This dialog will reappear until a selection is made."
                    },
                    "Revert to Chronicle Version", "Commit External Changes", "Compare Versions"
                );
                if (!choice) {
                    // console.log(`${functionCallId} -> User closed the dialog. Showing again.`);
                }
            }

            // console.log(`${functionCallId} -> User selected: [${choice}]`);

            if (choice === "Revert to Chronicle Version") {
                this.isApplyingProgrammaticChange = true;
                try {
                    const edit = new vscode.WorkspaceEdit();
                    const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
                    edit.replace(document.uri, fullRange, contentFromHistory);
                    await vscode.workspace.applyEdit(edit);
                    // console.log(`${functionCallId} -> Reverted file content to history version.`);
                } finally {
                    this.isApplyingProgrammaticChange = false;
                }
            } else if (choice === "Commit External Changes") {
                await this.createCommitForDocument(document, 'manual');
                // console.log(`${functionCallId} -> Created commit with external changes.`);
            } else if (choice === "Compare Versions") {
                const tempDir = os.tmpdir();
                const leftPath = path.join(tempDir, `chronex-compare-history-${path.basename(relativePath)}`);
                const rightPath = path.join(tempDir, `chronex-compare-editor-${path.basename(relativePath)}`);
                fs.writeFileSync(leftPath, contentFromHistory);
                fs.writeFileSync(rightPath, contentInEditor);
                await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(leftPath), vscode.Uri.file(rightPath), `History ↔ Editor Content for '${relativePath}'`);
            }

        } finally {
            this.isCheckingForChanges.delete(relativePath);
            // console.log(`${functionCallId} -> LOCK RELEASED for ${relativePath}`);
        }
    }

    public async handleFileCreate(uri: vscode.Uri): Promise<void> {
        if (uri.scheme !== 'file') {
            return;
        }

        try {
            const relativePath = normalizePath(path.relative(this.workspaceRoot, uri.fsPath));

            if (relativePath.startsWith('.chronicles')) { return; }
            if (this.isExcluded(relativePath)) { return; }
            if (!this._isTrackingActive) { return; }

            const activeTrackId = this.trackService.getActiveTrackId();
            if (!activeTrackId) { return; }

            const config = vscode.workspace.getConfiguration('chronex');
            const excludePatterns = config.get<string[]>('exclude', []);
            if (micromatch.isMatch(relativePath, excludePatterns)) {
                // console.log(`[Chronex] Ignored created file due to exclude rules: ${relativePath}`);
                return;
            }

            const change: TChangeTuple = ['CREATE', relativePath];
            const timestamp = Date.now();
            const commit: TCommitTuple = [timestamp, activeTrackId, [change]];

            this.appendCommitToLog(commit);
            this.trackService.updateFileManifest(activeTrackId, relativePath, timestamp, 'create');
            this._onDidCommit.fire();

        } catch (error: any) {
            console.error(`[Chronex] CRITICAL: Failed to handle file creation for ${uri.fsPath}.`, error);
            vscode.window.showErrorMessage(`Chronicle failed to process file creation. See debug console for details.`);
        }
    }

    public async handleFileRename(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<void> {
        if (oldUri.scheme !== 'file' || newUri.scheme !== 'file') {
            return;
        }

        try {
            if (!this._isTrackingActive) { return; }

            const activeTrackId = this.trackService.getActiveTrackId();
            if (!activeTrackId) { return; }

            const oldRelativePath = normalizePath(path.relative(this.workspaceRoot, oldUri.fsPath));
            const newRelativePath = normalizePath(path.relative(this.workspaceRoot, newUri.fsPath));
            if (this.isExcluded(oldRelativePath) || this.isExcluded(newRelativePath)) {
                return;
            }

            if (oldRelativePath.startsWith('.chronicles') || newRelativePath.startsWith('.chronicles')) {
                return;
            }

            const config = vscode.workspace.getConfiguration('chronex');
            const excludePatterns = config.get<string[]>('exclude', []);
            if (micromatch.isMatch(oldRelativePath, excludePatterns) || micromatch.isMatch(newRelativePath, excludePatterns)) {
                // console.log(`[Chronex] Ignored rename operation due to exclude rules: ${oldRelativePath} -> ${newRelativePath}`);
                return;
            }

            const change: TChangeTuple = ['RENAME', oldRelativePath, newRelativePath];
            const timestamp = Date.now();
            const commit: TCommitTuple = [timestamp, activeTrackId, [change]];

            this.appendCommitToLog(commit);

            this.trackService.updateManifestForRename(activeTrackId, oldRelativePath, newRelativePath, timestamp);

            this._onDidCommit.fire();

        } catch (error: any) {
            console.error(`[Chronex] CRITICAL: Failed to handle file rename for ${oldUri.fsPath} -> ${newUri.fsPath}.`, error);
            vscode.window.showErrorMessage(`Chronicle failed to process file rename. See debug console for details.`);
        }
    }

    public async restoreFile(item: ChronicleTreeItem): Promise<void> {
        // console.log('[ChronicleService.restoreFile] Entered', { item });

        if (item.itemType !== 'trackfile-deleted' || !item.relativePath || !item.entityId) {
            console.warn('[ChronicleService.restoreFile] Aborted: Invalid item type or missing data.');
            return;
        }

        const trackId = item.entityId;
        const activeTrackId = this.trackService.getActiveTrackId();

        if (trackId !== activeTrackId) {
            const errorMsg = `File cannot be restored from an inactive track. Please switch to the track '${item.label}' first.`;
            console.error(`[ChronicleService.restoreFile] Aborted: Attempted to restore from inactive track. Active: ${activeTrackId}, Item's Track: ${trackId}`);
            vscode.window.showErrorMessage(errorMsg);
            return;
        }

        const relativePath = normalizePath(item.relativePath);
        const fullPath = path.join(this.trackService.getWorkspaceRoot(), relativePath);
        // console.log(`[ChronicleService.restoreFile] Path determined:`, { relativePath, fullPath });

        if (fs.existsSync(fullPath)) {
            // console.log(`[ChronicleService.restoreFile] File already exists. Prompting user.`);
            const answer = await vscode.window.showWarningMessage(
                `File '${relativePath}' already exists. Overwrite with the restored version?`,
                { modal: true },
                'Overwrite'
            );
            if (answer !== 'Overwrite') {
                // console.log(`[ChronicleService.restoreFile] User chose not to overwrite. Aborting.`);
                return;
            }
        }

        try {
            // console.log(`[ChronicleService.restoreFile] Reconstructing file state for track ${trackId}, path ${relativePath}`);
            const content = await this.historyService.reconstructFileState(trackId, relativePath);
            if (content === null) {
                vscode.window.showErrorMessage(`Could not restore '${relativePath}': No content found in its history.`);
                console.error(`[ChronicleService.restoreFile] Aborted: reconstructFileState returned null.`);
                return;
            }
            // console.log(`[ChronicleService.restoreFile] File content reconstructed. Length: ${content.length}`);

            await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
            await vscode.workspace.fs.writeFile(vscode.Uri.file(fullPath), Buffer.from(content, 'utf8'));
            // console.log(`[ChronicleService.restoreFile] File physically written to workspace.`);

            // console.log(`[ChronicleService.restoreFile] Finding DELETE delta params...`);
            const deleteParams = await this.findDeleteDeltaParams(trackId, relativePath);
            // console.log(`[ChronicleService.restoreFile] Found DELETE delta params:`, deleteParams);

            const timestamp = Date.now();
            let restoreChange: TChangeTuple;

            if (deleteParams) {
                restoreChange = ['RESTORE', relativePath, deleteParams.chunkNum, deleteParams.offset, deleteParams.length];
            } else {
                console.warn(`[ChronicleService.restoreFile] No DELETE delta params found. Creating a new delta as a fallback.`);
                const chunkData = this.writeChunk(relativePath, content, false);
                restoreChange = ['RESTORE', relativePath, chunkData[0], chunkData[1], chunkData[2]];
            }
            // console.log(`[ChronicleService.restoreFile] Created RESTORE change tuple:`, restoreChange);

            const commit: TCommitTuple = [timestamp, trackId, [restoreChange]];
            this.appendCommitToLog(commit);
            // console.log(`[ChronicleService.restoreFile] Appended RESTORE commit to log.`);

            await this.historyService.finalizeAndSaveEpisode(trackId, true);
            this.trackService.updateFileManifest(trackId, relativePath, timestamp, 'restore');

            // this.startTrackEpisodeEndTimer(trackId); 
            vscode.window.showInformationMessage(`File '${relativePath}' has been restored.`);
            this._onDidCommit.fire();

        } catch (error) {
            console.error(`[ChronicleService.restoreFile] CRITICAL FAILURE during restore:`, error);
            vscode.window.showErrorMessage(`Failed to restore file: ${error instanceof Error ? error.message : String(error)}`);
        }
        // console.log('[ChronicleService.restoreFile] Exited');
    }

    public async handleFileDelete(uri: vscode.Uri): Promise<void> {
        // console.log('[ChronicleService.handleFileDelete] Entered', { uri: uri.fsPath });
        const relativePath = normalizePath(path.relative(this.workspaceRoot, uri.fsPath));
        if (this.isExcluded(relativePath)) { return; }
        if (relativePath.startsWith('.chronicles') || uri.fsPath.startsWith(this.chroniclesDir + path.sep)) {
            // console.log('[ChronicleService.handleFileDelete] Aborted: File is inside .chronicles dir.');
            return;
        }

        const activeTrackId = this.trackService.getActiveTrackId();
        if (!activeTrackId) {
            console.warn('[ChronicleService.handleFileDelete] Aborted: No active track.');
            return;
        }

        const currentState = await this.historyService.reconstructFileState(activeTrackId, relativePath);
        const isTracked = currentState !== null;

        if (!isTracked) {
            // console.log(`[ChronicleService.handleFileDelete] Aborted: File '${relativePath}' is not tracked in active track '${activeTrackId}'. No commit created.`);
            return;
        }
        // console.log(`[ChronicleService.handleFileDelete] Processing delete for tracked file '${relativePath}' in track '${activeTrackId}'`);

        const lastDeltaParams = await this.getLastDeltaParams(activeTrackId, relativePath);
        // console.log(`[ChronicleService.handleFileDelete] Found last delta params:`, lastDeltaParams);

        let change: TChangeTuple;
        if (lastDeltaParams) {
            change = ['DELETE', relativePath, lastDeltaParams.chunkNum, lastDeltaParams.offset, lastDeltaParams.length];
        } else {
            console.warn(`[ChronicleService.handleFileDelete] No last delta params found. Using fallback params for DELETE event.`);
            change = ['DELETE', relativePath, 1, 0, 0];
        }

        const timestamp = Date.now();
        const commit: TCommitTuple = [timestamp, activeTrackId, [change]];

        this.appendCommitToLog(commit);
        // console.log(`[ChronicleService.handleFileDelete] Appended DELETE commit to log.`);

        await this.historyService.finalizeAndSaveEpisode(activeTrackId, true);

        this.trackService.updateFileStatusInManifest(activeTrackId, relativePath, timestamp);
        this._onDidCommit.fire();
        // console.log('[ChronicleService.handleFileDelete] Exited (Tracked)');
    }


    private async findDeleteDeltaParams(trackId: string, relativePath: string): Promise<{ chunkNum: number, offset: number, length: number } | null> {
        // console.log(`[ChronicleService.findDeleteDeltaParams] Entered for track '${trackId}', path '${relativePath}'`);
        try {
            const allCommits = this.historyService.getAllCommits();
            const trackLineageObjects = this.trackService.getTrackLineage(trackId);
            const trackLineageIds = trackLineageObjects.map(track => track.id);
            // console.log(`[ChronicleService.findDeleteDeltaParams] Track lineage IDs:`, trackLineageIds);

            for (let i = allCommits.length - 1; i >= 0; i--) {
                const commit = allCommits[i];
                const commitTrackId = commit[1];

                if (trackLineageIds.includes(commitTrackId)) {
                    for (const change of commit[2]) {
                        if (change[0] === 'DELETE' && change[1] === relativePath) {
                            // console.log(`[ChronicleService.findDeleteDeltaParams] Found matching DELETE event in commit ${commit[0]}:`, change);
                            if (change.length >= 5 && typeof change[2] === 'number' && typeof change[3] === 'number' && typeof change[4] === 'number') {
                                const result = { chunkNum: change[2], offset: change[3], length: change[4] };
                                // console.log(`[ChronicleService.findDeleteDeltaParams] Returning params:`, result);
                                return result;
                            }
                            console.warn(`[ChronicleService.findDeleteDeltaParams] Found DELETE event but params are invalid. Aborting search.`);
                            return null;
                        }
                    }
                }
            }

            // console.log(`[ChronicleService.findDeleteDeltaParams] No matching DELETE event found in lineage. Returning null.`);
            return null;
        } catch (error) {
            console.error(`[ChronicleService.findDeleteDeltaParams] CRITICAL FAILURE:`, error);
            return null;
        }
    }

    private async getLastDeltaParams(trackId: string, relativePath: string): Promise<{ chunkNum: number, offset: number, length: number } | null> {
        // console.log(`[ChronicleService.getLastDeltaParams] Entered for track '${trackId}', path '${relativePath}'`);
        try {
            const allCommits = this.historyService.getAllCommits();
            if (!allCommits.length) {
                // console.log(`[ChronicleService.getLastDeltaParams] No commits found at all. Returning null.`);
                return null;
            }

            const fileHistory = await this.historyService.getFileHistory(trackId, relativePath, 'full');
            if (!fileHistory.length) {
                // console.log(`[ChronicleService.getLastDeltaParams] File history is empty. Returning null.`);
                return null;
            }

            const lastVersion = fileHistory[fileHistory.length - 1];
            const lastCommitId = lastVersion.commitId;
            // console.log(`[ChronicleService.getLastDeltaParams] Last version in history found. Commit ID: ${lastCommitId}`);

            for (let i = allCommits.length - 1; i >= 0; i--) {
                const commit = allCommits[i];

                for (const change of commit[2]) {
                    const changeCommitId = this.historyService.getCommitId(commit, change);

                    if (changeCommitId === lastCommitId) {
                        // console.log(`[ChronicleService.getLastDeltaParams] Found matching commit/change for ID ${lastCommitId}.`);

                        if ((change[0] === 'MODIFY' || change[0] === 'RESTORE') && change.length >= 5 && typeof change[2] === 'number') {
                            const result = {
                                chunkNum: change[2],
                                offset: change[3] as number,
                                length: change[4] as number,
                            };
                            // console.log(`[ChronicleService.getLastDeltaParams] Found params. Returning:`, result);
                            return result;
                        }

                        // console.log(`[ChronicleService.getLastDeltaParams] Last commit was ${change[0]}, which has no delta params. Returning null.`);
                        return null;
                    }
                }
            }

            console.warn(`[ChronicleService.getLastDeltaParams] CRITICAL: No commit found in allCommits matching ID ${lastCommitId}. Returning null.`);
            return null;
        } catch (error) {
            console.error(`[ChronicleService.getLastDeltaParams] CRITICAL FAILURE:`, error);
            return null;
        }
    }

    private appendCommitToLog(commit: TCommitTuple): void {
        const today = new Date(commit[0]).toISOString().split('T')[0];
        const logFilePath = path.join(this.logsDir, `${today}.json`);
        let dailyLog: TCommitTuple[] = [];
        if (fs.existsSync(logFilePath)) {
            try {
                const content = fs.readFileSync(logFilePath, 'utf-8');
                if (content) {
                    dailyLog = JSON.parse(content);
                }
            } catch (e) { }
        }
        dailyLog.push(commit);
        fs.writeFileSync(logFilePath, JSON.stringify(dailyLog));
        // console.log(`[CHRONEX DEBUG | appendCommitToLog] ==> Appended commit with timestamp ${commit[0]} to log file: ${path.basename(logFilePath)}. Write successful.`);

        this.indexingService.updateIndexForCommit(commit).catch(err => {
            console.error(`[ChronicleService] Background indexing failed for commit ${commit[0]}`, err);
        });

        this.historyService.addCommitToPending(commit);
    }

    private writeChunk(relativePath: string, content: string | string[], isDelta: boolean): [number, number, number] {
        const fileDeltaDir = path.join(this.deltasDir, relativePath);
        fs.mkdirSync(fileDeltaDir, { recursive: true });

        const chunkNumber = 1; // TODO: Implement chunk rotation
        const chunkFilePath = path.join(fileDeltaDir, `${String(chunkNumber).padStart(4, '0')}.chunk`);
        const offset = fs.existsSync(chunkFilePath) ? fs.statSync(chunkFilePath).size : 0;
        const contentAsString = Array.isArray(content) ? content.join('\n') : content;
        const dataToWrite = contentAsString + '\n---\n';
        fs.appendFileSync(chunkFilePath, dataToWrite);
        const length = Buffer.byteLength(dataToWrite, 'utf8');

        return [chunkNumber, offset, length];
    }

    public getTrackCommits(trackId: string): Array<{ commitId: string, timestamp: number }> {
        const allCommits = this.historyService.getAllCommits();
        const trackCommits = allCommits.filter(commit => commit[1] === trackId);

        return trackCommits.map(commit => {
            const firstChange = commit[2]?.[0];
            let commitIdStr: string;

            if (firstChange && firstChange[0] === 'MODIFY' && firstChange.length >= 5) {
                commitIdStr = `${commit[0]}-${firstChange[2]}`;
            } else {
                commitIdStr = `${commit[0]}`;
            }

            return {
                commitId: commitIdStr,
                timestamp: commit[0]
            };

        }).sort((a, b) => a.timestamp - b.timestamp);
    }


    public getFirstCommitId(trackId: string): string | null {
        const trackCommits = this.getTrackCommits(trackId);
        return trackCommits.length > 0 ? trackCommits[0].commitId : null;
    }

    public getLatestCommitId(trackId: string): string | null {
        const trackCommits = this.getTrackCommits(trackId);
        return trackCommits.length > 0 ? trackCommits[trackCommits.length - 1].commitId : null;
    }

    public selectFileForCompare(data: FileForCompare): void {
        this.fileToCompare = data;
        vscode.commands.executeCommand('setContext', 'chronex.fileSelectedForCompare', true);

        const fileName = data.type === 'explorer'
            ? path.basename(data.uri.fsPath)
            : path.basename(data.relativePath);

        vscode.window.showInformationMessage(`File '${fileName}' selected for comparison.`);
    }

    public getFileForCompare(): FileForCompare | null {
        return this.fileToCompare;
    }

    public clearFileForCompare(): void {
        this.fileToCompare = null;
        vscode.commands.executeCommand('setContext', 'chronex.fileSelectedForCompare', false);
    }

    public async flushPendingCommitsForTrack(trackId: string): Promise<void> {
        // console.log(`[Chronex] Flushing pending commits for track: ${trackId}`);

        await this.waitForCommitCompletion();

        const activeTrackId = this.trackService.getActiveTrackId();
        if (trackId !== activeTrackId) {
            return;
        }

        const documentsToCommit: vscode.TextDocument[] = [];
        const filePathsToProcess = new Set<string>();

        this.debounceTimers.forEach((_, filePath) => filePathsToProcess.add(filePath));
        this.longIntervalTimers.forEach((_, filePath) => filePathsToProcess.add(filePath));

        for (const doc of vscode.workspace.textDocuments) {
            if (!doc.isClosed && doc.uri.scheme === 'file' && filePathsToProcess.has(doc.uri.fsPath)) {
                documentsToCommit.push(doc);
            }
        }

        if (documentsToCommit.length > 0) {
            // console.log(`[Chronex] Found ${documentsToCommit.length} documents with pending commits to flush.`);
            const commitPromises = documentsToCommit.map(doc => {
                const filePath = doc.uri.fsPath;
                if (this.debounceTimers.has(filePath)) {
                    clearTimeout(this.debounceTimers.get(filePath)!);
                    this.debounceTimers.delete(filePath);
                }
                if (this.longIntervalTimers.has(filePath)) {
                    clearTimeout(this.longIntervalTimers.get(filePath)!);
                    this.longIntervalTimers.delete(filePath);
                }
                return this.createCommitForDocument(doc, 'manual');
            });
            await Promise.all(commitPromises);
            // console.log(`[Chronex] All pending commits flushed for track: ${trackId}`);
        }
    }

    private addPendingHistoryPromise(trackId: string, promise: Promise<void>): void {
        if (!this.pendingHistoryPromises.has(trackId)) {
            this.pendingHistoryPromises.set(trackId, []);
        }
        this.pendingHistoryPromises.get(trackId)!.push(promise);
    }

    public async waitForAllHistoryProcessing(trackId: string): Promise<void> {
        const promises = this.pendingHistoryPromises.get(trackId) || [];
        await Promise.all(promises);
        this.pendingHistoryPromises.delete(trackId);
    }

    public async processImportedDelta(trackId: string, operations: IOperation[]): Promise<void> {
        // console.log(`[ChronicleService] Processing imported delta for track ${trackId}...`);
        const changes: TChangeTuple[] = [];
        const timestamp = Date.now();

        for (const op of operations) {
            const relativePath = normalizePath(op.path);

            if (op.type === 'create' || op.type === 'patch' || op.type === 'modify' || op.type === 'restore') {
                const content = op.content || '';
                const isDelta = op.type === 'patch';

                const chunkData = this.writeChunk(relativePath, content, isDelta);

                changes.push(['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]);

                this.trackService.updateFileManifest(trackId, relativePath, timestamp, 'modify');
            }
            else if (op.type === 'delete') {
                changes.push(['DELETE', relativePath, 1, 0, 0]);
                this.trackService.updateFileStatusInManifest(trackId, relativePath, timestamp);
            }
            else if (op.type === 'rename') {
                if (op.content) {
                    const oldPath = op.path;
                    const newPath = op.content;
                    changes.push(['RENAME', oldPath, newPath]);
                    this.trackService.updateManifestForRename(trackId, oldPath, newPath, timestamp);
                }
            }
        }

        if (changes.length > 0) {
            const commit: TCommitTuple = [timestamp, trackId, changes];

            const today = new Date(timestamp).toISOString().split('T')[0];
            const logFilePath = path.join(this.logsDir, `${today}.json`);
            let dailyLog: TCommitTuple[] = [];

            if (fs.existsSync(logFilePath)) {
                try {
                    const content = fs.readFileSync(logFilePath, 'utf-8');
                    if (content) { dailyLog = JSON.parse(content); }
                } catch (e) { /* ignore */ }
            }
            dailyLog.push(commit);
            fs.writeFileSync(logFilePath, JSON.stringify(dailyLog));

            this.indexingService.updateIndexForCommit(commit).catch(err => console.error(err));

            this._onDidCommit.fire();
            // console.log(`[ChronicleService] Imported delta committed to logs successfully.`);
        }
    }

}