// src/services/TrackService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { normalizePath, writeFileAtomic, resolveSafeWorkspacePath, getProtectedControlPathReason, isSensitiveSecretPath, withChroniclesLock } from '../utils';
import { CdiffService } from '@fishan/cdiff';
import { ChronicleService } from './ChronicleService';
import { HistoryService } from './HistoryService';
import { getLanguageFromFile } from '../webview/utils';
import { ITrack, ICheckpoint, ITrackFile, ITrackColors, TCommitTuple, TChangeTuple, IOperation, IGarlandEvent, IHistoryEvent, IPinnedTrack } from '../models/chronicle.models';

export class TrackService {
    [x: string]: any;
    private chronicleService!: ChronicleService;
    private historyService!: HistoryService;
    private workspaceRoot: string;
    private chroniclesDir: string | null = null;
    private tracksDir: string | null = null;
    private attachmentsDir: string | null = null;
    private indexPath: string | null = null;
    private rootTrack: ITrack | null = null;
    private activeTrackId: string | null = null;
    private _onDidTracksChange = new vscode.EventEmitter<void>();
    public readonly onDidTracksChange: vscode.Event<void> = this._onDidTracksChange.event;
    public getChroniclesSortOrder(): 'name' | 'date' {
        return this.rootTrack?.chroniclesSortOrder || 'name';
    }
    private isSwitchingTrack = false;
    private filterMode: 'all' | 'relevant' = 'all';

    constructor(
        historyService: HistoryService,
    ) {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders?.[0]) {
            throw new Error("TrackService: No workspace folder is open.");
        }
        this.workspaceRoot = workspaceFolders[0].uri.fsPath;
        this.historyService = historyService;

    }

    public initialize(storageRoot: string): void {
        this.chroniclesDir = storageRoot;
        this.tracksDir = path.join(this.chroniclesDir, 'tracks');
        this.attachmentsDir = path.join(this.chroniclesDir, 'attachments');
        this.indexPath = path.join(this.chroniclesDir, '.chronexed');
        this.loadIndex();
    }

    public setDependencies(chronicleService: ChronicleService): void {
        this.chronicleService = chronicleService;
    }

    public loadIndex(): void {
        if (!this.indexPath) { return; }
        try {
            if (fs.existsSync(this.indexPath)) {
                const rawData = fs.readFileSync(this.indexPath, 'utf-8');
                if (rawData) {
                    this.rootTrack = JSON.parse(rawData);
                    const activeTrack = this.findTrackByStatus(this.rootTrack, 'active');
                    this.activeTrackId = activeTrack ? activeTrack.id : null;
                    if (this.rootTrack && !this.getAllTracksAsFlatList().some(t => t.isMainstream && t.status !== 'archived')) {
                        this.rootTrack.isMainstream = true;
                    }
                } else {
                    this.rootTrack = null;
                    this.activeTrackId = null;
                }
            } else {
                this.rootTrack = null;
                this.activeTrackId = null;
            }
        } catch (error: any) {
            const code = error && typeof error.code === 'string' ? error.code : '';
            // Never overwrite .chronexed on transient OS/antivirus lock or permission errors
            if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'EMFILE') {
                console.error(`[Chronex] Transient I/O error (${code}) reading .chronexed — refusing to overwrite existing history.`, error);
                this.rootTrack = null;
                this.activeTrackId = null;
                return;
            }
            console.error("[Chronex] Error loading .chronexed index. Backing up corrupted file before re-initializing.", error);
            try {
                if (fs.existsSync(this.indexPath)) {
                    const backupPath = `${this.indexPath}.corrupt.${Date.now()}.bak`;
                    fs.copyFileSync(this.indexPath, backupPath);
                    console.warn(`[Chronex] Backed up unreadable .chronexed to ${backupPath}`);
                    vscode.window.showWarningMessage(
                        `Chronex detected a corrupted .chronexed index and backed it up to "${path.basename(backupPath)}" before creating a fresh index.`
                    );
                }
            } catch (bakErr) {
                console.error("[Chronex] Failed to back up corrupted .chronexed:", bakErr);
                // Refuse to destroy unreadable file if backup failed
                this.rootTrack = null;
                this.activeTrackId = null;
                return;
            }
            this.initializeNewIndex();
        }
    }

    private initializeNewIndex(): void {
        const now = Date.now();
        this.rootTrack = {
            id: `${now}-main`,
            parentId: null,
            name: 'main',
            createdAt: now,
            color: ITrackColors[0],
            isMainstream: true,
            status: 'active',
            type: 'standard',
            tracks: [],
            checkpoints: [],
            events: [],
            files: [],
            activityPeriods: [{
                startTime: Date.now()
            }]
        };
        if (this.rootTrack) {
            this.activeTrackId = this.rootTrack.id;
        }
        this.saveIndex();
    }

    public resetState(): void {
        this.rootTrack = null;
        this.activeTrackId = null;
        this.chroniclesDir = null;
        this.tracksDir = null;
        this.attachmentsDir = null;
        this.indexPath = null;

        // console.log('[TrackService] State reset complete. Clearing UI.');
        this._onDidTracksChange.fire();
    }

    private addHistoryEvent(track: ITrack, type: IHistoryEvent['type'], details?: IHistoryEvent['details']): void {
        if (!track.events) {
            track.events = [];
        }
        track.events.push({
            timestamp: Date.now(),
            type: type,
            details: details
        });
    }

    public getAllTracksAsFlatList(): ITrack[] {
        const root = this.getRootTrack();
        if (!root) {
            return [];
        }

        const flatList: ITrack[] = [];
        const recursiveWalk = (track: ITrack) => {
            flatList.push(track);
            track.tracks.forEach(recursiveWalk);
        };

        recursiveWalk(root);
        return flatList;
    }

    public saveIndex(): void {
        if (!this.indexPath) { return; }
        // console.log(`[DEBUG saveIndex] STEP A: saveIndex method ENTERED.`);
        if (this.rootTrack) {
            try {
                const allTrackNames = this.getTracks().map(t => `(id: ${t.id.slice(-6)}, name: ${t.name})`);
                // console.log(`[CHRONEX DEBUG | saveIndex] ==> About to save index. Current tracks in memory: ${allTrackNames.join('; ')}`);
                const data = JSON.stringify(this.rootTrack, null, 4);
                // console.log(`[DEBUG saveIndex] STEP B: JSON stringified. Data length: ${data.length} characters.`);
                withChroniclesLock(path.dirname(this.indexPath), () => {
                    writeFileAtomic(this.indexPath!, data, 'utf8');
                });
                // console.log(`[DEBUG saveIndex] STEP C: File written to ${this.indexPath} successfully.`);
                this._onDidTracksChange.fire();
                // console.log(`[DEBUG saveIndex] STEP D: onDidTracksChange event fired.`);
            } catch (error: any) {
                console.error("[TrackService] CRITICAL: Failed to save .chronexed index!", error);
                vscode.window.showErrorMessage(`Failed to save track data. Please check the developer console for details. Error: ${error.message}`);
            }
        } else {
            console.warn(`[DEBUG saveIndex] STEP E: this.rootTrack is null. Nothing to save.`);
        }
        // console.log(`[DEBUG saveIndex] STEP F: saveIndex method EXITED.`);
    }

    public getRootTrack(): ITrack | null {
        return this.rootTrack;
    }

    public getWorkspaceRoot(): string {
        return this.workspaceRoot;
    }

    public getChroniclesDir(): string | null {
        return this.chroniclesDir;
    }

    public getTracksDir(): string | null {
        return this.tracksDir;
    }

    public initializeFromData(rootTrack: ITrack): void {
        this.rootTrack = rootTrack;
        this.activeTrackId = rootTrack.id;
        this.saveIndex();
    }

    public updateFileManifest(trackId: string, filePath: string, timestamp: number, eventType: 'create' | 'delete' | 'rename' | 'modify' | 'restore' = 'modify'): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.error(`[TrackService] Cannot update manifest: Track with ID ${trackId} not found.`);
            return;
        }

        const normalizedFilePath = normalizePath(filePath);
        const fileEntry = track.files.find(f => f.path === normalizedFilePath);

        if (fileEntry) {
            fileEntry.lastCommitTimestamp = timestamp;
            fileEntry.status = 'present';

            if (eventType !== 'create') {
                fileEntry.commitCount++;
            }

            if (eventType === 'restore') {
                this.addHistoryEvent(track, 'file_restore', { path: normalizedFilePath });
            }

        } else {
            this.addHistoryEvent(track, 'file_add', { path: normalizedFilePath });
            track.files.push({
                path: normalizedFilePath,
                status: 'present',
                firstCommitTimestamp: timestamp,
                lastCommitTimestamp: timestamp,
                commitCount: 1
            });
        }

        this.saveIndex();
    }

    public updateFileStatusInManifest(trackId: string, filePath: string, timestamp: number): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.error(`[TrackService] Cannot update manifest: Track not found.`);
            return;
        }
        const normalizedFilePath = normalizePath(filePath);
        const fileEntry = track.files.find(f => f.path === normalizedFilePath);

        if (fileEntry) {
            fileEntry.status = 'deleted';
            fileEntry.lastCommitTimestamp = timestamp;
        } else {
            track.files.push({
                path: normalizedFilePath,
                status: 'deleted',
                firstCommitTimestamp: timestamp,
                lastCommitTimestamp: timestamp,
                commitCount: 0
            });
        }
        this.addHistoryEvent(track, 'file_delete', { path: normalizedFilePath });
        this.saveIndex();
    }

    public updateFilesDeletedInManifest(trackId: string, filePaths: string[], timestamp: number): void {
        if (filePaths.length === 0) { return; }
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.error(`[TrackService] Cannot batch-update manifest: Track not found.`);
            return;
        }
        const byPath = new Map(track.files.map(f => [normalizePath(f.path), f]));
        for (const rawPath of filePaths) {
            const normalizedFilePath = normalizePath(rawPath);
            const fileEntry = byPath.get(normalizedFilePath);
            if (fileEntry) {
                fileEntry.status = 'deleted';
                fileEntry.lastCommitTimestamp = timestamp;
            } else {
                const entry = {
                    path: normalizedFilePath,
                    status: 'deleted' as const,
                    firstCommitTimestamp: timestamp,
                    lastCommitTimestamp: timestamp,
                    commitCount: 0
                };
                track.files.push(entry);
                byPath.set(normalizedFilePath, entry);
            }
            this.addHistoryEvent(track, 'file_delete', { path: normalizedFilePath });
        }
        this.saveIndex();
    }

    public purgeMatchingFilesFromManifest(predicate: (normalizedPath: string) => boolean): Set<string> {
        const purgedPaths = new Set<string>();
        if (!this.rootTrack) { return purgedPaths; }
        let changed = false;

        const visit = (track: ITrack) => {
            if (Array.isArray(track.files)) {
                const kept: typeof track.files = [];
                for (const f of track.files) {
                    const norm = normalizePath(f.path);
                    if (predicate(norm)) {
                        purgedPaths.add(norm);
                        changed = true;
                    } else {
                        kept.push(f);
                    }
                }
                track.files = kept;
            }
            if (Array.isArray(track.events)) {
                const prevLen = track.events.length;
                track.events = track.events.filter(ev => {
                    const p = ev?.details?.path;
                    const p2 = ev?.details?.newPath;
                    if (typeof p === 'string' && predicate(normalizePath(p))) {
                        return false;
                    }
                    if (typeof p2 === 'string' && predicate(normalizePath(p2))) {
                        return false;
                    }
                    return true;
                });
                if (track.events.length !== prevLen) {
                    changed = true;
                }
            }
            for (const child of track.tracks || []) {
                visit(child);
            }
        };

        visit(this.rootTrack);
        if (changed) {
            this.saveIndex();
        }
        return purgedPaths;
    }

    public getAllTrackedFilePathsWithStatus(): Array<{ path: string; hasPresent: boolean; hasDeleted: boolean }> {
        const map = new Map<string, { hasPresent: boolean; hasDeleted: boolean }>();
        if (!this.rootTrack) { return []; }
        const visit = (track: ITrack) => {
            for (const f of track.files || []) {
                const norm = normalizePath(f.path);
                let rec = map.get(norm);
                if (!rec) {
                    rec = { hasPresent: false, hasDeleted: false };
                    map.set(norm, rec);
                }
                if (f.status === 'deleted') { rec.hasDeleted = true; }
                else { rec.hasPresent = true; }
            }
            for (const child of track.tracks || []) {
                visit(child);
            }
        };
        visit(this.rootTrack);
        return Array.from(map.entries()).map(([p, st]) => ({ path: p, ...st }));
    }

    public untrackFile(trackId: string, filePath: string): boolean {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track || !track.files) { return false; }
        const normalizedFilePath = normalizePath(filePath);
        const idx = track.files.findIndex(f => normalizePath(f.path) === normalizedFilePath);
        if (idx !== -1) {
            track.files.splice(idx, 1);
            this.saveIndex();
            return true;
        }
        return false;
    }

    public findTrackById(node: ITrack | null, trackId: string): ITrack | null {
        if (!node) { return null; }
        if (node.id === trackId) { return node; }

        for (const child of node.tracks) {
            const found = this.findTrackById(child, trackId);
            if (found) { return found; }
        }
        return null;
    }

    public findParentTrackForId(parentNode: ITrack, childId: string): ITrack | null {
        for (const child of parentNode.tracks) {
            if (child.id === childId) { return parentNode; }
            const found = this.findParentTrackForId(child, childId);
            if (found) { return found; }
        }
        return null;
    }

    private findTrackByStatus(node: ITrack | null, status: 'active' | 'inactive' | 'archived' | 'merged'): ITrack | null {
        if (!node) { return null; }
        if (node.status === status) { return node; }
        for (const child of node.tracks) {
            const found = this.findTrackByStatus(child, status);
            if (found) { return found; }
        }
        return null;
    }

    private getAllTrackedFiles(): string[] {
        const filePaths = new Set<string>();
        const traverse = (node: ITrack) => {
            node.files.forEach(f => filePaths.add(f.path));
            node.tracks.forEach(traverse);
        };
        if (this.rootTrack) {
            traverse(this.rootTrack);
        }
        return Array.from(filePaths);
    }

    public getTracks(): ITrack[] {
        const allTracks: ITrack[] = [];
        const traverse = (node: ITrack) => {
            allTracks.push(node);
            node.tracks.forEach(traverse);
        };
        if (this.rootTrack) {
            traverse(this.rootTrack);
        }
        return allTracks;
    }

    private recordActivityStart(trackId: string): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) { return; }

        const lastPeriod = track.activityPeriods[track.activityPeriods.length - 1];
        if (lastPeriod && !lastPeriod.endTime) {
            lastPeriod.endTime = Date.now();
        }

        track.activityPeriods.push({
            startTime: Date.now()
        });
    }

    private recordActivityEnd(trackId: string): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) { return; }

        const lastPeriod = track.activityPeriods[track.activityPeriods.length - 1];
        if (lastPeriod && !lastPeriod.endTime) {
            lastPeriod.endTime = Date.now();
        }
    }

    public getActiveTrackId(): string | null {
        return this.activeTrackId;
    }

    public toggleChroniclesSortOrder(): void {
        if (!this.rootTrack) { return; }

        const currentOrder = this.getChroniclesSortOrder();
        this.rootTrack.chroniclesSortOrder = (currentOrder === 'name') ? 'date' : 'name';

        this.saveIndex();

        vscode.window.showInformationMessage(`Sort order changed to: ${this.rootTrack.chroniclesSortOrder}`);
    }

    public getIsSwitchingTrack(): boolean {
        return this.isSwitchingTrack;
    }

    private _updateAllTrackStatuses(track: ITrack, activeTrackId: string): void {
        if (track.id === activeTrackId) {
            track.status = 'active';
        } else {
            track.status = 'inactive';
        }

        if (track.tracks && track.tracks.length > 0) {
            for (const subTrack of track.tracks) {
                this._updateAllTrackStatuses(subTrack, activeTrackId);
            }
        }
    }

    private _getFinalFileStates(trackId: string): Map<string, 'present' | 'deleted' | 'renamed'> {
        const stateMap = new Map<string, 'present' | 'deleted' | 'renamed'>();
        const lineage = this.getTrackLineage(trackId);

        // console.log(`[TrackService._getFinalFileStates] Building state for lineage:`, lineage.map(t => t.name));

        for (const track of lineage) {
            if (track.files) {
                for (const file of track.files) {
                    stateMap.set(file.path, file.status as 'present' | 'deleted' | 'renamed');
                }
            }
        }

        // console.log(`[TrackService._getFinalFileStates] Final state map built:`, stateMap);
        return stateMap;
    }


    public async switchTrack(targetTrackId: string): Promise<void> {
        if (this.isSwitchingTrack) {
            vscode.window.showWarningMessage("Already switching tracks. Please wait.");
            return;
        }

        await this.chronicleService.waitForCommitCompletion();

        const currentActiveId = this.getActiveTrackId();
        if (currentActiveId === targetTrackId) {
            vscode.window.showInformationMessage("This track is already active.");
            return;
        }
        const targetTrack = this.findTrackById(this.rootTrack, targetTrackId);
        const currentTrack = currentActiveId ? this.findTrackById(this.rootTrack, currentActiveId) : null;
        if (!targetTrack || !currentTrack) {
            vscode.window.showErrorMessage("Error: Could not find current or target track.");
            return;
        }

        this.isSwitchingTrack = true;
        try {

            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Switching to track '${targetTrack.name}'...`,
                cancellable: false
            }, async (progress) => {
                progress.report({ message: `Saving pending changes in '${currentTrack.name}'...` });
                try {
                    // Save any dirty workspace editors first so unsaved buffers are committed
                    // on the current track and won't overwrite the target track on a later Ctrl+S.
                    for (const doc of vscode.workspace.textDocuments) {
                        if (doc.isDirty && doc.uri.scheme === 'file' && resolveSafeWorkspacePath(this.workspaceRoot, doc.uri.fsPath)) {
                            await doc.save();
                        }
                    }
                    await this.chronicleService.flushPendingCommitsForTrack(currentTrack.id);
                    await this.chronicleService.waitForCommitCompletion();
                    if (this.historyService.hasPendingCommits(currentTrack.id)) {
                        await this.historyService.finalizeAndSaveEpisode(currentTrack.id, false);
                    }
                    progress.report({ message: "Changes saved. Continuing switch..." });

                } catch (error: any) {
                    this.isSwitchingTrack = false;
                    throw new Error(`Failed to save pending changes: ${error.message}`);
                }

                progress.report({ message: "Finding common ancestor..." });
                const commonAncestorCommit = await this.historyService.findCommonAncestorCommit(currentTrack.id, targetTrack.id);

                if (!commonAncestorCommit) {
                    vscode.window.showErrorMessage("Could not find a common ancestor commit. Unable to switch tracks.");
                    this.isSwitchingTrack = false;
                    return;
                }
                const ancestorTimestamp = parseInt(commonAncestorCommit.split('-')[0], 10);

                progress.report({ message: `Calculating transition path (fast mode)...` });
                const rewindOps = await this.historyService.getInvertedOperationsForPeriod(currentTrack.id, ancestorTimestamp, Date.now());
                const forwardOps = await this.historyService.getOperationsForPeriod(targetTrack.id, ancestorTimestamp, Date.now());

                if (rewindOps.length > 0 || forwardOps.length > 0) {
                    // console.log(`[TrackService] Using FAST cache-based switch. Rewind ops: ${rewindOps.length}, Forward ops: ${forwardOps.length}`);
                    progress.report({ message: `Rewinding changes from '${currentTrack.name}'...` });
                    await this.applyOperations(rewindOps, progress);

                    progress.report({ message: `Applying changes for '${targetTrack.name}'...` });
                    await this.applyOperations(forwardOps, progress);
                } else {
                    // console.log(`[TrackService] Using FALLBACK commit-by-commit switch.`);

                    progress.report({ message: `Calculating transition paths (safe mode)...` });
                    const rewindPath = await this.historyService.getCommitPath(currentTrack.id, commonAncestorCommit);
                    const fastForwardPath = await this.historyService.getCommitPath(targetTrack.id, commonAncestorCommit);

                    progress.report({ message: `Rewinding changes from '${currentTrack.name}'...` });
                    for (const commit of rewindPath.slice().reverse()) {
                        const invertedCommitOps = await this.historyService.getInvertedChanges(commit);
                        await this.applyOperations(invertedCommitOps, progress);
                    }

                    progress.report({ message: `Applying changes for '${targetTrack.name}'...` });
                    for (const commit of fastForwardPath) {
                        const forwardCommitOps = this.historyService.getChanges(commit);
                        await this.applyOperations(forwardCommitOps, progress);
                    }
                }

                progress.report({ message: "Finalizing workspace state..." });

                const finalStateMap = this._getFinalFileStates(targetTrack.id);
                const allTrackedFiles = new Set(this.getAllTrackedFiles());

                const config = vscode.workspace.getConfiguration('chronex');
                const excludePatterns: string[] = config.get('exclude', []);
                excludePatterns.push('**/.chronicles/**');
                const excludeGlob = `{${excludePatterns.join(',')}}`;

                const currentFilesOnDisk = await vscode.workspace.findFiles('**/*', excludeGlob);
                const currentFilePathsOnDisk = new Set(currentFilesOnDisk.map(uri => normalizePath(path.relative(this.workspaceRoot, uri.fsPath))));

                const ioPromises: Promise<void>[] = [];
                // Capture pre-switch snapshot of files we are about to overwrite/delete so we can roll back on EBUSY/EPERM
                const rollbackSnapshots = new Map<string, { existed: boolean; content?: Buffer }>();
                const captureSnapshot = (absPath: string) => {
                    if (rollbackSnapshots.has(absPath)) { return; }
                    try {
                        if (fs.existsSync(absPath)) {
                            rollbackSnapshots.set(absPath, { existed: true, content: fs.readFileSync(absPath) });
                        } else {
                            rollbackSnapshots.set(absPath, { existed: false });
                        }
                    } catch {
                        // best-effort snapshot
                    }
                };

                for (const relativePath of allTrackedFiles) {
                    const targetStatus = finalStateMap.get(relativePath);
                    const isPhysicallyOnDisk = currentFilePathsOnDisk.has(relativePath);
                    const safeTarget = resolveSafeWorkspacePath(this.workspaceRoot, relativePath);
                    if (
                        !safeTarget || !safeTarget.relPath
                        || getProtectedControlPathReason(safeTarget.relPath, { blockIdeConfig: false })
                        || getProtectedControlPathReason(safeTarget.realRelPath, { blockIdeConfig: false })
                        || isSensitiveSecretPath(safeTarget.relPath)
                        || isSensitiveSecretPath(safeTarget.realRelPath)
                        || this.chronicleService.isExcluded(safeTarget.relPath)
                    ) {
                        console.warn(`[TrackService] Skipping unsafe, protected, or excluded secret path during switchTrack: ${relativePath}`);
                        continue;
                    }
                    const fileUri = vscode.Uri.file(safeTarget.absPath);

                    if (targetStatus === 'present') {
                        const content = await this.historyService.reconstructFileState(targetTrackId, relativePath);
                        if (content !== null) {
                            captureSnapshot(safeTarget.absPath);
                            ioPromises.push(new Promise(async (resolve, reject) => {
                                try {
                                    await fs.promises.mkdir(path.dirname(fileUri.fsPath), { recursive: true });
                                    await vscode.workspace.fs.writeFile(fileUri, Buffer.from(content, 'utf8'));
                                    resolve();
                                } catch (e) {
                                    reject(e);
                                }
                            }));
                        }
                    } else {
                        if (isPhysicallyOnDisk) {
                            const fileCommits = this.historyService.getCommitsForFileInTrackAfter(currentTrack.id, relativePath, 0);

                            let wasCreatedInCurrentTrack = false;
                            if (fileCommits.length > 0) {
                                const firstCommit = fileCommits.sort((a, b) => a[0] - b[0])[0];
                                const change = firstCommit[2][0];
                                if (change && change[0] === 'MODIFY' && change.length >= 5) {
                                    const chunkNum = change[2];
                                    const offset = change[3];
                                    const length = change[4];
                                    if (chunkNum === 1 && offset === 0 && length === 5) {
                                        wasCreatedInCurrentTrack = true;
                                    }
                                } else if (change && change[0] === 'CREATE') {
                                    wasCreatedInCurrentTrack = true;
                                }
                            }

                            if (wasCreatedInCurrentTrack) {
                                captureSnapshot(safeTarget.absPath);
                                ioPromises.push(new Promise(async (resolve, reject) => {
                                    try {
                                        await vscode.workspace.fs.delete(fileUri, { useTrash: false });
                                        resolve();
                                    } catch (e) {
                                        reject(e);
                                    }
                                }));
                            }
                        }
                    }
                }

                try {
                    await Promise.all(ioPromises);
                } catch (ioErr) {
                    // Roll back any partially written/deleted files so workspace does not stay half-switched
                    for (const [absPath, snap] of rollbackSnapshots.entries()) {
                        try {
                            if (snap.existed && snap.content !== undefined) {
                                await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
                                await fs.promises.writeFile(absPath, snap.content);
                            } else if (!snap.existed && fs.existsSync(absPath)) {
                                await fs.promises.unlink(absPath);
                            }
                        } catch {
                            // best-effort rollback
                        }
                    }
                    throw ioErr;
                }
            });

            this.recordActivityEnd(currentTrack.id);
            this.recordActivityStart(targetTrack.id);
            this.activeTrackId = targetTrack.id;
            if (this.rootTrack) {
                this._updateAllTrackStatuses(this.rootTrack, this.activeTrackId);
            }
            this.saveIndex();
            vscode.commands.executeCommand('setContext', 'chronex.activeTrackId', this.activeTrackId);
            this.chronicleService.clearFileStateCache();
            vscode.window.showInformationMessage(vscode.l10n.t('Switched to track: {0}', targetTrack.name));

        } catch (error: any) {
            vscode.window.showErrorMessage(`Failed to switch tracks: ${error.message}`);
            console.error(error);
        } finally {
            this.isSwitchingTrack = false;
        }
    }

    private async applyOperations(operations: IOperation[], progress: vscode.Progress<{ message?: string; increment?: number }>): Promise<void> {
        for (const op of operations) {
            const safeOp = resolveSafeWorkspacePath(this.workspaceRoot, op.path);
            if (
                !safeOp || !safeOp.relPath
                || getProtectedControlPathReason(safeOp.relPath, { blockIdeConfig: false })
                || getProtectedControlPathReason(safeOp.realRelPath, { blockIdeConfig: false })
                || isSensitiveSecretPath(safeOp.relPath)
                || isSensitiveSecretPath(safeOp.realRelPath)
                || this.chronicleService.isExcluded(safeOp.relPath)
            ) {
                console.warn(`[Chronex] Blocked unsafe, protected, or excluded secret operation path: ${op.path}`);
                continue;
            }
            const fullPathUri = vscode.Uri.file(safeOp.absPath);
            progress.report({ message: `${op.type}: ${path.basename(op.path)}` });

            try {
                switch (op.type) {
                    case 'create':
                    case 'restore':
                        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(fullPathUri.fsPath)));
                        await vscode.workspace.fs.writeFile(fullPathUri, Buffer.from(op.content || '', 'utf8'));
                        break;

                    case 'delete':
                        try {
                            const st = await vscode.workspace.fs.stat(fullPathUri);
                            if (st.type === vscode.FileType.Directory) {
                                console.warn(`[Chronex] Refused to recursively delete directory in track operation: ${safeOp.relPath}`);
                                break;
                            }
                            await vscode.workspace.fs.delete(fullPathUri, { recursive: false });
                        } catch (e) {
                            // ignore if file doesn't exist
                        }
                        break;

                    case 'patch':
                        let oldContent = '';
                        try {
                            await vscode.workspace.fs.stat(fullPathUri);
                            const fileContentUint8Array = await vscode.workspace.fs.readFile(fullPathUri);
                            oldContent = Buffer.from(fileContentUint8Array).toString('utf8');
                        } catch (e) {
                            // File might not exist; treat oldContent as empty
                        }

                        const patchLines = (op.content || '').split('\n');
                        const newContent = CdiffService.applyPatch(oldContent, patchLines);

                        if (newContent !== null) {
                            await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(fullPathUri.fsPath)));
                            await vscode.workspace.fs.writeFile(fullPathUri, Buffer.from(newContent, 'utf8'));
                        } else {
                            console.warn(`[Chronex] Failed to apply cdiff patch for ${op.path}.`);
                        }
                        break;
                    case 'rename':
                        if (op.content) {
                            const safeRenameTarget = resolveSafeWorkspacePath(this.workspaceRoot, op.content);
                            if (
                                !safeRenameTarget || !safeRenameTarget.relPath
                                || getProtectedControlPathReason(safeRenameTarget.relPath, { blockIdeConfig: false })
                                || getProtectedControlPathReason(safeRenameTarget.realRelPath, { blockIdeConfig: false })
                                || isSensitiveSecretPath(safeRenameTarget.relPath)
                                || isSensitiveSecretPath(safeRenameTarget.realRelPath)
                                || this.chronicleService.isExcluded(safeRenameTarget.relPath)
                            ) {
                                console.warn(`[Chronex] Blocked unsafe, protected, or excluded secret RENAME target path: ${op.content}`);
                                break;
                            }
                            const newFullPathUri = vscode.Uri.file(safeRenameTarget.absPath);
                            try {
                                await vscode.workspace.fs.stat(fullPathUri);
                                await vscode.workspace.fs.rename(fullPathUri, newFullPathUri, { overwrite: true });
                            } catch (e) {
                                console.warn(`[Chronex] Failed to apply RENAME for ${op.path}:`, e);
                            }
                        }
                        break;
                }
            } catch (error: any) {
                console.error(`[Chronex] Failed to apply operation ${op.type} on ${op.path}:`, error);
            }
        }
    }

    public async getFileContentInTrack(trackId: string, relativePath: string): Promise<string | null> {

        const content = await this.historyService.reconstructFileState(trackId, relativePath);

        if (content === null) {
            const lineage = this.getTrackLineage(trackId);
            if (lineage.length === 0) {
                return null;
            }

            let fileEntry: ITrackFile | undefined = undefined;
            const normalizedPath = normalizePath(relativePath);

            for (let i = lineage.length - 1; i >= 0; i--) {
                const currentTrack = lineage[i];
                const entryInThisTrack = currentTrack.files.find(f => f.path === normalizedPath);
                if (entryInThisTrack) {
                    fileEntry = entryInThisTrack;
                    break;
                }
            }
            if (fileEntry && fileEntry.status === 'deleted') {
                const deleteTimestamp = fileEntry.lastCommitTimestamp;
                const contentBeforeDelete = await this.historyService.reconstructFileAtTime(trackId, normalizedPath, deleteTimestamp - 1);
                return contentBeforeDelete;
            }
            return null;
        }
        return content;
    }

    public updateFileStatusToPresent(trackId: string, filePath: string, timestamp: number): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.error(`[TrackService] Cannot update manifest: Track not found.`);
            return;
        }

        const fileEntry = track.files.find(f => f.path === filePath);

        if (fileEntry) {
            fileEntry.status = 'present';
            fileEntry.lastCommitTimestamp = timestamp;
            this.addHistoryEvent(track, 'file_restore', { path: filePath });
        } else {
            console.warn(`[TrackService] File entry not found for restore: ${filePath}. Creating new entry.`);
            this.updateFileManifest(trackId, filePath, timestamp, 'create');
        }
        this.saveIndex();
    }

    public async openFileInReadOnlyMode(trackId: string, relativePath: string): Promise<void> {
        const content = await this.getFileContentInTrack(trackId, relativePath);
        if (content === null) {
            vscode.window.showWarningMessage(`File '${relativePath}' has no history in this track.`);
            return;
        }

        const track = this.findTrackById(this.rootTrack, trackId);
        const trackName = track ? track.name : 'Unknown Track';
        const language = getLanguageFromFile(relativePath);
        const document = await vscode.workspace.openTextDocument({
            content: content,
            language: language
        });

        await vscode.window.showTextDocument(document, { preview: true });
        vscode.window.showInformationMessage(
            `Viewing '${relativePath}' from track '${trackName}' in read-only mode.`
        );
    }

    private countTracksInMemory(node: ITrack | null): number {
        if (!node) {
            return 0;
        }
        let count = 1;
        for (const child of node.tracks) {
            count += this.countTracksInMemory(child);
        }
        return count;
    }

    public async createTrack(focusedFileUri?: vscode.Uri, customTrackName?: string): Promise<ITrack | null> {
        if (!this.tracksDir) { return null; }
        const currentActiveId = this.getActiveTrackId();
        if (!currentActiveId) {
            vscode.window.showErrorMessage('Cannot start a new track: No track is currently active.');
            return null;
        }
        const parentTrack = this.findTrackById(this.rootTrack, currentActiveId);
        if (!parentTrack) {
            vscode.window.showErrorMessage('Error: Could not find the active parent track.');
            return null;
        }

        // console.log("parentTrack.id", parentTrack.id);
        // console.log("parentTrack.name", parentTrack.name);

        await this.chronicleService.flushPendingCommitsForTrack(parentTrack.id);
        await this.chronicleService.waitForCommitCompletion();

        // console.log(`[CHRONEX DEBUG | createTrack] ==> flushPendingCommitsForTrack COMPLETED.`);

        await this.historyService.finalizeAndSaveEpisode(parentTrack.id);

        // console.log(`[CHRONEX DEBUG | createTrack] ==> finalizeAndSaveEpisode COMPLETED.`);

        const allCommits = this.historyService.getAllCommits();

        // console.log(`[CHRONEX DEBUG | createTrack] ==> historyService.getAllCommits() returned ${allCommits.length} total commits.`);

        const parentCommits = allCommits.filter(commit => commit && commit[1] === parentTrack.id);

        // console.log(`[CHRONEX DEBUG | createTrack] ==> Filtering for parentTrack.id "${parentTrack.id}" found ${parentCommits.length} commits.`);

        if (parentCommits.length === 0) {
            console.error(`[CHRONEX DEBUG | createTrack] ==> CRITICAL: No commits found for parent track. Aborting track creation.`);
            vscode.window.showErrorMessage('Cannot track: Parent track has no history yet. Make a change and save a file first.');
            return null;
        }
        parentCommits.sort((a, b) => b[0] - a[0]);
        const latestCommit = parentCommits[0];
        // console.log(`[CHRONEX DEBUG | createTrack] ==> Latest commit in parent has timestamp: ${latestCommit[0]}`);

        const firstChange = latestCommit[2][0];
        let parentCommitId: string;
        if (firstChange && firstChange[0] === 'MODIFY') {
            parentCommitId = `${latestCommit[0]}-${firstChange[2]}`;
        } else {
            parentCommitId = `${latestCommit[0]}`;
        }
        // console.log(`[CHRONEX DEBUG | createTrack] ==> Calculated parentCommitId for new track: ${parentCommitId}`);

        const newTrackName = customTrackName || await vscode.window.showInputBox({
            prompt: `Enter a name for the new track (tracking from '${parentTrack.name}')`,
            value: 'New-Feature',
        });
        if (!newTrackName) { return null; }

        await new Promise(resolve => setTimeout(resolve, 1000));

        const totalTracks = this.countTracksInMemory(this.rootTrack);
        const newTrack: ITrack = {
            id: `${Date.now()}-${randomUUID().substring(0, 6)}`,
            parentId: parentTrack.id,
            name: newTrackName,
            createdAt: Date.now(),
            color: ITrackColors[totalTracks % ITrackColors.length],
            status: 'active',
            type: 'historical',
            trackCommitId: parentCommitId,
            tracks: [],
            checkpoints: [],
            events: [],
            files: [],
            activityPeriods: [{
                startTime: Date.now()
            }]
        };

        parentTrack.tracks.push(newTrack);
        const childNames = parentTrack.tracks.map(t => t.name).join(', ');
        // console.log(`[CHRONEX DEBUG | createTrack] ==> Pushed new track '${newTrack.name}' to parent '${parentTrack.name}'. Children now: [${childNames}]`);

        const trackBaseDir = path.join(this.tracksDir, newTrack.id);
        fs.mkdirSync(trackBaseDir, { recursive: true });

        this.historyService.checkForCacheCreation(parentTrack.id, true).catch(err => {
            console.error(`[TrackService] Background cache generation failed for track ${parentTrack.id} after branching.`, err);
        });

        this.recordActivityEnd(parentTrack.id);
        parentTrack.status = 'inactive';
        this.activeTrackId = newTrack.id;

        if (focusedFileUri) {
            try {
                const document = await vscode.workspace.openTextDocument(focusedFileUri);
                await vscode.window.showTextDocument(document);
            } catch (error: any) {
                vscode.window.showErrorMessage(`Failed to focus on file: ${error.message}`);
            }
        }
        this.saveIndex();
        vscode.window.showInformationMessage(vscode.l10n.t("Track '{0}' created and is now active.", newTrackName));
        return newTrack;
    }

    public async createTrackFromHistory(parentTrackId: string, commitId: string, relativePath?: string): Promise<void> {
        while (this.chronicleService.isCurrentlyCommitting()) {
            // console.log(`[DEBUG createTrack] Waiting for pending commit operations to complete...`);
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        // console.log(`[DEBUG createTrack] All pending commits completed. Proceeding with track creation.`);

        const parentTrack = this.findTrackById(this.rootTrack, parentTrackId);
        if (!parentTrack) {
            vscode.window.showErrorMessage(`Error: Could not find parent track with ID ${parentTrackId}.`);
            return;
        }

        await this.historyService.finalizeAndSaveEpisode(parentTrack.id);

        const branchTimestamp = parseInt(commitId.split('-')[0], 10);

        const episodesIndex = this.historyService.getEpisodesIndex();
        const parentTrackMetadata = episodesIndex[parentTrack.id];
        const targetEpisode = parentTrackMetadata?.episodes.find(ep =>
            branchTimestamp > ep.startTime && branchTimestamp < ep.endTime
        );

        const defaultName = relativePath ? `history-${path.basename(relativePath)}-${commitId.substring(0, 7)}` : `history-from-${commitId.substring(0, 7)}`;
        const newTrackName = await vscode.window.showInputBox({ prompt: `Enter a name for the new historical track`, value: defaultName });
        if (!newTrackName) { return; }

        const totalTracks = this.countTracksInMemory(this.rootTrack);
        const newTrack: ITrack = {
            id: `${Date.now()}-${randomUUID().substring(0, 6)}`,
            parentId: parentTrack.id,
            name: newTrackName,
            createdAt: branchTimestamp,
            color: ITrackColors[totalTracks % ITrackColors.length],
            status: 'inactive', type: 'historical', trackCommitId: commitId,
            tracks: [], checkpoints: [], events: [], files: [], activityPeriods: []
        };

        if (targetEpisode) {
            // console.log(`[TrackService] Branching inside an existing episode ${targetEpisode.episodeId}. Splitting is required.`);
            await this.historyService.splitEpisodeAndInsertTrack(parentTrack, targetEpisode.episodeId, newTrack, branchTimestamp);
        } else {
            // console.log(`[TrackService] Branching between episodes. No split needed.`);
            parentTrack.tracks.push(newTrack);
            parentTrack.tracks.sort((a, b) => a.createdAt - b.createdAt);
            await this.historyService.checkForCacheCreation(parentTrack.id, true);
        }

        this.saveIndex();
        vscode.window.showInformationMessage(`Historical track '${newTrackName}' created.`);
    }

    public async createTrackFromTimestamp(parentTrackId: string, timestamp: number): Promise<void> {
        while (this.chronicleService.isCurrentlyCommitting()) {
            // console.log(`[DEBUG createTrack] Waiting for pending commit operations to complete...`);
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        // console.log(`[DEBUG createTrack] All pending commits completed. Proceeding with track creation.`);
        if (!this.historyService) {
            vscode.window.showErrorMessage('HistoryService is not available.');
            return;
        }

        await this.historyService.finalizeAndSaveEpisode(parentTrackId);

        const commitId = await this.historyService.findLatestCommitIdInLineageBeforeTime(parentTrackId, timestamp);

        if (commitId) {
            await this.createTrackFromHistory(parentTrackId, commitId);
        } else {
            vscode.window.showWarningMessage('Could not find any history at or before the selected time to create a track from.');
        }
    }

    public async createTrackFromCheckpoint(checkpointId: string): Promise<void> {
        const checkpoint = this.getCheckpoints().find(c => c.id === checkpointId);

        if (!checkpoint) {
            vscode.window.showErrorMessage("Error: Could not find the specified checkpoint.");
            return;
        }

        const parentTrack = this.findTrackById(this.rootTrack, checkpoint.trackId);
        if (!parentTrack) {
            vscode.window.showErrorMessage("Error: Could not find the parent track for the checkpoint.");
            return;
        }

        await this.createTrackFromHistory(parentTrack.id, checkpoint.targetCommitId);
    }


    public async cloneTrack(sourceTrackId: string): Promise<void> {
        if (!this.tracksDir) { return; }
        const sourceTrack = this.findTrackById(this.rootTrack, sourceTrackId);
        if (!sourceTrack) {
            vscode.window.showErrorMessage(`Error: Could not find source track with ID ${sourceTrackId}.`);
            return;
        }

        await this.historyService.finalizeAndSaveEpisode(sourceTrack.id);

        const lastCommitId = this.chronicleService.getLatestCommitId(sourceTrack.id);
        const firstCommitId = this.chronicleService.getFirstCommitId(sourceTrack.id);

        const trackPoint = sourceTrack.trackCommitId;

        if (!firstCommitId && !lastCommitId && !trackPoint) {
            vscode.window.showErrorMessage(`Track '${sourceTrack.name}' has no history and cannot be cloned.`);
            return;
        }

        const cloneMode = await vscode.window.showQuickPick(
            [
                {
                    label: 'Clone from current state',
                    description: `Track from the latest commit`,
                    commitId: lastCommitId || trackPoint
                },
                {
                    label: 'Clone from initial state',
                    description: `Track from the very first commit`,
                    commitId: firstCommitId || trackPoint
                }
            ],
            {
                placeHolder: 'Select the cloning point for the new track',
                title: `Clone Track: ${sourceTrack.name}`
            }
        );

        if (!cloneMode || !cloneMode.commitId) { return; }
        const trackCommitId = cloneMode.commitId;

        const newTrackName = await vscode.window.showInputBox({
            prompt: 'Enter a name for the new cloned track',
            value: `clone-of-${sourceTrack.name}`,
            validateInput: value => {
                if (!value?.trim()) { return 'Name cannot be empty.'; }
                return null;
            }
        });

        if (!newTrackName) { return; }

        const totalTracks = this.countTracksInMemory(this.rootTrack);
        const newTrack: ITrack = {
            id: `${Date.now()}-${randomUUID().substring(0, 6)}`,
            parentId: sourceTrack.id,
            name: newTrackName.trim(),
            createdAt: Date.now(),
            color: ITrackColors[totalTracks % ITrackColors.length],
            status: 'inactive',
            type: 'historical',
            trackCommitId: trackCommitId,
            tracks: [],
            checkpoints: [],
            events: [],
            files: [],
            activityPeriods: []
        };
        this.addHistoryEvent(newTrack, 'track_clone', {
            sourceTrackId: sourceTrack.id,
            sourceTrackName: sourceTrack.name
        });

        if (!sourceTrack.tracks) {
            sourceTrack.tracks = [];
        }
        sourceTrack.tracks.push(newTrack);

        this.historyService.checkForCacheCreation(sourceTrack.id, true).catch(err => {
            console.error(`[TrackService] Background cache generation failed for track ${sourceTrack.id} after cloning.`, err);
        });

        const trackBaseDir = path.join(this.tracksDir, newTrack.id);
        if (!fs.existsSync(trackBaseDir)) {
            fs.mkdirSync(trackBaseDir, { recursive: true });
        }

        this.saveIndex();

        vscode.window.showInformationMessage(`Track '${newTrack.name}' was successfully created.`);
        this._onDidTracksChange.fire();
    }


    public async createCheckpoint(customName?: string, customComment?: string): Promise<ICheckpoint | null> {
        if (!this.attachmentsDir) { return null; }
        if (!this.activeTrackId) {
            vscode.window.showErrorMessage("Cannot create checkpoint: No track is currently active.");
            return null;
        }

        const activeTrack = this.findTrackById(this.rootTrack, this.activeTrackId);
        if (!activeTrack) {
            vscode.window.showErrorMessage("Error: Could not find the active track data.");
            return null;
        }

        const latestCommitId = this.chronicleService.getLatestCommitId(activeTrack.id);
        if (!latestCommitId) {
            vscode.window.showErrorMessage("Cannot create checkpoint: The active track has no history yet.");
            return null;
        }

        const name = customName || await vscode.window.showInputBox({ prompt: `Enter a name for the checkpoint in track '${activeTrack.name}'` });
        if (!name) { return null; }

        const comment = customComment !== undefined ? customComment : (await vscode.window.showInputBox({ prompt: "Enter a comment (optional)" }) || "");

        const newCheckpoint: ICheckpoint = {
            id: `${Date.now()}-${randomUUID().substring(0, 6)}`,
            targetCommitId: latestCommitId,
            trackId: this.activeTrackId,
            name: name,
            comment: comment || "",
            createdAt: Date.now(),
            attachments: []
        };

        if (!customName) {
            const attachFiles = await vscode.window.showQuickPick(["Yes", "No"], {
                title: "Attach files to this checkpoint?"
            });

            if (attachFiles === "Yes") {
            const uris = await vscode.window.showOpenDialog({ canSelectMany: true, title: "Select files to attach" });
            if (uris) {
                const checkpointAttachmentsDir = path.join(this.attachmentsDir, newCheckpoint.id);
                fs.mkdirSync(checkpointAttachmentsDir, { recursive: true });

                for (const uri of uris) {
                    const fileName = path.basename(uri.fsPath);
                    const destPath = path.join(checkpointAttachmentsDir, fileName);
                    fs.copyFileSync(uri.fsPath, destPath);
                    newCheckpoint.attachments.push({
                        originalPath: uri.fsPath,
                        storedFile: fileName
                    });
                }
            }
        }

        }

        activeTrack.checkpoints.push(newCheckpoint);
        activeTrack.checkpoints.sort((a, b) => b.createdAt - a.createdAt);
        this.saveIndex();
        vscode.window.showInformationMessage(vscode.l10n.t("Checkpoint '{0}' created in track '{1}'.", name, activeTrack.name));
        return newCheckpoint;
    }

    public async renameCheckpoint(checkpointId: string): Promise<void> {
        const allCheckpoints = this.getCheckpoints();
        const checkpointToRename = allCheckpoints.find(c => c.id === checkpointId);

        if (!checkpointToRename) {
            vscode.window.showErrorMessage("Checkpoint not found.");
            return;
        }
        const parentTrack = this.findTrackById(this.rootTrack, checkpointToRename.trackId);

        if (!parentTrack) {
            vscode.window.showErrorMessage("Could not find parent track for the checkpoint.");
            return;
        }
        const newName = await vscode.window.showInputBox({
            prompt: `Enter a new name for the checkpoint "${checkpointToRename.name}"`,
            value: checkpointToRename.name
        });

        if (newName && newName !== checkpointToRename.name) {
            checkpointToRename.name = newName;
            this.saveIndex();
            vscode.window.showInformationMessage(`Checkpoint renamed to '${newName}'.`);
        }
    }
    public getCheckpoints(): ICheckpoint[] {
        this.loadIndex();

        const allCheckpoints: ICheckpoint[] = [];
        const traverse = (node: ITrack) => {
            allCheckpoints.push(...node.checkpoints);
            node.tracks.forEach(traverse);
        };
        if (this.rootTrack) {
            traverse(this.rootTrack);
        }
        return allCheckpoints;
    }

    public getTrackLineage(trackId: string): ITrack[] {
        const lineage: ITrack[] = [];
        let current = this.findTrackById(this.rootTrack, trackId);
        while (current) {
            lineage.unshift(current);
            if (current.parentId) {
                current = this.findTrackById(this.rootTrack, current.parentId);
            } else {
                current = null;
            }
        }
        return lineage;
    }

    public async renameTrack(trackId: string): Promise<void> {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            vscode.window.showErrorMessage("Track not found.");
            return;
        }

        const newName = await vscode.window.showInputBox({
            prompt: "Enter a new name for the track",
            value: track.name
        });

        if (newName && newName !== track.name) {
            this.addHistoryEvent(track, 'track_rename', { newName: newName });
            track.name = newName;
            this.saveIndex();
            vscode.window.showInformationMessage(`Track renamed to '${newName}'.`);
        }
    }

    public async archiveTrack(trackId: string): Promise<void> {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            vscode.window.showErrorMessage("Track not found.");
            return;
        }

        if (track.name === 'main') {
            vscode.window.showErrorMessage("The 'main' track cannot be archived.");
            return;
        }
        if (this.isDescendantOfActive(track, this.getActiveTrackId())) {
            vscode.window.showErrorMessage("Cannot archive the active track or its ancestors.");
            return;
        }

        const children = this.getAllDescendants(track);
        let archiveChoice: 'only-this' | 'all-children' | undefined;

        if (children.length > 0) {
            const choice = await vscode.window.showWarningMessage(
                `The track "${track.name}" has ${children.length} descendant(s). How should they be handled?`,
                { modal: true },
                "Archive Only This Track",
                "Archive This Track and All Children"
            );

            if (!choice) { return; }
            archiveChoice = (choice === "Archive Only This Track") ? 'only-this' : 'all-children';
        }

        track.status = 'archived';
        if (track.isMainstream) {
            track.isMainstream = false;
            const parent = track.parentId ? this.findTrackById(this.rootTrack, track.parentId) : this.rootTrack;
            if (parent) {
                parent.isMainstream = true;
            }
        }

        if (archiveChoice === 'all-children') {
            children.forEach(child => {
                this.addHistoryEvent(child, 'track_archive');
                child.status = 'archived';
                if (child.isMainstream) {
                    child.isMainstream = false;
                    const parent = track.parentId ? this.findTrackById(this.rootTrack, track.parentId) : this.rootTrack;
                    if (parent) {
                        parent.isMainstream = true;
                    }
                }
            });
        }

        this.saveIndex();
        vscode.window.showInformationMessage(`Track '${track.name}' has been archived.`);
        this._onDidTracksChange.fire();
    }

    public async restoreTrack(trackId: string): Promise<void> {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track || track.status !== 'archived') {
            vscode.window.showErrorMessage("Archived track not found.");
            return;
        }

        const children = this.getAllDescendants(track).filter(t => t.status === 'archived');
        let restoreChoice: 'only-this' | 'all-children' | undefined;

        if (children.length > 0) {
            const choice = await vscode.window.showInformationMessage(
                `The restored track "${track.name}" has ${children.length} archived descendant(s). Do you want to restore them as well?`,
                { modal: true },
                "Restore Only This Track",
                "Restore This Track and All Children"
            );
            if (!choice) { return; }
            restoreChoice = (choice === "Restore Only This Track") ? 'only-this' : 'all-children';
        }

        track.status = 'inactive';

        if (restoreChoice === 'all-children') {
            children.forEach(child => {
                this.addHistoryEvent(child, 'track_restore');
                child.status = 'inactive';
            });
        }

        this.saveIndex();
        vscode.window.showInformationMessage(`Track '${track.name}' has been restored.`);
        this._onDidTracksChange.fire();
    }

    private getAllDescendants(track: ITrack): ITrack[] {
        let descendants: ITrack[] = [];
        for (const child of track.tracks) {
            descendants.push(child);
            descendants = descendants.concat(this.getAllDescendants(child));
        }
        return descendants;
    }

    private isDescendantOfActive(track: ITrack, activeTrackId: string | null): boolean {
        if (!activeTrackId) {
            return false;
        }
        if (track.id === activeTrackId) {
            return true;
        }

        const activeTrack = this.findTrackById(this.rootTrack, activeTrackId);
        if (!activeTrack || !activeTrack.parentId) {
            return false;
        }

        let currentParentId: string | null = activeTrack.parentId;
        while (currentParentId) {
            if (currentParentId === track.id) {
                return true;
            }

            const parentTrack = this.findTrackById(this.rootTrack, currentParentId);
            currentParentId = parentTrack ? parentTrack.parentId : null;
        }

        return false;
    }

    public async updateCheckpointTimestamp(checkpointId: string, newTimestamp: number): Promise<void> {
        const checkpoint = this.getCheckpoints().find(c => c.id === checkpointId);

        if (!checkpoint) {
            vscode.window.showErrorMessage(`[TrackService] Could not find checkpoint with ID ${checkpointId} to update.`);
            return;
        }

        checkpoint.createdAt = newTimestamp;
        this.saveIndex();

        // console.log(`[TrackService] Updated timestamp for checkpoint '${checkpoint.name}'.`);
    }

    public async updateCheckpointDetails(checkpointId: string, newName: string, newComment: string): Promise<void> {
        const checkpoint = this.getCheckpoints().find(c => c.id === checkpointId);

        if (!checkpoint) {
            vscode.window.showErrorMessage(`Checkpoint not found for update.`);
            return;
        }

        checkpoint.name = newName;
        checkpoint.comment = newComment;
        this.saveIndex();

        // console.log(`[TrackService] Checkpoint '${checkpointId}' updated.`);
    }

    public async restoreTrackToCheckpoint(checkpointId: string): Promise<void> {
        const checkpoint = this.getCheckpoints().find(c => c.id === checkpointId);
        if (!checkpoint) {
            vscode.window.showErrorMessage("Checkpoint not found.");
            return;
        }

        const track = this.findTrackById(this.rootTrack, checkpoint.trackId);
        if (!track) {
            vscode.window.showErrorMessage("Parent track not found.");
            return;
        }

        if (this.activeTrackId !== track.id) {
            vscode.window.showErrorMessage(`Please switch to track '${track.name}' before restoring its checkpoint.`);
            return;
        }

        const confirm = await vscode.window.showWarningMessage(
            `Are you sure you want to restore workspace to checkpoint '${checkpoint.name}'? Current unsaved changes will be overwritten.`,
            { modal: true },
            "Restore"
        );

        if (confirm !== "Restore") { return; }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Restoring to checkpoint '${checkpoint.name}'...`,
            cancellable: false
        }, async (progress) => {            
            const checkpointTimestamp = parseInt(checkpoint.targetCommitId.split('-')[0], 10);
            const filesToRestore = new Set<string>();
            const contentCache = new Map<string, string>();

            for (const file of track.files) {
                const content = await this.historyService.reconstructFileAtTime(
                    track.id, 
                    file.path, 
                    checkpointTimestamp
                );

                if (content !== null) {
                    filesToRestore.add(normalizePath(file.path));
                    contentCache.set(normalizePath(file.path), content);
                }
            }

            const filesToDelete: string[] = [];
            const currentTrackFiles = track.files.filter(f => f.status === 'present').map(f => normalizePath(f.path));
            
            for (const currentPath of currentTrackFiles) {
                if (!filesToRestore.has(currentPath)) {
                    filesToDelete.push(currentPath);
                }
            }

            if (filesToDelete.length > 0) {
                const deleteConfirm = await vscode.window.showWarningMessage(
                    `Found ${filesToDelete.length} files that exist now but were not present at the checkpoint. Delete them to match the checkpoint state exactly?`,
                    { modal: true, detail: filesToDelete.slice(0, 5).join('\n') + (filesToDelete.length > 5 ? '\n...' : '') },
                    "Yes, Delete",
                    "No, Keep"
                );

                if (deleteConfirm === "Yes, Delete") {
                    for (const delPath of filesToDelete) {
                        const safeDel = resolveSafeWorkspacePath(this.workspaceRoot, delPath);
                        if (
                            !safeDel || !safeDel.relPath
                            || getProtectedControlPathReason(safeDel.relPath, { blockIdeConfig: false })
                            || getProtectedControlPathReason(safeDel.realRelPath, { blockIdeConfig: false })
                            || isSensitiveSecretPath(safeDel.relPath)
                            || isSensitiveSecretPath(safeDel.realRelPath)
                            || this.chronicleService.isExcluded(safeDel.relPath)
                        ) {
                            console.warn(`[TrackService] Skipping unsafe, protected, or excluded secret checkpoint delete path: ${delPath}`);
                            continue;
                        }
                        const fullPath = safeDel.absPath;
                        if (fs.existsSync(fullPath)) {
                            await this.chronicleService.handleFileDelete(vscode.Uri.file(fullPath));
                            await vscode.workspace.fs.delete(vscode.Uri.file(fullPath));
                        }
                    }
                }
            }

            for (const [relativePath, content] of contentCache.entries()) {
                const safeRestore = resolveSafeWorkspacePath(this.workspaceRoot, relativePath);
                if (
                    !safeRestore || !safeRestore.relPath
                    || getProtectedControlPathReason(safeRestore.relPath, { blockIdeConfig: false })
                    || getProtectedControlPathReason(safeRestore.realRelPath, { blockIdeConfig: false })
                    || isSensitiveSecretPath(safeRestore.relPath)
                    || isSensitiveSecretPath(safeRestore.realRelPath)
                    || this.chronicleService.isExcluded(safeRestore.relPath)
                ) {
                    console.warn(`[TrackService] Skipping unsafe, protected, or excluded secret checkpoint restore path: ${relativePath}`);
                    continue;
                }
                progress.report({ message: `Restoring ${relativePath}...` });
                const fullPath = safeRestore.absPath;
                await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
                await vscode.workspace.fs.writeFile(vscode.Uri.file(fullPath), Buffer.from(content, 'utf8'));

            }
        });

        vscode.window.showInformationMessage(`Workspace restored to checkpoint '${checkpoint.name}'.`);
    }

    public async deleteCheckpoint(checkpointId: string): Promise<void> {
        const checkpointToDelete = this.getCheckpoints().find(c => c.id === checkpointId);
        if (!checkpointToDelete) {
            vscode.window.showErrorMessage("Checkpoint not found for deletion.");
            return;
        }

        const parentTrack = this.findTrackById(this.rootTrack, checkpointToDelete.trackId);
        if (!parentTrack) {
            vscode.window.showErrorMessage("Could not find parent track for the checkpoint.");
            return;
        }

        const confirmation = await vscode.window.showWarningMessage(
            `Are you sure you want to permanently delete the checkpoint "${checkpointToDelete.name}"? This cannot be undone.`,
            { modal: true },
            "Delete"
        );

        if (confirmation !== "Delete") {
            return;
        }

        parentTrack.checkpoints = parentTrack.checkpoints.filter(c => c.id !== checkpointId);
        this.saveIndex();

        vscode.window.showInformationMessage(`Checkpoint '${checkpointToDelete.name}' has been deleted.`);
    }

    public updateManifestForRename(trackId: string, oldPath: string, newPath: string, timestamp: number): void {
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.error(`[TrackService] Cannot update manifest for rename: Track with ID ${trackId} not found.`);
            return;
        }

        const normalizedOldPath = normalizePath(oldPath);
        const normalizedNewPath = normalizePath(newPath);
        const fileEntry = track.files.find(f => f.path === normalizedOldPath);

        this.addHistoryEvent(track, 'file_rename', { path: normalizedOldPath, newPath: normalizedNewPath });

        if (fileEntry) {
            fileEntry.path = normalizedNewPath;
            fileEntry.lastCommitTimestamp = timestamp;
            fileEntry.status = 'present';
        } else {
            track.files.push({
                path: normalizedOldPath,
                status: 'renamed',
                firstCommitTimestamp: timestamp,
                lastCommitTimestamp: timestamp,
                commitCount: 0
            });

            track.files.push({
                path: normalizedNewPath,
                status: 'present',
                firstCommitTimestamp: timestamp,
                lastCommitTimestamp: timestamp,
                commitCount: 1
            });
        }

        this.saveIndex();
    }

    public toggleFilterMode(): void {
        this.filterMode = this.filterMode === 'all' ? 'relevant' : 'all';
        vscode.window.showInformationMessage(`Display mode changed to: ${this.filterMode === 'all' ? 'Show All' : 'Show Relevant'}`);
        this._onDidTracksChange.fire();
    }

    public getFilterMode(): 'all' | 'relevant' {
        return this.filterMode;
    }

    public getActiveTrackLineageIds(): string[] {
        const activeId = this.getActiveTrackId();
        if (!activeId) {
            return [];
        }
        const lineage = this.getTrackLineage(activeId);
        return lineage.map(track => track.id);
    }

    public getMainstreamTrackId(): string | null {
        if (!this.rootTrack) {
            return null;
        }
        const allTracks = this.getAllTracksAsFlatList();
        const explicitMainstream = allTracks.find(t => t.isMainstream && t.status !== 'archived');
        return explicitMainstream ? explicitMainstream.id : this.rootTrack.id;
    }

    public getMainstreamTrack(): ITrack | null {
        const mainstreamId = this.getMainstreamTrackId();
        if (!mainstreamId) {
            return null;
        }
        return this.findTrackById(this.rootTrack, mainstreamId);
    }

    public getMainstreamLineage(): ITrack[] {
        const mainstreamId = this.getMainstreamTrackId();
        if (!mainstreamId) {
            return [];
        }
        return this.getTrackLineage(mainstreamId);
    }

    public getMainstreamLineageIds(): string[] {
        return this.getMainstreamLineage().map(track => track.id);
    }

    public setMainstreamTrack(trackId: string): boolean {
        if (!this.rootTrack) {
            return false;
        }
        const target = this.findTrackById(this.rootTrack, trackId);
        if (!target || target.status === 'archived') {
            return false;
        }
        const allTracks = this.getAllTracksAsFlatList();
        for (const t of allTracks) {
            t.isMainstream = false;
        }
        target.isMainstream = true;
        this.saveIndex();
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        vscode.window.showInformationMessage(
            isRu
                ? `Трек '${target.name}' назначен основным потоком (Mainstream).`
                : vscode.l10n.t("Track '{0}' is now set as Mainstream.", target.name)
        );
        return true;
    }

    public saveTrackHorizontalPosition(trackId: string, x: number): void {
        if (!this.indexPath) { return; }
        const track = this.findTrackById(this.rootTrack, trackId);
        if (!track) {
            console.warn(`[TrackService] Cannot save position: Track with ID ${trackId} not found.`);
            return;
        }
        if (!track.ui) {
            track.ui = {};
        }
        if (!track.ui.graph) {
            track.ui.graph = {};
        }

        track.ui.graph.x = x;

        if (this.rootTrack) {
            const data = JSON.stringify(this.rootTrack, null, 4);
            writeFileAtomic(this.indexPath, data, 'utf8');
        }
    }

    public saveAllTrackPositions(positions: { trackId: string; x: number }[]): void {
        let changed = false;
        positions.forEach(pos => {
            const track = this.findTrackById(this.rootTrack, pos.trackId);
            if (track) {
                if (!track.ui) { track.ui = {}; }
                if (!track.ui.graph) { track.ui.graph = {}; }
                track.ui.graph.x = pos.x;
                changed = true;
            }
        });

        if (changed) {
            this.saveIndex();
        }
    }

    public resetAllTrackPositions(): void {
        let changed = false;
        const allTracks = this.getTracks();

        allTracks.forEach(track => {
            if (track.ui?.graph?.x !== undefined) {
                delete track.ui.graph.x;
                changed = true;
                if (Object.keys(track.ui.graph).length === 0) {
                    delete track.ui.graph;
                }
                if (Object.keys(track.ui).length === 0) {
                    delete track.ui;
                }
            }
        });

        if (changed) {
            this.saveIndex();
        }
        vscode.window.showInformationMessage("Graph layout has been reset.");
    }

    public getTrackGarlandData(track: ITrack): IGarlandEvent[] {
        const events: IGarlandEvent[] = [];

        if (track.tracks) {
            track.tracks.forEach(child => {
                if (child.createdAt) {
                    events.push({
                        timestamp: child.createdAt,
                        type: 'track',
                        label: `Track Created: '${child.name}'`,
                        name: child.name,
                        entityId: child.id
                    });
                }
            });
        }

        if (track.checkpoints) {
            track.checkpoints.forEach(checkpoint => {
                if (checkpoint.createdAt) {
                    events.push({
                        timestamp: checkpoint.createdAt,
                        type: 'checkpoint',
                        label: `Checkpoint: '${checkpoint.name}'`,
                        name: checkpoint.name,
                        entityId: checkpoint.id
                    });
                }
            });
        }
        return events.sort((a, b) => a.timestamp - b.timestamp);
    }

    public getQuickAccessTracks(): IPinnedTrack[] {
        if (!this.rootTrack) {
            return [];
        }
        if (!Array.isArray(this.rootTrack.quickAccess)) {
            this.rootTrack.quickAccess = [];
        }
        return this.rootTrack.quickAccess.filter(p => {
            const track = this.findTrackById(this.rootTrack, p.trackId);
            return track && track.status !== 'archived';
        });
    }

    public pinTrack(trackId: string, aliasName?: string): boolean {
        if (!this.rootTrack) {
            return false;
        }
        const target = this.findTrackById(this.rootTrack, trackId);
        if (!target || target.status === 'archived') {
            return false;
        }
        if (!Array.isArray(this.rootTrack.quickAccess)) {
            this.rootTrack.quickAccess = [];
        }
        const existing = this.rootTrack.quickAccess.find(p => p.trackId === trackId);
        if (existing) {
            if (aliasName) {
                existing.aliasName = aliasName.trim();
            }
            this.saveIndex();
            return true;
        }
        this.rootTrack.quickAccess.push({
            trackId,
            aliasName: aliasName ? aliasName.trim() : undefined,
            createdAt: Date.now()
        });
        this.saveIndex();
        return true;
    }

    public unpinTrack(trackId: string): boolean {
        if (!this.rootTrack || !Array.isArray(this.rootTrack.quickAccess)) {
            return false;
        }
        const index = this.rootTrack.quickAccess.findIndex(p => p.trackId === trackId);
        if (index === -1) {
            return false;
        }
        this.rootTrack.quickAccess.splice(index, 1);
        this.saveIndex();
        return true;
    }

    public renamePinnedTrack(trackId: string, aliasName: string): boolean {
        if (!this.rootTrack || !Array.isArray(this.rootTrack.quickAccess)) {
            return false;
        }
        const item = this.rootTrack.quickAccess.find(p => p.trackId === trackId);
        if (!item) {
            return false;
        }
        item.aliasName = aliasName.trim();
        this.saveIndex();
        return true;
    }

    public isPinnedTrack(trackId: string): boolean {
        if (!this.rootTrack || !Array.isArray(this.rootTrack.quickAccess)) {
            return false;
        }
        return this.rootTrack.quickAccess.some(p => p.trackId === trackId);
    }
}
