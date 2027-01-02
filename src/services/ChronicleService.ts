// src/services/ChronicleService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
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
import { offerAgentPrompt } from '../agentPrompt';
import { normalizePath, matchesExclude, resolveSafeWorkspacePath, resolveSafeSubpath, writeFileAtomic, withChroniclesLock, getProtectedControlPathReason, isSensitiveSecretPath, isChronexInternalPath, isUncOrNetworkPath, isTrustedExternalStorage, trustExternalStorage, MAX_TRACKED_FILE_BYTES } from '../utils';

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
    private externalEditMode: boolean = false;
    private externalEditPaths: Set<string> | null = null;
    private externalEditTimer: NodeJS.Timeout | null = null;
    private lastKnownFileStates: Map<string, string | null> = new Map();
    private commitLock: Promise<void> = Promise.resolve();
    private pendingExternalStoragePath: string | null = null;
    private static readonly TRUSTED_STORAGE_STATE_KEY = 'chronex.trustedExternalStorage';

    // --- AI mode: commit changes made on disk (by agents, scripts, console) without dialogs ---
    private aiWatcher?: vscode.FileSystemWatcher;
    private aiPendingChanges = new Set<string>();
    private aiPendingDeletes = new Set<string>();
    private aiFlushTimer: NodeJS.Timeout | null = null;
    private aiFirstPendingAt = 0;
    /** Disk events before this moment are echoes of Chronex's own writes (track switch etc.) and are ignored. */
    private aiSuppressUntil = 0;
    /**
     * Saves made by VS Code itself (manual and auto-save). Such disk changes belong to the editor flow,
     * which keeps batching human edits as before (debounce / interval / manual save), so AI mode skips them.
     * texts: recent saved texts; willSaveAt: when the last save started (the disk write may precede onDidSave).
     */
    private aiEditorSaves = new Map<string, { texts: Array<{ text: string; at: number }>; willSaveAt: number }>();
    /** Per-session folder allow/mute lists for AI Mode burst & ephemeral churn guards. */
    private aiAllowedBurstFolders = new Set<string>();
    private aiMutedBurstFolders = new Set<string>();
    private aiActiveBurstPrompts = new Set<string>();
    private aiRecentCreatedAt = new Map<string, number>();
    private aiChurnByFolder = new Map<string, number[]>();
    private aiChurnPromptedFolders = new Set<string>();
    private static readonly AI_CHURN_LIFETIME_MS = 3 * 60 * 1000;
    private static readonly AI_CHURN_WINDOW_MS = 5 * 60 * 1000;
    private static readonly AI_EDITOR_SAVE_TTL_MS = 60000;
    private static readonly AI_SAVE_IN_FLIGHT_MS = 5000;
    private static readonly AI_SUPPRESS_MS = 5000;
    private static readonly AI_MAX_WAIT_MS = 10000;
    private static readonly AI_MAX_FILE_BYTES = 5 * 1024 * 1024;
    private static readonly AI_BINARY_EXTENSIONS = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bin', '.exe', '.dll', '.so', '.dylib',
        '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
        '.mp3', '.mp4', '.avi', '.mov', '.dat', '.dict', '.pyc', '.class', '.wasm', '.pak'
    ]);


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
            }),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('chronex.aiMode.enabled')) {
                    this.syncAiModeWithConfig();
                }
            }),
            vscode.workspace.onDidSaveTextDocument(doc => {
                if (!this.aiWatcher || doc.uri.scheme !== 'file') { return; }
                const record = this.getAiEditorSaveRecord(doc.uri);
                record.texts.push({ text: doc.getText(), at: Date.now() });
                if (record.texts.length > 20) { record.texts.shift(); }
            }),
            new vscode.Disposable(() => {
                this.aiWatcher?.dispose();
                this.aiWatcher = undefined;
                if (this.aiFlushTimer) {
                    clearTimeout(this.aiFlushTimer);
                    this.aiFlushTimer = null;
                }
            })
        );
    }

    private isExternalStorageTrusted(resolvedStorage: string): boolean {
        if (!resolvedStorage || isUncOrNetworkPath(resolvedStorage)) {
            return false;
        }
        if (isTrustedExternalStorage(this.workspaceRoot, resolvedStorage)) {
            return true;
        }
        try {
            const wsKey = path.resolve(this.workspaceRoot).replace(/\\/g, '/').toLowerCase();
            const targetKey = path.resolve(resolvedStorage).replace(/\\/g, '/').toLowerCase();
            const map = this.context.globalState.get<Record<string, string[]>>(ChronicleService.TRUSTED_STORAGE_STATE_KEY, {});
            const list = map[wsKey];
            if (Array.isArray(list) && list.includes(targetKey)) {
                // Keep user-level registry in sync so headless MCP can also access this trusted storage
                trustExternalStorage(this.workspaceRoot, resolvedStorage);
                return true;
            }
        } catch {
            // ignore globalState read errors
        }
        return false;
    }

    public async trustExternalStoragePath(resolvedStorage: string): Promise<void> {
        if (!resolvedStorage || isUncOrNetworkPath(resolvedStorage)) {
            throw new Error('Cannot trust UNC/network storage path.');
        }
        trustExternalStorage(this.workspaceRoot, resolvedStorage);
        try {
            const wsKey = path.resolve(this.workspaceRoot).replace(/\\/g, '/').toLowerCase();
            const targetKey = path.resolve(resolvedStorage).replace(/\\/g, '/').toLowerCase();
            const map = { ...this.context.globalState.get<Record<string, string[]>>(ChronicleService.TRUSTED_STORAGE_STATE_KEY, {}) };
            const existing = Array.isArray(map[wsKey]) ? [...map[wsKey]] : [];
            if (!existing.includes(targetKey)) {
                existing.push(targetKey);
            }
            map[wsKey] = existing;
            await this.context.globalState.update(ChronicleService.TRUSTED_STORAGE_STATE_KEY, map);
        } catch {
            // ignore globalState write errors; user-level file already persisted
        }
    }

    public async promptTrustExternalStorageIfNeeded(): Promise<boolean> {
        if (!this.pendingExternalStoragePath || this.context.extensionMode === vscode.ExtensionMode.Test) {
            return false;
        }
        const candidate = this.pendingExternalStoragePath;
        this.pendingExternalStoragePath = null;
        if (isUncOrNetworkPath(candidate)) {
            return false;
        }
        const choice = await vscode.window.showWarningMessage(
            `This workspace configures an external Chronex storage folder outside the project: ${candidate}`,
            {
                modal: true,
                detail: 'To prevent untrusted repositories from redirecting your code history outside the project, confirm only if you configured and trust this folder. Your choice is saved outside the repository for both VS Code and MCP.'
            },
            'Trust & Use Storage',
            'Ignore'
        );
        if (choice === 'Trust & Use Storage') {
            await this.trustExternalStoragePath(candidate);
            this.initializePaths(candidate);
            this.tryResumeTracking();
            this._onDidCommit.fire();
            return true;
        }
        return false;
    }

    private getStoragePathConfig(): string | null | undefined {
        const cfg = vscode.workspace.getConfiguration('chronex');
        const inspected = cfg.inspect<string>('storagePath');
        const rawValue = cfg.get<string>('storagePath');
        if (!rawValue || typeof rawValue !== 'string' || !rawValue.trim()) {
            return undefined;
        }
        const trimmed = rawValue.trim();
        // Always block UNC/SMB network paths to prevent NTLM hash leaks or remote code history exfiltration
        if (isUncOrNetworkPath(trimmed)) {
            console.warn(`[Chronex] Blocked UNC/network storagePath: "${trimmed}"`);
            return undefined;
        }
        const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(this.workspaceRoot, trimmed);
        // If storagePath came from workspace/folder settings (.vscode/settings.json inside a potentially untrusted repo),
        // require it to be strictly inside workspaceRoot OR explicitly trusted by the user outside the repo.
        const fromWorkspace = Boolean(inspected?.workspaceValue || inspected?.workspaceFolderValue);
        if (fromWorkspace && !resolveSafeWorkspacePath(this.workspaceRoot, trimmed)) {
            if (!this.isExternalStorageTrusted(resolved)) {
                this.pendingExternalStoragePath = resolved;
                console.warn(`[Chronex] External chronex.storagePath requires explicit user confirmation: "${resolved}"`);
                return undefined;
            }
        }
        return resolved;
    }

    private tryInitializeFromConfig(): boolean {
        const configuredPath = this.getStoragePathConfig();
        if (configuredPath) {
            this.initializePaths(configuredPath);
            return true;
        }
        const defaultPath = path.join(this.workspaceRoot, '.chronicles');
        if (fs.existsSync(path.join(defaultPath, '.chronexed'))) {
            const safeDefault = resolveSafeWorkspacePath(this.workspaceRoot, '.chronicles');
            if (safeDefault) {
                this.initializePaths(safeDefault.absPath);
                return true;
            }
            try {
                const realDefault = fs.realpathSync(defaultPath);
                if (!isUncOrNetworkPath(realDefault) && this.isExternalStorageTrusted(realDefault)) {
                    this.initializePaths(realDefault);
                    return true;
                }
            } catch {
                // ignore broken symlink
            }
            console.warn('[Chronex] Ignored untrusted .chronicles symlink pointing outside workspace root.');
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

    public isExcluded(relativePath: string): boolean {
        if (isChronexInternalPath(relativePath)) {
            return true;
        }
        if (isSensitiveSecretPath(relativePath)) {
            return true;
        }

        const config = vscode.workspace.getConfiguration('chronex');
        const excludePatterns = config.get<string[]>('exclude', []);

        if (matchesExclude(relativePath, excludePatterns)) {
            return true;
        }

        return false;
    }

    public async startTracking(startedByUser = false): Promise<void> {
        if (this._isTrackingActive) { return; }

        let isFirstSetup = false;

        if (!this.getStoragePathConfig()) {
            if (this.context.extensionMode === vscode.ExtensionMode.Test) {
                const defaultStorage = path.join(this.workspaceRoot, '.chronicles');
                this.initializePaths(defaultStorage);
                isFirstSetup = true;
            } else {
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
            }
        } else {
            if (!this.chroniclesDir) {
                this.initializePaths(this.getStoragePathConfig()!);
            }
        }

        if (isFirstSetup && this.context.extensionMode !== vscode.ExtensionMode.Test) {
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

        this.syncAiModeWithConfig();

        // Not awaited: the message stays open until the user answers, and tracking is already running.
        offerAgentPrompt(this.context, startedByUser).catch(error => console.error('[Chronex] Could not show the agent prompt:', error));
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
            if (isUncOrNetworkPath(selectedPath)) {
                vscode.window.showErrorMessage('UNC/network paths are not allowed for Chronicle storage.');
                return false;
            }
            await this.trustExternalStoragePath(selectedPath);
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
        this.syncAiModeWithConfig();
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
        // Called at the end of a track switch (flag still set): disk events right after it
        // are echoes of the files Chronex has just written, not AI edits.
        if (this.trackService.getIsSwitchingTrack()) {
            this.aiSuppressUntil = Date.now() + ChronicleService.AI_SUPPRESS_MS;
        }
        // console.log('[Chronex Cache] In-memory file state cache cleared.');
    }


    private updateStateFile(isTracking: boolean): void {
        try {
            writeFileAtomic(this.stateFilePath, JSON.stringify({ isTrackingActive: isTracking }), 'utf8');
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
        writeFileAtomic(this.indexPath, JSON.stringify(mainTrack, null, 4), 'utf8');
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
        // Do not skip edits while a commit is running: commits never change documents, so the edit is the user's
        // (often in another file) and without a timer it would stay out of history until the next edit.
        if (this.isApplyingProgrammaticChange || this.trackService.getIsSwitchingTrack()) {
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
        if (this.externalEditMode) {
            if (this.externalEditPaths === null || this.externalEditPaths.has(relativePath)) {
                return;
            }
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
        // AI mode: note that VS Code is about to write this file (any save reason, incl. auto-save).
        // Done here and not in a separate will-save listener: will-save listeners share one time budget.
        if (this.aiWatcher && event.document.uri.scheme === 'file') {
            this.getAiEditorSaveRecord(event.document.uri).willSaveAt = Date.now();
        }
        if (!this._isTrackingActive || event.document.uri.scheme !== 'file' || event.reason !== vscode.TextDocumentSaveReason.Manual) {
            return;
        }

        const document = event.document;
        const filePath = document.uri.fsPath;
        const relativePath = normalizePath(path.relative(this.workspaceRoot, filePath));
        if (this.isExcluded(relativePath)) {
            return;
        }
        if (this.externalEditMode) {
            if (this.externalEditPaths === null || this.externalEditPaths.has(relativePath)) {
                return;
            }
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
        // External edit mode (MCP begin_external_edit): no dialog, end_external_edit commits the files.
        if (this.externalEditMode && (this.externalEditPaths === null || this.externalEditPaths.has(relativePath))) {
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

            // Timers are keyed by fsPath in handleChangeTextDocument; relativePath is kept for compatibility.
            if (this.debounceTimers.has(relativePath) || this.longIntervalTimers.has(relativePath)
                || this.debounceTimers.has(document.uri.fsPath) || this.longIntervalTimers.has(document.uri.fsPath)) {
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

            // AI mode: no dialog. A saved (non-dirty) document equals the file on disk,
            // so the change is committed through the AI path with the "ai" mark.
            if (this.isAiModeActive) {
                if (!document.isDirty && !this.isExcludedForAiMode(relativePath)) {
                    this.queueAiPath(relativePath, 'change');
                }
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
            if (matchesExclude(relativePath, excludePatterns)) {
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
            if (matchesExclude(oldRelativePath, excludePatterns) || matchesExclude(newRelativePath, excludePatterns)) {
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

        const wsRoot = this.trackService.getWorkspaceRoot();
        const safe = resolveSafeWorkspacePath(wsRoot, item.relativePath);
        if (
            !safe || !safe.relPath
            || getProtectedControlPathReason(safe.relPath, { blockIdeConfig: false })
            || getProtectedControlPathReason(safe.realRelPath, { blockIdeConfig: false })
            || isSensitiveSecretPath(safe.relPath)
            || isSensitiveSecretPath(safe.realRelPath)
        ) {
            vscode.window.showErrorMessage(`Refused to restore unsafe, protected, or excluded secret path: "${item.relativePath}".`);
            console.warn(`[ChronicleService.restoreFile] Blocked unsafe or protected restore path: ${item.relativePath}`);
            return;
        }
        const relativePath = safe.relPath;
        const fullPath = safe.absPath;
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
        withChroniclesLock(this.chroniclesDir, () => {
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
            writeFileAtomic(logFilePath, JSON.stringify(dailyLog), 'utf8');
        });
        // console.log(`[CHRONEX DEBUG | appendCommitToLog] ==> Appended commit with timestamp ${commit[0]} to log file: ${path.basename(logFilePath)}. Write successful.`);

        this.indexingService.updateIndexForCommit(commit).catch(err => {
            console.error(`[ChronicleService] Background indexing failed for commit ${commit[0]}`, err);
        });

        this.historyService.addCommitToPending(commit);
    }

    private writeChunk(relativePath: string, content: string | string[], isDelta: boolean): [number, number, number] {
        const safeDeltasDir = resolveSafeSubpath(this.chroniclesDir, 'deltas');
        if (!safeDeltasDir) {
            throw new Error(`Unsafe deltas directory escapes chronicles root: "${this.chroniclesDir}"`);
        }
        const fileDeltaDir = resolveSafeSubpath(safeDeltasDir, relativePath);
        if (!fileDeltaDir) {
            throw new Error(`Unsafe chunk path escapes .chronicles/deltas: "${relativePath}"`);
        }
        fs.mkdirSync(fileDeltaDir, { recursive: true });

        const chunkNumber = 1; // TODO: Implement chunk rotation
        const chunkFileName = `${String(chunkNumber).padStart(4, '0')}.chunk`;
        const chunkFilePath = resolveSafeSubpath(fileDeltaDir, chunkFileName);
        if (!chunkFilePath) {
            throw new Error(`Unsafe chunk file escapes .chronicles/deltas: "${relativePath}/${chunkFileName}"`);
        }
        const offset = fs.existsSync(chunkFilePath) ? fs.statSync(chunkFilePath).size : 0;
        const contentAsString = Array.isArray(content) ? content.join('\n') : content;
        const dataToWrite = contentAsString + '\n---\n';
        const fd = fs.openSync(chunkFilePath, 'a');
        try {
            fs.writeFileSync(fd, dataToWrite, 'utf8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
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

        // Disk changes collected by AI mode belong to the track we are leaving.
        await this.flushAiDiskChanges();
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
            withChroniclesLock(this.chroniclesDir, () => {
                let dailyLog: TCommitTuple[] = [];

                if (fs.existsSync(logFilePath)) {
                    try {
                        const content = fs.readFileSync(logFilePath, 'utf-8');
                        if (content) { dailyLog = JSON.parse(content); }
                    } catch (e) { /* ignore */ }
                }
                dailyLog.push(commit);
                writeFileAtomic(logFilePath, JSON.stringify(dailyLog), 'utf8');
            });

            this.indexingService.updateIndexForCommit(commit).catch(err => console.error(err));

            this._onDidCommit.fire();
            // console.log(`[ChronicleService] Imported delta committed to logs successfully.`);
        }
    }


    public async getFileContentBeforeTracking(trackId: string, relativePath: string): Promise<string | null> {
        const rootTrack = this.trackService.getRootTrack();
        const track = this.trackService.findTrackById(rootTrack, trackId);
        if (!track) {
            return null;
        }

        // 1. Check if the file already has history in this track itself
        const inTrackState = await this.historyService.reconstructFileState(trackId, relativePath);
        if (inTrackState !== null) {
            return inTrackState;
        }

        // 2. Trace parent lineage (parentId -> parent's parent -> ... -> root)
        let parentId = track.parentId;
        while (parentId) {
            const parentTrack = this.trackService.findTrackById(rootTrack, parentId);
            if (!parentTrack) { break; }
            const parentState = await this.historyService.reconstructFileState(parentTrack.id, relativePath);
            if (parentState !== null) {
                return parentState;
            }
            parentId = parentTrack.parentId;
        }

        // 3. Check mainstream track if different from parent lineage
        const msTrack = this.trackService.getMainstreamTrack();
        if (msTrack && msTrack.id !== trackId) {
            const msState = await this.historyService.reconstructFileState(msTrack.id, relativePath);
            if (msState !== null) {
                return msState;
            }
        }

        // 4. Check root track as ultimate fallback
        if (rootTrack && rootTrack.id !== trackId) {
            const rootState = await this.historyService.reconstructFileState(rootTrack.id, relativePath);
            if (rootState !== null) {
                return rootState;
            }
        }

        return null;
    }

    public async trackFiles(paths: string[]): Promise<{ tracked: string[]; skipped: Array<{ path: string; reason: string }> }> {
        const tracked: string[] = [];
        const skipped: Array<{ path: string; reason: string }> = [];

        const activeTrackId = this.trackService.getActiveTrackId();
        if (!activeTrackId) {
            throw new Error('No active track found in Chronicle.');
        }

        const activeTrack = this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId);
        if (!activeTrack) {
            throw new Error(`Active track "${activeTrackId}" not found.`);
        }

        const binaryExtensions = new Set([
            '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bin', '.exe', '.dll', '.so', '.dylib',
            '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
            '.mp3', '.mp4', '.avi', '.mov', '.dat', '.dict', '.pyc', '.class', '.wasm', '.pak'
        ]);

        for (const inputPath of paths) {
            const safe = resolveSafeWorkspacePath(this.workspaceRoot, inputPath);
            if (!safe) {
                skipped.push({ path: inputPath, reason: 'Path is outside of workspace root or escapes via symlink.' });
                continue;
            }

            const { absPath, relPath: relativePath, realRelPath } = safe;
            if (isSensitiveSecretPath(relativePath) || isSensitiveSecretPath(realRelPath)) {
                skipped.push({ path: relativePath, reason: 'Sensitive secret/credential file is excluded by default.' });
                continue;
            }

            if (!fs.existsSync(absPath)) {
                skipped.push({ path: relativePath, reason: 'File does not exist on disk.' });
                continue;
            }

            let stat: fs.Stats;
            try {
                stat = fs.statSync(absPath);
            } catch (err: any) {
                skipped.push({ path: relativePath, reason: err.message || 'Cannot stat file.' });
                continue;
            }

            if (!stat.isFile()) {
                skipped.push({ path: relativePath, reason: 'Target path is not a file.' });
                continue;
            }

            if (stat.size > 5 * 1024 * 1024) {
                skipped.push({ path: relativePath, reason: 'File size exceeds 5MB limit.' });
                continue;
            }

            const ext = path.extname(relativePath).toLowerCase();
            if (binaryExtensions.has(ext)) {
                skipped.push({ path: relativePath, reason: `Binary extension (${ext}) is excluded.` });
                continue;
            }

            if (this.isExcluded(relativePath)) {
                skipped.push({ path: relativePath, reason: 'Path matches exclusion patterns.' });
                continue;
            }

            try {
                const buffer = fs.readFileSync(absPath);
                const checkLen = Math.min(buffer.length, 8000);
                let isBinary = false;
                for (let b = 0; b < checkLen; b++) {
                    if (buffer[b] === 0) {
                        isBinary = true;
                        break;
                    }
                }
                if (isBinary) {
                    skipped.push({ path: relativePath, reason: 'File contains binary data.' });
                    continue;
                }

                const content = buffer.toString('utf8');
                const prevContent = await this.getFileContentBeforeTracking(activeTrackId, relativePath);
                const timestamp = Date.now();

                if (prevContent !== null) {
                    // File existed in parent / mainstream lineage!
                    const hasActiveCommits = this.historyService.getCommitsForFileInTrackAfter(activeTrackId, relativePath, 0).length > 0;
                    if (!hasActiveCommits) {
                        const baseChunk = this.writeChunk(relativePath, prevContent, false);
                        const baseTimestamp = Math.min(activeTrack.createdAt, timestamp - 1000);
                        const baseCommit: TCommitTuple = [baseTimestamp, activeTrackId, [['MODIFY', relativePath, baseChunk[0], baseChunk[1], baseChunk[2]]]];
                        this.appendCommitToLog(baseCommit);
                    }

                    if (content !== prevContent) {
                        const patch = CdiffService.createPatch(prevContent, content, CdiffOptions);
                        const chunkData = this.writeChunk(relativePath, patch, true);
                        const changes: TChangeTuple[] = [['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]];
                        const commit: TCommitTuple = [timestamp + 1, activeTrackId, changes];
                        this.appendCommitToLog(commit);
                        this.trackService.updateFileManifest(activeTrackId, relativePath, timestamp + 1, 'modify');
                        this.lastKnownFileStates.set(relativePath, content);
                    } else {
                        this.trackService.updateFileManifest(activeTrackId, relativePath, timestamp, 'modify');
                        this.lastKnownFileStates.set(relativePath, prevContent);
                    }
                } else {
                    // Truly new file: full content commit
                    const chunkData = this.writeChunk(relativePath, content, false);
                    const changes: TChangeTuple[] = [['MODIFY', relativePath, chunkData[0], chunkData[1], chunkData[2]]];
                    const commit: TCommitTuple = [timestamp, activeTrackId, changes];
                    this.appendCommitToLog(commit);
                    this.trackService.updateFileManifest(activeTrackId, relativePath, timestamp, 'create');
                    this.lastKnownFileStates.set(relativePath, content);
                }

                tracked.push(relativePath);
            } catch (err: any) {
                skipped.push({ path: relativePath, reason: err.message || String(err) });
            }
        }

        if (tracked.length > 0) {
            this._onDidCommit.fire();
            this.startTrackEpisodeEndTimer(activeTrackId);
        }

        return { tracked, skipped };
    }

    public async commitChanges(params: {
        paths?: string[];
        message?: string;
        source?: 'ai' | 'human';
    }): Promise<{
        committed: Array<{ path: string; bytesBefore: number; bytesAfter: number }>;
        skipped: Array<{ path: string; reason: string }>;
        commitId: string | null;
        trackId: string;
    }> {
        const activeTrackId = this.trackService.getActiveTrackId();
        if (!activeTrackId) {
            throw new Error('No active track found in Chronicle.');
        }
        const rootTrack = this.trackService.getRootTrack();
        const activeTrack = this.trackService.findTrackById(rootTrack, activeTrackId);
        if (!activeTrack) {
            throw new Error(`Active track "${activeTrackId}" not found.`);
        }

        const committed: Array<{ path: string; bytesBefore: number; bytesAfter: number }> = [];
        const skipped: Array<{ path: string; reason: string }> = [];

        let targetPaths: string[];
        if (params.paths && params.paths.length > 0) {
            targetPaths = [];
            for (const p of params.paths) {
                const safe = resolveSafeWorkspacePath(this.workspaceRoot, p);
                if (!safe) {
                    skipped.push({ path: p, reason: 'Path is outside of workspace root or escapes via symlink.' });
                    continue;
                }
                targetPaths.push(safe.relPath);
            }
        } else {
            targetPaths = (activeTrack.files || []).filter(f => f.status !== 'deleted').map(f => f.path);
        }

        const dirtyDocs = new Set<string>();
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.isDirty && doc.uri.scheme === 'file') {
                const rel = normalizePath(path.relative(this.workspaceRoot, doc.uri.fsPath));
                dirtyDocs.add(rel);
            }
        }

        const changes: TChangeTuple[] = [];
        const now = Date.now();

        for (const relPath of targetPaths) {
            if (dirtyDocs.has(relPath)) {
                skipped.push({ path: relPath, reason: 'unsaved_editor_changes' });
                continue;
            }

            if (this.debounceTimers.has(relPath)) {
                clearTimeout(this.debounceTimers.get(relPath)!);
                this.debounceTimers.delete(relPath);
            }
            if (this.longIntervalTimers.has(relPath)) {
                clearTimeout(this.longIntervalTimers.get(relPath)!);
                this.longIntervalTimers.delete(relPath);
            }

            const absPath = path.join(this.workspaceRoot, relPath);
            const fileExists = fs.existsSync(absPath);
            const prevContent = this.lastKnownFileStates.get(relPath) ?? await this.historyService.reconstructFileState(activeTrackId, relPath);

            if (!fileExists) {
                if (prevContent !== null) {
                    changes.push(['DELETE', relPath, 0, 0, 0]);
                    const bytesBefore = Buffer.byteLength(prevContent, 'utf8');
                    committed.push({ path: relPath, bytesBefore, bytesAfter: 0 });
                    this.lastKnownFileStates.delete(relPath);
                    this.trackService.updateFileManifest(activeTrackId, relPath, now, 'delete');
                } else {
                    skipped.push({ path: relPath, reason: 'file_not_found_on_disk' });
                }
                continue;
            }

            if (this.isExcluded(relPath)) {
                skipped.push({ path: relPath, reason: 'path_excluded' });
                continue;
            }

            let buffer: Buffer;
            try {
                buffer = fs.readFileSync(absPath);
            } catch (e: any) {
                skipped.push({ path: relPath, reason: `read_error: ${e.message}` });
                continue;
            }

            if (buffer.length > 5 * 1024 * 1024) {
                skipped.push({ path: relPath, reason: 'file_too_large (>5MB)' });
                continue;
            }

            const contentOnDisk = buffer.toString('utf8');

            if (prevContent === contentOnDisk) {
                skipped.push({ path: relPath, reason: 'no_changes' });
                continue;
            }

            const bytesBefore = prevContent ? Buffer.byteLength(prevContent, 'utf8') : 0;
            const bytesAfter = buffer.length;

            let chunkData: [number, number, number];
            if (prevContent === null) {
                chunkData = this.writeChunk(relPath, contentOnDisk, false);
            } else {
                const patch = CdiffService.createPatch(prevContent, contentOnDisk, CdiffOptions);
                if (patch.length === 0) {
                    skipped.push({ path: relPath, reason: 'no_changes' });
                    continue;
                }
                chunkData = this.writeChunk(relPath, patch, true);
            }
            changes.push(['MODIFY', relPath, chunkData[0], chunkData[1], chunkData[2]]);

            committed.push({ path: relPath, bytesBefore, bytesAfter });
            this.lastKnownFileStates.set(relPath, contentOnDisk);
            this.trackService.updateFileManifest(activeTrackId, relPath, now, prevContent !== null ? 'modify' : 'create');
        }

        let commitId: string | null = null;
        if (changes.length > 0) {
            commitId = `${now}`;
            const commitMetadata: any = {
                source: params.source || 'ai',
                message: params.message || (params.source === 'human' ? 'Manual commit' : 'AI commit')
            };
            const commit: any = [now, activeTrackId, changes, commitMetadata];
            this.appendCommitToLog(commit);
            this._onDidCommit.fire();
            this.startTrackEpisodeEndTimer(activeTrackId);
        }

        return {
            committed,
            skipped,
            commitId,
            trackId: activeTrackId
        };
    }

    // =====================================================================
    // AI mode
    // Watches the workspace on disk and commits what changed there (source: 'ai'),
    // so edits made by agents from the console reach the history without MCP calls
    // and without the "modified outside of VS Code" dialog.
    // Filters: chronex.exclude + chronex.aiMode.exclude, optional chronex.aiMode.include.
    // =====================================================================

    public get isAiModeActive(): boolean {
        return !!this.aiWatcher;
    }

    private isAiModeEnabledInConfig(): boolean {
        return vscode.workspace.getConfiguration('chronex').get<boolean>('aiMode.enabled', true) === true;
    }

    /** Starts or stops the disk watcher so that it runs only when tracking is on and the setting is on. */
    public syncAiModeWithConfig(): void {
        const shouldRun = this._isTrackingActive && this.isAiModeEnabledInConfig();
        if (shouldRun && !this.aiWatcher) {
            this.startAiMode();
        } else if (!shouldRun && this.aiWatcher) {
            this.stopAiMode();
        }
        vscode.commands.executeCommand('setContext', 'chronex.aiModeActive', this.isAiModeActive);
    }

    private startAiMode(): void {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.workspaceRoot, '**/*'));
        watcher.onDidCreate(uri => this.handleAiDiskEvent(uri, 'change'));
        watcher.onDidChange(uri => this.handleAiDiskEvent(uri, 'change'));
        watcher.onDidDelete(uri => this.handleAiDiskEvent(uri, 'delete'));
        this.aiWatcher = watcher;
    }

    private stopAiMode(): void {
        this.aiWatcher?.dispose();
        this.aiWatcher = undefined;
        // Changes already collected happened while the mode was on: record them.
        this.flushAiDiskChanges().catch(err => console.error('[Chronex AI mode] Final flush failed:', err));
    }

    public isExcludedForAiMode(relativePath: string): boolean {
        if (this.isExcluded(relativePath)) {
            return true;
        }
        if (relativePath === '.git' || relativePath.startsWith('.git/')) {
            return true;
        }
        const config = vscode.workspace.getConfiguration('chronex');
        const aiExclude = config.get<string[]>('aiMode.exclude', []);
        if (aiExclude.length > 0 && micromatch.isMatch(relativePath, aiExclude, { dot: true })) {
            return true;
        }
        const aiInclude = config.get<string[]>('aiMode.include', []);
        if (aiInclude.length > 0 && !micromatch.isMatch(relativePath, aiInclude, { dot: true })) {
            return true;
        }
        return false;
    }

    private isInsideChroniclesDir(absPath: string): boolean {
        if (!this.chroniclesDir) { return false; }
        const norm = (p: string) => {
            const r = path.resolve(p);
            return process.platform === 'win32' ? r.toLowerCase() : r;
        };
        const dir = norm(this.chroniclesDir);
        const target = norm(absPath);
        return target === dir || target.startsWith(dir + path.sep);
    }

    private handleAiDiskEvent(uri: vscode.Uri, kind: 'change' | 'delete'): void {
        if (uri.scheme !== 'file' || !this._isTrackingActive) {
            return;
        }
        // Chronex itself is rewriting the workspace (track switch, revert): these are not AI edits.
        if (this.trackService.getIsSwitchingTrack() || this.isApplyingProgrammaticChange) {
            this.aiSuppressUntil = Date.now() + ChronicleService.AI_SUPPRESS_MS;
            return;
        }
        if (Date.now() < this.aiSuppressUntil) {
            return;
        }
        if (this.isInsideChroniclesDir(uri.fsPath)) {
            return;
        }
        const relRaw = path.relative(this.workspaceRoot, uri.fsPath);
        if (!relRaw || relRaw.startsWith('..') || path.isAbsolute(relRaw)) {
            return;
        }
        const relativePath = normalizePath(relRaw);
        if (this.isExcludedForAiMode(relativePath)) {
            return;
        }
        this.queueAiPath(relativePath, kind);
    }

    private queueAiPath(relativePath: string, kind: 'change' | 'delete'): void {
        if (kind === 'delete') {
            this.aiPendingChanges.delete(relativePath);
            this.aiPendingDeletes.add(relativePath);
        } else {
            this.aiPendingDeletes.delete(relativePath);
            this.aiPendingChanges.add(relativePath);
        }

        const now = Date.now();
        if (this.aiFirstPendingAt === 0) {
            this.aiFirstPendingAt = now;
        }
        if (this.aiFlushTimer) {
            clearTimeout(this.aiFlushTimer);
        }
        const debounce = Math.max(200, vscode.workspace.getConfiguration('chronex').get<number>('aiMode.debounce', 1500));
        // Continuous writes must not postpone the commit forever.
        const waited = now - this.aiFirstPendingAt;
        const delay = Math.max(0, Math.min(debounce, ChronicleService.AI_MAX_WAIT_MS - waited));
        this.aiFlushTimer = setTimeout(() => {
            this.aiFlushTimer = null;
            this.flushAiDiskChanges().catch(err => console.error('[Chronex AI mode] Flush failed:', err));
        }, delay);
    }

    /** Commits everything AI mode has collected. Runs in the same queue as editor commits. */
    public flushAiDiskChanges(): Promise<void> {
        if (this.aiFlushTimer) {
            clearTimeout(this.aiFlushTimer);
            this.aiFlushTimer = null;
        }
        this.aiFirstPendingAt = 0;
        const changed = Array.from(this.aiPendingChanges);
        const deleted = Array.from(this.aiPendingDeletes);
        this.aiPendingChanges.clear();
        this.aiPendingDeletes.clear();
        if (changed.length === 0 && deleted.length === 0) {
            return Promise.resolve();
        }

        const run = async () => {
            const activeTrackId = this.trackService.getActiveTrackId();
            if (!activeTrackId) { return; }

            const toCheck = new Set(changed);
            const missingDeleted: string[] = [];
            for (const rel of deleted) {
                if (fs.existsSync(path.join(this.workspaceRoot, rel))) {
                    toCheck.add(rel); // deleted and written again (editors and scripts often do this)
                } else {
                    missingDeleted.push(rel);
                }
            }

            if (missingDeleted.length > 0) {
                const actuallyDeleted = await this.commitAiDeletesBatch(activeTrackId, missingDeleted);
                if (actuallyDeleted.length > 0) {
                    this.recordAndCheckEphemeralChurn(actuallyDeleted);
                }
            }

            this.pruneAiEditorSaves();

            const toCommit: string[] = [];
            for (const rel of toCheck) {
                if (this.isWrittenByEditorSave(rel)) {
                    continue; // human edit saved by VS Code: the editor flow batches and records it
                }
                if (this.isAiCommittableFile(rel)) {
                    // Compare against the history itself, not the in-memory cache: the base may have
                    // changed without the cache knowing (restore, revert from history).
                    this.lastKnownFileStates.delete(rel);
                    toCommit.push(rel);
                }
            }
            if (toCommit.length === 0) { return; }

            const { allowedPaths, brandNewPaths } = this.filterAiBurstNewFiles(activeTrackId, toCommit);
            if (allowedPaths.length === 0) { return; }

            const result = await this.commitChanges({
                paths: allowedPaths,
                source: 'ai',
                message: `AI mode: ${allowedPaths.length} file(s) changed on disk`
            });
            const now = Date.now();
            this.pruneAiRecentCreated(now);
            for (const committed of result.committed) {
                if (brandNewPaths.has(committed.path)) {
                    this.aiRecentCreatedAt.set(committed.path, now);
                }
            }
            const realSkips = result.skipped.filter(s => s.reason !== 'no_changes');
            if (realSkips.length > 0) {
                console.warn('[Chronex AI mode] Skipped:', realSkips);
            }
        };

        this.commitLock = this.commitLock.then(run).catch(err => {
            console.error('[Chronex AI mode] Commit failed:', err);
        });
        return this.commitLock;
    }

    private getAiEditorSaveRecord(uri: vscode.Uri): { texts: Array<{ text: string; at: number }>; willSaveAt: number } {
        const rel = normalizePath(path.relative(this.workspaceRoot, uri.fsPath));
        let record = this.aiEditorSaves.get(rel);
        if (!record) {
            record = { texts: [], willSaveAt: 0 };
            this.aiEditorSaves.set(rel, record);
        }
        return record;
    }

    private pruneAiEditorSaves(): void {
        const now = Date.now();
        for (const [rel, record] of this.aiEditorSaves) {
            record.texts = record.texts.filter(t => now - t.at <= ChronicleService.AI_EDITOR_SAVE_TTL_MS);
            if (record.texts.length === 0 && now - record.willSaveAt > ChronicleService.AI_SAVE_IN_FLIGHT_MS) {
                this.aiEditorSaves.delete(rel);
            }
        }
    }

    /**
     * True when the file on disk is what VS Code itself saved (manual or auto-save), i.e. a human edit.
     * Such files stay with the editor flow, so human edits are batched exactly as without AI mode.
     */
    private isWrittenByEditorSave(relativePath: string): boolean {
        const record = this.aiEditorSaves.get(relativePath);
        if (!record) { return false; }

        let diskContent: string;
        try {
            diskContent = fs.readFileSync(path.join(this.workspaceRoot, relativePath), 'utf8');
        } catch {
            return false;
        }
        if (record.texts.some(t => t.text === diskContent)) {
            return true;
        }
        // A save has started but onDidSave has not arrived yet: the open document is what is being written.
        if (Date.now() - record.willSaveAt <= ChronicleService.AI_SAVE_IN_FLIGHT_MS) {
            const doc = vscode.workspace.textDocuments.find(d =>
                d.uri.scheme === 'file' && normalizePath(path.relative(this.workspaceRoot, d.uri.fsPath)) === relativePath);
            if (doc && doc.getText() === diskContent) {
                return true;
            }
        }
        return false;
    }

    /** A regular text file within limits. Directories, binaries and big files are not committed. */
    private isAiCommittableFile(relativePath: string): boolean {
        const absPath = path.join(this.workspaceRoot, relativePath);
        let stat: fs.Stats;
        try {
            stat = fs.statSync(absPath);
        } catch {
            return false;
        }
        if (!stat.isFile() || stat.size > ChronicleService.AI_MAX_FILE_BYTES) {
            return false;
        }
        if (ChronicleService.AI_BINARY_EXTENSIONS.has(path.extname(relativePath).toLowerCase())) {
            return false;
        }
        try {
            const fd = fs.openSync(absPath, 'r');
            try {
                const probe = Buffer.alloc(Math.min(stat.size, 8000));
                const read = fs.readSync(fd, probe, 0, probe.length, 0);
                for (let i = 0; i < read; i++) {
                    if (probe[i] === 0) { return false; }
                }
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            return false;
        }
        return true;
    }

    /**
     * Records the deletion of all deleted files/folders in a single batched commit,
     * single manifest update, single episode save, and single UI/index notification
     * so mass deletions never lock up or crash VS Code.
     */
    private async commitAiDeletesBatch(activeTrackId: string, deletedPaths: string[]): Promise<string[]> {
        const activeTrack = this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId);
        if (!activeTrack) { return []; }

        const lineage = this.trackService.getTrackLineage(activeTrackId);
        const candidates = new Set<string>();
        const activeEntryByPath = new Map((activeTrack.files || []).map(f => [normalizePath(f.path), f]));

        for (const rawDel of deletedPaths) {
            const relDel = normalizePath(rawDel);
            for (const track of lineage) {
                for (const f of track.files || []) {
                    const normPath = normalizePath(f.path);
                    if (normPath === relDel || normPath.startsWith(relDel + '/')) {
                        candidates.add(normPath);
                    }
                }
            }
        }

        const changes: TChangeTuple[] = [];
        const actuallyDeleted: string[] = [];

        for (const filePath of candidates) {
            if (fs.existsSync(path.join(this.workspaceRoot, filePath))) { continue; }
            if (this.isExcludedForAiMode(filePath)) { continue; }
            const activeEntry = activeEntryByPath.get(filePath);
            if (activeEntry && activeEntry.status === 'deleted') { continue; }

            const currentState = await this.historyService.reconstructFileState(activeTrackId, filePath);
            if (currentState === null) { continue; }

            const lastDeltaParams = await this.getLastDeltaParams(activeTrackId, filePath);
            if (lastDeltaParams) {
                changes.push(['DELETE', filePath, lastDeltaParams.chunkNum, lastDeltaParams.offset, lastDeltaParams.length]);
            } else {
                changes.push(['DELETE', filePath, 1, 0, 0]);
            }
            actuallyDeleted.push(filePath);
            this.lastKnownFileStates.delete(filePath);
        }

        if (changes.length === 0) {
            return [];
        }

        const timestamp = Date.now();
        const commit: TCommitTuple = [timestamp, activeTrackId, changes];
        this.appendCommitToLog(commit);
        await this.historyService.finalizeAndSaveEpisode(activeTrackId, true);
        this.trackService.updateFilesDeletedInManifest(activeTrackId, actuallyDeleted, timestamp);
        this._onDidCommit.fire();
        return actuallyDeleted;
    }

    private isPathUnderFolderSet(relativePath: string, folderSet: Set<string>): boolean {
        if (folderSet.size === 0) { return false; }
        let dir = path.posix.dirname(normalizePath(relativePath));
        while (true) {
            if (folderSet.has(dir)) { return true; }
            if (dir === '.' || dir === '' || dir === '/') { break; }
            const parent = path.posix.dirname(dir);
            if (parent === dir) { break; }
            dir = parent;
        }
        return false;
    }

    private pruneAiRecentCreated(now: number): void {
        for (const [p, ts] of this.aiRecentCreatedAt) {
            if (now - ts > ChronicleService.AI_CHURN_LIFETIME_MS) {
                this.aiRecentCreatedAt.delete(p);
            }
        }
    }

    private filterAiBurstNewFiles(activeTrackId: string, toCommit: string[]): { allowedPaths: string[]; brandNewPaths: Set<string> } {
        const lineage = this.trackService.getTrackLineage(activeTrackId);
        const alreadyPresent = new Set<string>();
        for (const track of lineage) {
            for (const f of track.files || []) {
                if (f.status !== 'deleted') {
                    alreadyPresent.add(normalizePath(f.path));
                }
            }
        }

        const brandNewPaths = new Set<string>();
        const existingPaths: string[] = [];
        const newByFolder = new Map<string, string[]>();

        for (const rawPath of toCommit) {
            const norm = normalizePath(rawPath);
            if (alreadyPresent.has(norm)) {
                existingPaths.push(norm);
                continue;
            }
            brandNewPaths.add(norm);
            if (this.isPathUnderFolderSet(norm, this.aiMutedBurstFolders)) {
                continue;
            }
            const folder = path.posix.dirname(norm);
            let arr = newByFolder.get(folder);
            if (!arr) { arr = []; newByFolder.set(folder, arr); }
            arr.push(norm);
        }

        const threshold = Math.max(0, vscode.workspace.getConfiguration('chronex').get<number>('aiMode.burstThreshold', 10));
        const allowedPaths: string[] = [...existingPaths];

        for (const [folder, pathsInFolder] of newByFolder) {
            const shouldHold = threshold > 0
                && !this.externalEditMode
                && !this.isPathUnderFolderSet(pathsInFolder[0], this.aiAllowedBurstFolders)
                && pathsInFolder.length >= threshold;

            if (shouldHold) {
                this.promptBurstFolder(folder, pathsInFolder);
            } else {
                allowedPaths.push(...pathsInFolder);
            }
        }

        return { allowedPaths, brandNewPaths };
    }

    private promptBurstFolder(folder: string, heldPaths: string[]): void {
        if (this.aiActiveBurstPrompts.has(folder)) { return; }
        this.aiActiveBurstPrompts.add(folder);

        const displayFolder = folder === '.' ? vscode.l10n.t('project root') : folder;
        const excludeBtn = vscode.l10n.t('Exclude Folder');
        const trackBtn = vscode.l10n.t('Track Anyway');
        const ignoreBtn = vscode.l10n.t('Ignore This Session');

        const buttons = folder === '.' ? [trackBtn, ignoreBtn] : [excludeBtn, trackBtn, ignoreBtn];
        const msg = vscode.l10n.t(
            'Chronex AI Mode paused tracking {0} new files appearing at once in "{1}". Exclude this folder to prevent history bloat?',
            heldPaths.length,
            displayFolder
        );

        void vscode.window.showWarningMessage(msg, ...buttons).then(async choice => {
            this.aiActiveBurstPrompts.delete(folder);
            if (choice === excludeBtn && folder !== '.') {
                this.aiMutedBurstFolders.add(folder);
                await this.addExcludePattern(`${folder}/**`);
                vscode.window.showInformationMessage(vscode.l10n.t('Added "{0}" to chronex.exclude.', `${folder}/**`));
            } else if (choice === trackBtn) {
                this.aiAllowedBurstFolders.add(folder);
                const stillExisting = heldPaths.filter(p => fs.existsSync(path.join(this.workspaceRoot, p)));
                if (stillExisting.length > 0) {
                    const now = Date.now();
                    const res = await this.commitChanges({
                        paths: stillExisting,
                        source: 'ai',
                        message: `AI mode: ${stillExisting.length} file(s) tracked after burst confirmation`
                    });
                    for (const c of res.committed) {
                        this.aiRecentCreatedAt.set(c.path, now);
                    }
                }
            } else if (choice === ignoreBtn) {
                this.aiMutedBurstFolders.add(folder);
            }
        });
    }

    private recordAndCheckEphemeralChurn(deletedPaths: string[]): void {
        const threshold = Math.max(0, vscode.workspace.getConfiguration('chronex').get<number>('aiMode.burstThreshold', 10));
        if (threshold === 0) { return; }
        const churnTrigger = Math.max(3, threshold);
        const now = Date.now();
        const touchedFolders = new Set<string>();

        for (const rel of deletedPaths) {
            const norm = normalizePath(rel);
            const createdAt = this.aiRecentCreatedAt.get(norm);
            if (createdAt === undefined) { continue; }
            this.aiRecentCreatedAt.delete(norm);
            if (now - createdAt > ChronicleService.AI_CHURN_LIFETIME_MS) { continue; }

            const folder = path.posix.dirname(norm);
            if (folder === '.') { continue; }
            let times = this.aiChurnByFolder.get(folder);
            if (!times) { times = []; this.aiChurnByFolder.set(folder, times); }
            times.push(now);
            touchedFolders.add(folder);
        }

        for (const folder of touchedFolders) {
            const times = (this.aiChurnByFolder.get(folder) || []).filter(t => now - t <= ChronicleService.AI_CHURN_WINDOW_MS);
            this.aiChurnByFolder.set(folder, times);
            if (times.length >= churnTrigger && !this.aiChurnPromptedFolders.has(folder)) {
                this.aiChurnPromptedFolders.add(folder);
                this.promptChurnFolder(folder, times.length);
            }
        }
    }

    private promptChurnFolder(folder: string, count: number): void {
        const excludeAndPurgeBtn = vscode.l10n.t('Exclude & Purge History');
        const excludeOnlyBtn = vscode.l10n.t('Exclude Folder Only');
        const keepBtn = vscode.l10n.t('Keep Tracking');

        const msg = vscode.l10n.t(
            'Chronex detected {0} temporary files created and quickly deleted in "{1}". Exclude this folder and clean its records from history?',
            count,
            folder
        );

        void vscode.window.showWarningMessage(msg, excludeAndPurgeBtn, excludeOnlyBtn, keepBtn).then(async choice => {
            if (choice === excludeAndPurgeBtn) {
                this.aiMutedBurstFolders.add(folder);
                await this.addExcludePattern(`${folder}/**`);
                const stats = await this.purgeHistoryByFilter(p => p === folder || p.startsWith(folder + '/'));
                vscode.window.showInformationMessage(
                    vscode.l10n.t(
                        'Excluded "{0}" and purged {1} file(s), {2} delta folder(s), and {3} index shard(s) from history.',
                        `${folder}/**`,
                        stats.purgedFiles,
                        stats.removedDeltas,
                        stats.removedShards
                    )
                );
            } else if (choice === excludeOnlyBtn) {
                this.aiMutedBurstFolders.add(folder);
                await this.addExcludePattern(`${folder}/**`);
                vscode.window.showInformationMessage(vscode.l10n.t('Added "{0}" to chronex.exclude.', `${folder}/**`));
            }
        });
    }

    public async addExcludePattern(pattern: string): Promise<void> {
        for (let attempt = 0; attempt < 2; attempt++) {
            const config = vscode.workspace.getConfiguration('chronex');
            const current = config.get<string[]>('exclude', []);
            if (current.includes(pattern)) { return; }
            try {
                await config.update('exclude', [...current, pattern], vscode.ConfigurationTarget.Workspace);
                return;
            } catch (err) {
                if (attempt === 1) { throw err; }
                await new Promise(resolve => setTimeout(resolve, 150));
            }
        }
    }

    /**
     * Safely removes all history records (manifest entries, daily log ops, delta folders,
     * AST index shards, and cached episodes) matching `predicate`.
     */
    public async purgeHistoryByFilter(
        predicate: (normalizedRelativePath: string) => boolean
    ): Promise<{ purgedFiles: number; removedCommits: number; removedDeltas: number; removedShards: number }> {
        if (!this.chroniclesDir) {
            return { purgedFiles: 0, removedCommits: 0, removedDeltas: 0, removedShards: 0 };
        }

        let result = { purgedFiles: 0, removedCommits: 0, removedDeltas: 0, removedShards: 0 };

        const run = async () => {
            result = withChroniclesLock(this.chroniclesDir!, () => {
                const purgedPaths = this.trackService.purgeMatchingFilesFromManifest(predicate);
                let removedCommits = 0;

                // 1. Strip matching operations from daily logs
                if (this.logsDir && fs.existsSync(this.logsDir)) {
                    const logFiles = fs.readdirSync(this.logsDir).filter(f => f.endsWith('.json'));
                    for (const lf of logFiles) {
                        const logPath = path.join(this.logsDir, lf);
                        try {
                            const raw = fs.readFileSync(logPath, 'utf8');
                            if (!raw.trim()) { continue; }
                            const commits = JSON.parse(raw);
                            if (!Array.isArray(commits)) { continue; }

                            let modified = false;
                            const nextCommits: any[] = [];
                            for (const commit of commits) {
                                if (!Array.isArray(commit) || commit.length < 3 || !Array.isArray(commit[2])) {
                                    nextCommits.push(commit);
                                    continue;
                                }
                                const ops = commit[2];
                                const keptOps: any[] = [];
                                for (const op of ops) {
                                    const p1 = typeof op?.[1] === 'string' ? normalizePath(op[1]) : '';
                                    const p2 = op?.[0] === 'RENAME' && typeof op?.[2] === 'string' ? normalizePath(op[2]) : '';
                                    const match1 = p1 !== '' && predicate(p1);
                                    const match2 = p2 !== '' && predicate(p2);
                                    if (match1 || match2) {
                                        if (match1) { purgedPaths.add(p1); }
                                        if (match2) { purgedPaths.add(p2); }
                                        modified = true;
                                    } else {
                                        keptOps.push(op);
                                    }
                                }
                                if (keptOps.length > 0) {
                                    if (keptOps.length !== ops.length) {
                                        const updatedCommit = commit.slice();
                                        updatedCommit[2] = keptOps;
                                        nextCommits.push(updatedCommit);
                                    } else {
                                        nextCommits.push(commit);
                                    }
                                } else {
                                    removedCommits++;
                                    modified = true;
                                }
                            }

                            if (modified) {
                                writeFileAtomic(logPath, JSON.stringify(nextCommits, null, 2), 'utf8');
                            }
                        } catch (err) {
                            console.error(`[ChronicleService.purgeHistoryByFilter] Failed cleaning log ${lf}:`, err);
                        }
                    }
                }

                // 2. Remove delta folders safely inside .chronicles/deltas
                let removedDeltas = 0;
                if (this.deltasDir && fs.existsSync(this.deltasDir)) {
                    for (const rel of purgedPaths) {
                        const safeDeltaDir = resolveSafeSubpath(this.deltasDir, rel);
                        if (safeDeltaDir && fs.existsSync(safeDeltaDir)) {
                            try {
                                fs.rmSync(safeDeltaDir, { recursive: true, force: true });
                                removedDeltas++;
                                // Prune now-empty ancestor directories up to deltasDir
                                let parent = path.dirname(safeDeltaDir);
                                const rootResolved = path.resolve(this.deltasDir);
                                while (parent && path.resolve(parent) !== rootResolved && path.resolve(parent).startsWith(rootResolved + path.sep)) {
                                    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
                                        fs.rmdirSync(parent);
                                        parent = path.dirname(parent);
                                    } else {
                                        break;
                                    }
                                }
                            } catch (err) {
                                console.error(`[ChronicleService.purgeHistoryByFilter] Failed removing delta ${rel}:`, err);
                            }
                        }
                    }
                }

                // 3. Remove AST index shards & clear global index references
                const removedShards = this.indexingService.purgePaths(purgedPaths);

                // 4. Clear cached episode snapshots so Evolution Map rebuilds cleanly without purged files
                if (this.episodesDir && fs.existsSync(this.episodesDir)) {
                    try {
                        for (const entry of fs.readdirSync(this.episodesDir)) {
                            fs.rmSync(path.join(this.episodesDir, entry), { recursive: true, force: true });
                        }
                    } catch (err) {
                        console.error('[ChronicleService.purgeHistoryByFilter] Failed clearing episodes cache:', err);
                    }
                }

                for (const rel of purgedPaths) {
                    this.lastKnownFileStates.delete(rel);
                    this.aiRecentCreatedAt.delete(rel);
                }

                return {
                    purgedFiles: purgedPaths.size,
                    removedCommits,
                    removedDeltas,
                    removedShards
                };
            });

            this.historyService.clearBranchDeltaCache();
            this._onDidCommit.fire();
        };

        this.commitLock = this.commitLock.then(run).catch(err => {
            console.error('[ChronicleService] purgeHistoryByFilter failed:', err);
        });
        await this.commitLock;
        return result;
    }

    public resetAiBurstSessionState(): void {
        this.aiAllowedBurstFolders.clear();
        this.aiMutedBurstFolders.clear();
        this.aiActiveBurstPrompts.clear();
        this.aiRecentCreatedAt.clear();
        this.aiChurnByFolder.clear();
        this.aiChurnPromptedFolders.clear();
    }

    public beginExternalEdit(paths?: string[]): { active: boolean; paths: string[] | null; timeoutMinutes: number } {
        this.externalEditMode = true;
        if (paths && paths.length > 0) {
            this.externalEditPaths = new Set(paths.map(p => normalizePath(p)));
        } else {
            this.externalEditPaths = null;
        }

        if (this.externalEditTimer) {
            clearTimeout(this.externalEditTimer);
        }
        this.externalEditTimer = setTimeout(() => {
            this.endExternalEdit();
        }, 30 * 60 * 1000);

        return {
            active: true,
            paths: paths || null,
            timeoutMinutes: 30
        };
    }

    public async endExternalEdit(): Promise<any> {
        if (!this.externalEditMode) {
            return { active: false, message: 'External edit mode was not active.' };
        }
        if (this.externalEditTimer) {
            clearTimeout(this.externalEditTimer);
            this.externalEditTimer = null;
        }
        const pathsToCommit = this.externalEditPaths ? Array.from(this.externalEditPaths) : undefined;
        this.externalEditMode = false;
        this.externalEditPaths = null;

        return await this.commitChanges({ paths: pathsToCommit, source: 'ai', message: 'End external edit auto-commit' });
    }

    public async createFile(relPath: string, content: string): Promise<{ success: boolean; path: string; bytesWritten: number; trackingResult: any }> {
        const safe = resolveSafeWorkspacePath(this.workspaceRoot, relPath);
        if (!safe || !safe.relPath) {
            throw new Error('Path is outside of workspace root or escapes via symlink.');
        }

        const { absPath, relPath: relativePath, realRelPath } = safe;
        const protectedReason = getProtectedControlPathReason(relativePath, { blockIdeConfig: true })
            || getProtectedControlPathReason(realRelPath, { blockIdeConfig: true });
        if (protectedReason) {
            throw new Error(`Refused to create protected control file "${relativePath}": ${protectedReason}`);
        }
        if (isSensitiveSecretPath(relativePath) || isSensitiveSecretPath(realRelPath)) {
            throw new Error(`Refused to create sensitive secret/credential file via chronex_create_file: "${relativePath}".`);
        }
        if (fs.existsSync(absPath)) {
            throw new Error(`File "${relativePath}" already exists. chronex_create_file does not overwrite existing files.`);
        }
        if (typeof content !== 'string' || content.includes('\0')) {
            throw new Error('Invalid or binary file content.');
        }
        const bytesWritten = Buffer.byteLength(content, 'utf8');
        if (bytesWritten > MAX_TRACKED_FILE_BYTES) {
            throw new Error('File content exceeds 5MB limit.');
        }

        writeFileAtomic(absPath, content, 'utf8');

        const trackingResult = await this.trackFiles([relativePath]);

        return {
            success: true,
            path: relativePath,
            bytesWritten,
            trackingResult
        };
    }

    public async untrackFiles(paths: string[]): Promise<{ untracked: string[]; notFound: string[] }> {
        const untracked: string[] = [];
        const notFound: string[] = [];

        const activeTrackId = this.trackService.getActiveTrackId();
        if (!activeTrackId) {
            throw new Error('No active track found in Chronicle.');
        }

        for (const inputPath of paths) {
            const absPath = path.isAbsolute(inputPath)
                ? path.resolve(inputPath)
                : path.resolve(this.workspaceRoot, inputPath);
            const relativePath = normalizePath(path.relative(this.workspaceRoot, absPath));

            const removed = this.trackService.untrackFile(activeTrackId, relativePath);
            if (removed) {
                this.lastKnownFileStates.delete(relativePath);
                untracked.push(relativePath);
            } else {
                notFound.push(relativePath);
            }
        }

        if (untracked.length > 0) {
            this._onDidCommit.fire();
        }

        return { untracked, notFound };
    }

    public async listUntrackedFiles(params?: { limit?: number; offset?: number; pathPrefix?: string }): Promise<{
        total: number;
        limit: number;
        offset: number;
        hasMore: boolean;
        untracked: Array<{ path: string; size: number; mtime: number }>;
    }> {
        const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.min(params.limit, 200) : 50;
        const offset = typeof params?.offset === 'number' && params.offset >= 0 ? params.offset : 0;
        const prefix = params?.pathPrefix ? normalizePath(params.pathPrefix) : null;

        const activeTrackId = this.trackService.getActiveTrackId();
        const activeTrack = activeTrackId
            ? this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId)
            : null;

        const trackedSet = new Set(
            activeTrack ? activeTrack.files.filter(f => f.status !== 'deleted').map(f => f.path) : []
        );

        const binaryExtensions = new Set([
            '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bin', '.exe', '.dll', '.so', '.dylib',
            '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
            '.mp3', '.mp4', '.avi', '.mov', '.dat', '.dict', '.pyc', '.class', '.wasm', '.pak'
        ]);

        const allResults: Array<{ path: string; size: number; mtime: number }> = [];

        const scan = (dir: string) => {
            try {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    const full = path.join(dir, entry.name);
                    const rel = normalizePath(path.relative(this.workspaceRoot, full));

                    if (this.isExcluded(rel) || entry.name.startsWith('.')) {
                        continue;
                    }

                    if (entry.isDirectory()) {
                        scan(full);
                    } else if (entry.isFile()) {
                        const ext = path.extname(entry.name).toLowerCase();
                        if (binaryExtensions.has(ext)) {
                            continue;
                        }
                        if (prefix && !rel.startsWith(prefix) && !rel.includes(prefix)) {
                            continue;
                        }
                        if (!trackedSet.has(rel)) {
                            try {
                                const st = fs.statSync(full);
                                if (st.size <= 5 * 1024 * 1024) {
                                    allResults.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
                                }
                            } catch {}
                        }
                    }
                }
            } catch {}
        };

        scan(this.workspaceRoot);

        const total = allResults.length;
        const paginated = allResults.slice(offset, offset + limit);
        const hasMore = offset + limit < total;

        return {
            total,
            limit,
            offset,
            hasMore,
            untracked: paginated
        };
    }
}
