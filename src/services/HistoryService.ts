// src/services/HistoryService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { CdiffService, CdiffOptions } from '@fishan/cdiff';
import { TrackService } from './TrackService';
import { ITrack, TCommitTuple, TChangeTuple, IHistoricalVersion, IHistoryTimeline, ITimelineItem, ICheckpoint, IOperation, IElementVersion, IWorkEpisode, ICodeEntity, IEpisodeFile, IEvolutionMapNode, IEpisodesIndex, IEpisodeMetadata, IEpisodeManifest, IEpisodeManifestFile } from '../models/chronicle.models';
import { ParserService } from './ParserService';
import { IndexingService } from './IndexingService';
import { ChronicleService } from './ChronicleService';
import { normalizePath, resolveSafeSubpath, resolveSafeWorkspacePath, writeFileAtomic } from '../utils';

const CACHE_EPISODE_THRESHOLD = 10;

const config = vscode.workspace.getConfiguration('chronex');

const CdiffOptions: CdiffOptions = {
    debug: false,
    compress: true,
    optimal: true,
    diffStrategyName: 'preserveStructure',
    deletionStrategy: 'safe', // Default, but explicit
    validationLevel: 'compressed-invert'
};

type TSmartHistoryState = {
    content: string | null;
    status: 'present' | 'deleted' | 'restored';
};
type TSmartStateMap = Map<string, TSmartHistoryState>;

export class HistoryService {
    private trackService!: TrackService;
    private indexingService!: IndexingService;
    private workspaceRoot: string;
    private chroniclesDir!: string;
    private logsDir!: string;
    private tracksDir!: string;
    private deltasDir!: string;
    private parserService!: ParserService;
    private branchDeltaCache: Map<string, IOperation[]> = new Map();
    private pendingCommits: Map<string, TCommitTuple[]> = new Map();
    private episodesDir!: string;
    private episodesCacheDir!: string;
    private episodesIndexPath!: string;
    private episodesIndex: IEpisodesIndex = {};
    private safeDeltasDirCache: string | null | undefined = undefined;
    private validatedChunkPathCache: Map<string, string | null> = new Map();

    constructor() {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders?.[0]) {
            throw new Error("HistoryService: No workspace folder is open.");
        }
        this.workspaceRoot = workspaceFolders[0].uri.fsPath;
        // this.parserService = new ParserService(this.workspaceRoot);

    }

    public initialize(storageRoot: string): void {
        this.chroniclesDir = storageRoot;
        this.logsDir = path.join(this.chroniclesDir, 'logs');
        this.tracksDir = path.join(this.chroniclesDir, 'tracks');
        this.deltasDir = path.join(this.chroniclesDir, 'deltas');
        this.episodesDir = path.join(this.chroniclesDir, 'episodes');
        this.episodesCacheDir = path.join(this.episodesDir, 'cache');
        this.episodesIndexPath = path.join(this.episodesDir, 'episodes_index.json');
        this.safeDeltasDirCache = undefined;
        this.validatedChunkPathCache.clear();

        this.loadEpisodesIndex();
    }

    public setDependencies(
        chronicleService: ChronicleService,
        trackService: TrackService,
        indexingService: IndexingService,
        parserService: ParserService
    ): void {
        this.trackService = trackService;
        this.indexingService = indexingService;
        this.parserService = parserService;
    }

    private _normalizeEntityContent(content: string): string {
        return content.replace(/\r/g, '').trim();
    }

    public getModifiedFilesInTrack(trackId: string): string[] {
        const allCommits = this.getAllCommits();
        const trackCommits = allCommits.filter(commit => commit[1] === trackId);
        const modifiedFiles = new Set<string>();
        for (const commit of trackCommits) {
            for (const change of commit[2]) {
                modifiedFiles.add(normalizePath(change[1]));
            }
        }
        return Array.from(modifiedFiles);
    }

    public async createTrackSnapshot(trackId: string): Promise<void> {
        if (!this.tracksDir || !this.workspaceRoot) {
            return;
        }

        const safeTracksDir = this.chroniclesDir ? resolveSafeSubpath(this.chroniclesDir, 'tracks') : this.tracksDir;
        const trackContentDir = safeTracksDir ? resolveSafeSubpath(safeTracksDir, trackId, 'content') : null;
        if (!trackContentDir) {
            console.warn(`[HistoryService] Refused unsafe track snapshot path for trackId="${trackId}".`);
            return;
        }

        if (fs.existsSync(trackContentDir)) {
            fs.rmSync(trackContentDir, { recursive: true, force: true });
        }
        fs.mkdirSync(trackContentDir, { recursive: true });

        const filesToSnapshot = await this.getTrackModifiedFiles(trackId);

        for (const relativePath of filesToSnapshot) {
            const safeSource = resolveSafeWorkspacePath(this.workspaceRoot, relativePath);
            const destPath = safeSource ? resolveSafeSubpath(trackContentDir, safeSource.relPath) : null;
            if (!safeSource || !destPath) {
                console.warn(`[HistoryService] Skipping unsafe snapshot file path: "${relativePath}".`);
                continue;
            }

            if (fs.existsSync(safeSource.absPath)) {
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                fs.copyFileSync(safeSource.absPath, destPath);
            }
        }
    }

    public async getFileLastModified(trackId: string, relativePath: string): Promise<number | null> {
        const logFiles = this.getLogFiles();
        const normalizedPath = normalizePath(relativePath);
        for (const logFile of logFiles.reverse()) {
            const content = fs.readFileSync(logFile, 'utf-8');
            try {
                const commits: TCommitTuple[] = JSON.parse(content);
                for (const commit of commits.reverse()) {
                    if (commit[1] === trackId) {
                        for (const change of commit[2]) {
                            if (normalizePath(change[1]) === normalizedPath) {
                                return commit[0];
                            }
                        }
                    }
                }
            } catch (e) {
                console.error(`Error parsing log file ${logFile}:`, e);
            }
        }
        return null;
    }

    public async reconstructTrackState(trackId: string): Promise<Map<string, string>> {
        const state = new Map<string, string>();

        if (!this.tracksDir) {
            return state;
        }

        const tracksDir = this.tracksDir;
        const contentDir = path.join(tracksDir, trackId, 'content');

        if (fs.existsSync(contentDir)) {
            const readDirRecursive = (dir: string) => {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        readDirRecursive(fullPath);
                    } else {
                        const relativePath = path.relative(contentDir, fullPath);
                        state.set(relativePath, fs.readFileSync(fullPath, 'utf-8'));
                    }
                }
            };
            readDirRecursive(contentDir);
            return state;
        }

        const filesToReconstruct = this.getModifiedFilesInTrack(trackId);
        for (const relativePath of filesToReconstruct) {
            const content = await this.reconstructFileState(trackId, relativePath);
            if (content !== null) {
                state.set(relativePath, content);
            }
        }
        return state;
    }

    public async reconstructFileState(trackId: string, relativePath: string): Promise<string | null> {
        const normalizedPath = normalizePath(relativePath);
        const history = await this.getFileHistory(trackId, normalizedPath);
        if (history.length === 0) {
            return null;
        }


        for (let i = history.length - 1; i >= 0; i--) {
            const version = history[i];
            if (version.content !== null) {
                return version.content;
            }
        }
        return null;
    }

    public getAllCommits(): TCommitTuple[] {
        if (!this.logsDir || !fs.existsSync(this.logsDir)) {
            return [];
        }

        const allCommits: TCommitTuple[] = [];
        const seenCommitSignatures = new Set<string>();

        const logFiles = fs.readdirSync(this.logsDir).sort();

        for (const logFile of logFiles) {
            const filePath = path.join(this.logsDir, logFile);
            try {
                const dailyLogContent = fs.readFileSync(filePath, 'utf-8');
                if (!dailyLogContent.trim()) {
                    continue;
                }

                const dailyLog: any[] = JSON.parse(dailyLogContent);

                if (Array.isArray(dailyLog)) {
                    for (const commit of dailyLog) {
                        if (!Array.isArray(commit) || commit.length < 3) { continue; }

                        const timestamp = commit[0];
                        const trackId = commit[1];
                        let contentHash = '';

                        if (commit[2] && commit[2].length > 0 && Array.isArray(commit[2][0])) {
                            const change = commit[2][0];
                            contentHash = `${change[0]}|${change[1]}|${change[2] || ''}`;
                        }

                        const signature = `${timestamp}|${trackId}|${contentHash}`;

                        if (!seenCommitSignatures.has(signature)) {
                            seenCommitSignatures.add(signature);
                            allCommits.push(commit as TCommitTuple);
                        } else {
                        }
                    }
                }
            } catch (e) {
                console.error(`[DEBUG] Failed to parse log file ${logFile}`, e);
            }
        }

        return allCommits;
    }



    private getLogFiles(): string[] {
        if (!this.logsDir || !fs.existsSync(this.logsDir)) {
            return [];
        }

        const logsDir = this.logsDir;

        return fs.readdirSync(logsDir)
            .filter(file => file.endsWith('.json'))
            .map(file => path.join(logsDir, file));
    }

    public async getTrackModifiedFiles(trackId: string): Promise<string[]> {
        const logFiles = this.getLogFiles();
        const modifiedFiles = new Set<string>();
        for (const logFile of logFiles) {
            const content = fs.readFileSync(logFile, 'utf-8');
            try {
                const commits: TCommitTuple[] = JSON.parse(content);
                for (const commit of commits) {
                    if (commit[1] === trackId) {
                        for (const change of commit[2]) {
                            modifiedFiles.add(change[1]);
                        }
                    }
                }
            } catch (e) {
                console.error(`Error parsing log file ${logFile}:`, e);
            }
        }
        return Array.from(modifiedFiles);
    }

    public async reconstructFileInTrackContext(trackId: string, relativePath: string, mode: 'full' | 'track' = 'track'): Promise<string | null> {
        if (mode === 'full') {
            return this.reconstructFileState(trackId, relativePath);
        }

        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
        if (!track) {
            return null;
        }

        const trackBoundaries = this.getTrackTimeBoundaries(track);
        const fullHistory = await this.getFileHistory(trackId, relativePath);

        const trackHistory = fullHistory.filter(version => {
            return trackBoundaries.some(boundary =>
                version.timestamp >= boundary.startTime &&
                (boundary.endTime === undefined || version.timestamp <= boundary.endTime)
            );
        });

        if (trackHistory.length === 0) {
            return this.reconstructFileAtTime(trackId, relativePath, track.createdAt);
        }

        return trackHistory[trackHistory.length - 1].content;
    }

    public getTrackTimeBoundaries(track: ITrack): Array<{ startTime: number; endTime?: number }> {
        if (track.activityPeriods && track.activityPeriods.length > 0) {
            return track.activityPeriods;
        }

        return [{
            startTime: track.createdAt,
            endTime: track.status === 'active' ? undefined : track.createdAt + 1000 * 60 * 60
        }];
    }


    public async findLatestCommitIdInLineageBeforeTime(trackId: string, timestamp: number): Promise<string | null> {
        const trackLineage = this.trackService.getTrackLineage(trackId);
        if (trackLineage.length === 0) {
            return null;
        }
        const lineageIds = new Set(trackLineage.map(t => t.id));
        const allCommits = this.getAllCommits();

        let latestCommit: TCommitTuple | null = null;

        for (const commit of allCommits) {
            const commitTimestamp = commit[0];
            const commitTrackId = commit[1];

            if (lineageIds.has(commitTrackId) && commitTimestamp <= timestamp) {
                if (!latestCommit || commitTimestamp > latestCommit[0]) {
                    latestCommit = commit;
                }
            }
        }

        if (!latestCommit) {
            return null;
        }

        const firstChange = latestCommit[2][0];
        if (!firstChange) {
            return null;
        }

        const eventType = firstChange[0];

        if (eventType === 'MODIFY') {
            const chunkNum = firstChange[2];
            return `${latestCommit[0]}-${chunkNum}`;
        } else {
            return `${latestCommit[0]}`;
        }
    }

    private _applyChange(currentContent: string | null, change: TChangeTuple, eventPath: string): string | null {
        const contentForLog = currentContent === null ? 'null' : (currentContent.substring(0, 50) + (currentContent.length > 50 ? '...' : ''));
        // console.log(`[HistoryService._applyChange] Entered`, { currentContent: contentForLog, change, eventPath });

        if (change.length < 5) {
            console.warn(`[HistoryService._applyChange] Aborted: Change tuple missing parameters.`);
            return currentContent;
        }
        const [, , chunkNum, offset, length] = change;

        if (typeof chunkNum !== 'number' || typeof offset !== 'number' || typeof length !== 'number') {
            console.error('[HistoryService._applyChange] Aborted: Invalid delta parameters.', { chunkNum, offset, length });
            return currentContent;
        }

        const chunkContent = this.readChunk(eventPath, chunkNum, offset, length);
        // console.log(`[HistoryService._applyChange] Read chunk content. Length: ${chunkContent?.length ?? 'null'}`);

        if (chunkContent === null) {
            return currentContent;
        }

        if (currentContent === null) {
            // console.log(`[HistoryService._applyChange] Applying as full content (no previous content).`);
            return chunkContent;
        }

        const patchLines = chunkContent.split('\n');
        // console.log(`[HistoryService._applyChange] Applying as cdiff patch with ${patchLines.length} lines.`);

        const patched = CdiffService.applyPatch(currentContent, patchLines);

        if (patched === null) {
            console.warn(`[HistoryService._applyChange] Cdiff patch application failed for ${eventPath}. Returning original content.`);
            return currentContent;
        }

        // console.log(`[HistoryService._applyChange] Patch result: Success, new length ${patched.length}`);
        return patched;
    }

    public async fileExistsInAnyTrack(relativePath: string): Promise<boolean> {
        const allCommits = this.getAllCommits();
        const normalizedPath = normalizePath(relativePath);

        for (const commit of allCommits) {
            for (const change of commit[2]) {
                if (change[0] === 'RENAME') {
                    if (normalizePath(change[1]) === normalizedPath || normalizePath(change[2]) === normalizedPath) {
                        return true;
                    }
                } else if (change.length > 1 && typeof change[1] === 'string') {
                    if (normalizePath(change[1]) === normalizedPath) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    public async findFirstCommitDetails(trackId: string, relativePath: string): Promise<{ content: string | null, commitId: string | null }> {
        const history = await this.getFileHistory(trackId, relativePath);
        if (history.length === 0) {
            return { content: null, commitId: null };
        }
        const firstVersion = history[0];
        return { content: firstVersion.content, commitId: firstVersion.commitId };
    }

    public async reconstructFileAndGetCommitId(trackId: string, relativePath: string, atTime?: number): Promise<{ content: string | null, commitId: string | null }> {
        const history = await this.getFileHistory(trackId, relativePath);
        const relevantHistory = atTime ? history.filter(v => v.timestamp <= atTime) : history;

        if (relevantHistory.length === 0) {
            return { content: null, commitId: null };
        }
        const lastVersion = relevantHistory[relevantHistory.length - 1];
        return { content: lastVersion.content, commitId: lastVersion.commitId };
    }

    public async getFileHistory(trackId: string, relativePath: string, mode: 'full' | 'track' = 'full'): Promise<IHistoricalVersion[]> {
        const history: IHistoricalVersion[] = [];
        try {
            const normalizedPath = normalizePath(relativePath);
            const allCommits = this.getAllCommits();
            const sortedCommits = allCommits.slice().sort((a, b) => a[0] - b[0]);

            const buildHistoryRecursive = async (currentTrackId: string, currentPath: string): Promise<TCommitTuple[]> => {
                const trackLineage = this.trackService.getTrackLineage(currentTrackId);
                const lineageIds = new Set(trackLineage.map(t => t.id));
                const commitsInLineage = sortedCommits.filter(c => lineageIds.has(c[1]));

                let linkCommit: TCommitTuple | null = null;
                for (const commit of commitsInLineage) {
                    if (commit[1] === currentTrackId && commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) {
                        const metadata = commit[3] as any;
                        if (metadata?.adoptedFrom?.path === currentPath) {
                            linkCommit = commit;
                            break;
                        }
                    }
                }

                if (linkCommit) {
                    const metadata = linkCommit[3] as any;
                    const parentTrackId = metadata.adoptedFrom.trackId;
                    const parentCommitId = metadata.adoptedFrom.commitId;
                    const parentCommitTimestamp = parseInt(parentCommitId.split('-')[0], 10);

                    const parentCommits = await buildHistoryRecursive(parentTrackId, currentPath);
                    const relevantParentCommits = parentCommits.filter(c => c[0] <= parentCommitTimestamp);
                    const childCommits = commitsInLineage.filter(c => c[1] === currentTrackId && c[0] >= linkCommit![0]);

                    return [...relevantParentCommits, ...childCommits];
                } else {
                    return this.filterCommitsForStandardFile(currentTrackId, currentPath, commitsInLineage);
                }
            };

            const finalCommits = await buildHistoryRecursive(trackId, normalizedPath);

            const commitsToProcess = mode === 'track'
                ? finalCommits.filter(c => c[1] === trackId)
                : finalCommits;


            const fileRenameChain = this._buildFileRenameChain(normalizedPath, commitsToProcess);
            const filePaths = new Set(fileRenameChain.map(p => normalizePath(p)));
            let currentContent: string | null = null;

            for (const commit of commitsToProcess) {
                if (commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) { continue; }

                for (const change of commit[2]) {
                    const eventType = change[0];
                    let isRelevantChange = false;

                    if (eventType === 'RENAME') {
                        const oldPath = normalizePath(change[1]);
                        const newPath = normalizePath(change[2]);
                        if (filePaths.has(oldPath) || filePaths.has(newPath)) {
                            isRelevantChange = true;
                        }
                    } else {
                        if (change.length > 1 && filePaths.has(normalizePath(change[1]))) {
                            isRelevantChange = true;
                        }
                    }

                    if (!isRelevantChange) { continue; }

                    const commitId = this.getCommitId(commit, change);
                    if (!commitId) { continue; }

                    switch (eventType) {
                        case 'CREATE':
                            currentContent = "";
                            history.push({ commitId, timestamp: commit[0], content: currentContent });
                            break;

                        case 'MODIFY':
                            currentContent = this._applyChange(currentContent, change, change[1]);
                            if (currentContent !== null) {
                                history.push({ commitId, timestamp: commit[0], content: currentContent });
                            }
                            break;

                        case 'DELETE':
                            history.push({ commitId, timestamp: commit[0], content: currentContent, isDeleted: true });
                            currentContent = null;
                            break;
                        case 'RESTORE':
                            const lastKnownVersion = history.length > 0 ? history[history.length - 1] : null;

                            if (lastKnownVersion && lastKnownVersion.isDeleted && lastKnownVersion.content !== null) {
                                currentContent = lastKnownVersion.content;
                            } else {
                                console.warn(`[HistoryService.getFileHistory] RESTORE executed without a preceding DELETE entry. Falling back to chunk read.`);
                                currentContent = this._applyChange(null, change, change[1]);
                            }

                            history.push({ commitId, timestamp: commit[0], content: currentContent });
                            break;
                        case 'RENAME':
                            history.push({ commitId, timestamp: commit[0], content: currentContent });
                            break;
                    }
                }
            }
            return history;
        } catch (error) {
            console.error(`[Chronex] Failed to get file history for ${relativePath}:`, error);
            return [];
        }
    }

    private filterCommitsForStandardFile(trackId: string, relativePath: string, sortedCommits: TCommitTuple[]): TCommitTuple[] {
        const trackLineage = this.trackService.getTrackLineage(trackId);
        const lineageIds = new Set(trackLineage.map(t => t.id));
        const currentTrack = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);

        if (!currentTrack) {
            return [];
        }

        const cutoffTimestamp = currentTrack.createdAt;

        return sortedCommits.filter(commit => {
            if (!lineageIds.has(commit[1])) {
                return false;
            }

            if (commit[1] !== trackId) {
                return commit[0] <= cutoffTimestamp;
            }

            return true;
        });
    }

    public async findFirstCommitForFileInLineage(trackId: string, relativePath: string): Promise<TCommitTuple | null> {
        const history = await this.getFileHistory(trackId, relativePath);
        if (history.length === 0) {
            return null;
        }

        const firstCommitId = history[0].commitId;
        const allCommits = this.getAllCommits();

        for (const commit of allCommits) {
            if (this.getCommitId(commit, commit[2][0]) === firstCommitId) {
                return commit;
            }
        }
        return null;
    }

    public getCommitsForFileInTrackAfter(trackId: string, relativePath: string, timestamp: number): TCommitTuple[] {
        const allCommits = this.getAllCommits();
        return allCommits.filter(commit => {
            if (commit[1] !== trackId || commit[0] <= timestamp) {
                return false;
            }
            const hasStandardChange = commit[2].some(change => change[1] === relativePath);
            if (hasStandardChange) {
                return true;
            }
            if (commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) {
                const metadata = commit[3] as any;
                if (metadata?.adoptedFrom?.path === relativePath) {
                    return true;
                }
            }
            return false;
        });
    }

    public async fileExistedAt(trackId: string, relativePath: string, timestamp: number): Promise<boolean> {
        const content = await this.reconstructFileAtTime(trackId, relativePath, timestamp);
        return content !== null;
    }

    private _buildFileRenameChain(currentPath: string, commitsToSearch: TCommitTuple[], chain: string[] = [currentPath]): string[] {

        for (let i = commitsToSearch.length - 1; i >= 0; i--) {
            const commit = commitsToSearch[i];
            for (const change of commit[2]) {
                if (change[0] === 'RENAME' && change[2] === currentPath) {
                    const oldPath = change[1];
                    chain.unshift(oldPath);
                    return this._buildFileRenameChain(oldPath, commitsToSearch.slice(0, i), chain);
                }
            }
        }
        return chain;
    }

    public async getPatchForCommit(commitId: string): Promise<string[] | null> {
        const allCommits = this.getAllCommits();
        for (const commit of allCommits) {
            for (const change of commit[2]) {
                if (this.getCommitId(commit, change) === commitId) {
                    if (change[0] === 'MODIFY') {
                        const [, filePath, chunkNum, offset, length] = change;
                        const content = this.readChunk(filePath, chunkNum, offset, length);
                        return content ? content.split('\n') : null;
                    }
                    return null;
                }
            }
        }
        return null;
    }

    public async reconstructFileAtParentCommit(trackId: string, relativePath: string, targetCommitId: string): Promise<string> {
        const fullHistory = await this.getFileHistory(trackId, relativePath);
        const targetIndex = fullHistory.findIndex(version => version.commitId === targetCommitId);
        if (targetIndex <= 0) {
            return "";
        }
        const parentVersion = fullHistory[targetIndex - 1];
        return parentVersion?.content || "";
    }

    public async reconstructFileAtCommit(trackId: string, relativePath: string, targetCommitId: string): Promise<string | null> {
        const fullHistory = await this.getFileHistory(trackId, relativePath);
        const targetVersion = fullHistory.find(version => version.commitId === targetCommitId);
        if (targetVersion) {
            return targetVersion.content;
        }
        return null;
    }

    public async getHistoryTimeline(trackId: string, relativePath: string, mode: 'full' | 'track' = 'full'): Promise<IHistoryTimeline> {
        const allCommits = this.getAllCommits();
        const sortedCommits = allCommits.slice().sort((a, b) => a[0] - b[0]);

        const buildHistoryRecursive = async (currentTrackId: string, currentPath: string): Promise<TCommitTuple[]> => {
            const trackLineage = this.trackService.getTrackLineage(currentTrackId);
            const lineageIds = new Set(trackLineage.map(t => t.id));
            const commitsInLineage = sortedCommits.filter(c => lineageIds.has(c[1]));

            let linkCommit: TCommitTuple | null = null;
            for (const commit of commitsInLineage) {
                if (commit[1] === currentTrackId && commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) {
                    const metadata = commit[3] as any;
                    if (metadata?.adoptedFrom?.path === currentPath) {
                        linkCommit = commit;
                        break;
                    }
                }
            }

            if (linkCommit) {
                const metadata = linkCommit[3] as any;
                const parentTrackId = metadata.adoptedFrom.trackId;
                const parentCommitId = metadata.adoptedFrom.commitId;
                const parentCommitTimestamp = parseInt(parentCommitId.split('-')[0], 10);

                const parentCommits = await buildHistoryRecursive(parentTrackId, currentPath);
                const relevantParentCommits = parentCommits.filter(c => c[0] <= parentCommitTimestamp);
                const childCommits = commitsInLineage.filter(c => c[1] === currentTrackId && c[0] >= linkCommit![0]);

                return [...relevantParentCommits, ...childCommits];
            } else {
                return this.filterCommitsForStandardFile(currentTrackId, currentPath, commitsInLineage);
            }
        };

        const relevantCommits = await buildHistoryRecursive(trackId, relativePath);

        const commitsToProcess = mode === 'track'
            ? relevantCommits.filter(c => c[1] === trackId)
            : relevantCommits;

        const trackLineage = this.trackService.getTrackLineage(trackId);
        const targetTrack = trackLineage.find(t => t.id === trackId);

        let handoverTimestamp: number | undefined;
        if (targetTrack) {
            const firstCommitInTargetTrack = relevantCommits.find(c => c[1] === targetTrack.id);
            handoverTimestamp = firstCommitInTargetTrack ? firstCommitInTargetTrack[0] : targetTrack.createdAt;
        }

        const fileRenameChain = this._buildFileRenameChain(relativePath, commitsToProcess);
        const filePaths = new Set(fileRenameChain.map(p => p.replace(/\\/g, '/')));

        const commits: ITimelineItem[] = [];
        const deletedCommits: ITimelineItem[] = [];
        const restoredCommits: ITimelineItem[] = [];
        const renamedCommits: ITimelineItem[] = [];
        const seenCommitIds = new Set<string>();
        let latestCommitTimestamp: number | undefined = undefined;

        for (const commit of commitsToProcess) {
            if (commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) { continue; }
            const commitTimestamp = commit[0];
            for (const change of commit[2]) {
                const eventType = change[0];
                let isRelevant = false;
                let oldPathForEvent: string | undefined;
                let newPathForEvent: string | undefined;
                if (eventType === 'RENAME') {
                    const oldPath = change[1].replace(/\\/g, '/');
                    const newPath = change[2].replace(/\\/g, '/');
                    if (filePaths.has(oldPath) || filePaths.has(newPath)) {
                        isRelevant = true;
                        oldPathForEvent = change[1];
                        newPathForEvent = change[2];
                    }
                } else {
                    const eventPath = change[1].replace(/\\/g, '/');
                    if (filePaths.has(eventPath)) { isRelevant = true; }
                }
                if (isRelevant) {
                    const commitId = this.getCommitId(commit, change);
                    if (commitId && !seenCommitIds.has(commitId)) {
                        seenCommitIds.add(commitId);
                        const timelineItem: ITimelineItem = { commitId, timestamp: commitTimestamp, oldPath: oldPathForEvent, newPath: newPathForEvent };
                        switch (eventType) {
                            case 'DELETE': deletedCommits.push(timelineItem); break;
                            case 'RESTORE': restoredCommits.push(timelineItem); break;
                            case 'RENAME': renamedCommits.push(timelineItem); break;
                            default: commits.push(timelineItem); break;
                        }
                        if (latestCommitTimestamp === undefined || commitTimestamp > latestCommitTimestamp) {
                            latestCommitTimestamp = commitTimestamp;
                        }
                    }
                }
            }
        }

        const allCheckpoints = this.trackService.getCheckpoints();
        const trackActivityPeriods = this.collectTrackActivityPeriods(trackLineage, handoverTimestamp);

        return {
            commits,
            deletedCommits,
            restoredCommits,
            renamedCommits,
            checkpoints: allCheckpoints,
            latestCommitTimestamp: latestCommitTimestamp,
            trackActivityPeriods: trackActivityPeriods
        };
    }

    private collectTrackActivityPeriods(trackLineage: ITrack[], handoverTimestamp?: number): Array<any> {
        const periods: Array<any> = [];
        const fallbackColors = [
            'charts.blue', 'charts.green', 'charts.yellow', 'charts.purple',
            'charts.orange', 'charts.red', 'charts.gray'
        ];

        trackLineage.forEach((track, index) => {
            const colorName = track.color || fallbackColors[index % fallbackColors.length];

            if (track.activityPeriods) {
                track.activityPeriods.forEach(period => {
                    const startTime = period.startTime;
                    let endTime = period.endTime || Date.now();

                    if (index < trackLineage.length - 1 && handoverTimestamp) {
                        if (endTime > handoverTimestamp) {
                            endTime = handoverTimestamp;
                        }
                    }

                    if (startTime < endTime) {
                        periods.push({
                            id: `activity-${track.id}-${period.startTime}`,
                            trackId: track.id,
                            trackName: track.name,
                            startTime: startTime,
                            endTime: endTime,
                            color: colorName,
                            title: `${(vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Трек:' : 'Track:'} ${track.name}`,
                            type: 'background',
                            group: 'activity'
                        });
                    }
                });
            }
        });

        return periods.sort((a, b) => a.startTime - b.startTime);
    }

    public getCommitsForTrackInTimeRange(trackId: string, startTime: number, endTime: number): TCommitTuple[] {
        const allCommits = this.getAllCommits();

        const filteredCommits = allCommits.filter(commit => {
            // Пропускаем некорректные записи коммитов, если таковые имеются
            if (!commit || !Array.isArray(commit) || commit.length < 2) {
                return false;
            }
            const commitTimestamp = commit[0];
            const commitTrackId = commit[1];

            return commitTrackId === trackId && commitTimestamp >= startTime && commitTimestamp <= endTime;
        });

        return filteredCommits;
    }

    public async getCheckpointDetails(checkpointId: string): Promise<ICheckpoint | undefined> {
        const rootTrack = this.trackService.getRootTrack();
        if (!rootTrack) {
            return undefined;
        }

        const findCheckpoint = (track: ITrack): ICheckpoint | undefined => {
            const found = track.checkpoints.find(c => c.id === checkpointId);
            if (found) {
                return found;
            }

            for (const subTrack of track.tracks) {
                const foundInChild = findCheckpoint(subTrack);
                if (foundInChild) {
                    return foundInChild;
                }
            }
            return undefined;
        };

        return findCheckpoint(rootTrack);
    }

    public async getInvertedChanges(commit: TCommitTuple): Promise<IOperation[]> {
        const invertedOperations: IOperation[] = [];
        const [timestamp, trackId, changes] = commit;

        for (const change of changes) {
            const eventType = change[0];

            switch (eventType) {
                case 'CREATE':
                    invertedOperations.push({ type: 'delete', path: change[1] });
                    break;

                case 'RESTORE':
                    invertedOperations.push({ type: 'delete', path: change[1] });
                    break;

                case 'DELETE':
                    const relativePathDel = change[1];
                    const contentBeforeDeletion = await this.reconstructFileAtTime(trackId, relativePathDel, timestamp - 1);
                    if (contentBeforeDeletion !== null) {
                        invertedOperations.push({ type: 'create', path: relativePathDel, content: contentBeforeDeletion });
                    }
                    break;

                case 'MODIFY': {
                    const relativePathMod = change[1];
                    if (change.length < 5) {
                        console.warn(`[HistoryService] Invalid MODIFY tuple for ${relativePathMod} at ${timestamp}. Skipping.`);
                        continue;
                    }

                    const contentBeforeModification = await this.reconstructFileAtTime(trackId, relativePathMod, timestamp - 1);

                    if (contentBeforeModification === null) {
                        invertedOperations.push({ type: 'delete', path: relativePathMod });
                    } else {
                        const [, , chunkNum, offset, length] = change;
                        const patchOrContent = this.readChunk(relativePathMod, chunkNum, offset, length);

                        if (patchOrContent === null) { continue; }

                        const patchLines = patchOrContent.split('\n');
                        const invertedPatchLines = CdiffService.invertPatch(patchLines);

                        if (invertedPatchLines) {
                            invertedOperations.push({ type: 'patch', path: relativePathMod, content: invertedPatchLines.join('\n') });
                        } else {
                            console.warn(`[HistoryService] CdiffService.invertPatch failed for ${relativePathMod} at ${timestamp}.`);
                        }
                    }
                    break;
                }
                case 'RENAME': {
                    if (change.length < 3) {
                        console.warn(`[HistoryService] Invalid RENAME tuple at ${timestamp}. Skipping.`);
                        continue;
                    }
                    const oldPath = change[1];
                    const newPath = change[2];
                    invertedOperations.push({ type: 'rename', path: newPath, content: oldPath });
                    break;
                }
                case 'COPY':
                    break;
            }
        }
        return invertedOperations;
    }

    private async getInvertedPatch(commitId: string): Promise<string[] | null> {
        const originalPatch = await this.getPatchForCommit(commitId);
        if (!originalPatch) {
            return null;
        }
        return CdiffService.invertPatch(originalPatch);
    }

    public async reconstructFileAtCommit_Smart(trackId: string, relativePath: string, targetCommitId: string): Promise<string | null> {
        const fullHistory = await this.getFileHistory(trackId, relativePath);
        if (fullHistory.length === 0) {
            return "// No history found for this file.";
        }
        const targetIndex = fullHistory.findIndex(v => v.commitId === targetCommitId);
        if (targetIndex === -1) {
            const lastVersion = fullHistory[fullHistory.length - 1];
            return lastVersion ? lastVersion.content : null;
        }

        const lastIndex = fullHistory.length - 1;
        const forwardSteps = targetIndex + 1;
        const backwardSteps = lastIndex - targetIndex;

        if (forwardSteps <= backwardSteps) {
            return fullHistory[targetIndex].content;
        } else {
            let currentContent = fullHistory[lastIndex].content;
            for (let i = lastIndex; i > targetIndex; i--) {
                const version = fullHistory[i];
                if (currentContent === null) {
                    console.error(`[HistoryService] Cannot reconstruct backward from a deleted state for commit ${version.commitId}.`);
                    return fullHistory[targetIndex].content;
                }
                const invertedPatch = await this.getInvertedPatch(version.commitId);
                if (!invertedPatch) {
                    console.error(`[HistoryService] Critical error: Failed to get inverted patch for ${version.commitId}.`);
                    return fullHistory[targetIndex].content;
                }
                const previousContent = CdiffService.applyInvertedPatch(currentContent, invertedPatch);
                if (previousContent === null) {
                    console.error(`[HistoryService] Critical error: Failed to apply inverted patch for ${version.commitId}.`);
                    return fullHistory[targetIndex].content;
                }
                currentContent = previousContent;
            }
            return currentContent;
        }
    }

    public async getTrackLastActiveState(trackId: string): Promise<Map<string, string>> {
        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
        if (!track) {
            return new Map();
        }

        const lastActivity = track.activityPeriods[track.activityPeriods.length - 1];
        const cutoffTime = lastActivity?.endTime || Date.now();

        const state = new Map<string, string>();
        const modifiedFiles = await this.getTrackModifiedFiles(trackId);

        for (const relativePath of modifiedFiles) {
            const content = await this.reconstructFileAtTime(trackId, relativePath, cutoffTime);
            if (content !== null) {
                state.set(relativePath, content);
            }
        }

        return state;
    }

    /** The most recent version that has content; for a deleted file, what it held right before deletion. */
    public async getLastSavedVersion(trackId: string, relativePath: string): Promise<{ content: string; timestamp: number } | null> {
        const history = await this.getFileHistory(trackId, relativePath);
        for (let i = history.length - 1; i >= 0; i--) {
            const { content, timestamp } = history[i];
            if (content !== null) { return { content, timestamp }; }
        }
        return null;
    }

    public async reconstructFileAtTime(trackId: string, relativePath: string, targetTime: number): Promise<string | null> {
        const fullHistory = await this.getFileHistory(trackId, relativePath);
        if (fullHistory.length === 0) {
            return null;
        }

        const validVersions = fullHistory.filter(v => v.timestamp <= targetTime);
        if (validVersions.length === 0) {
            return null;
        }

        const lastVersion = validVersions[validVersions.length - 1];
        return lastVersion ? lastVersion.content : null;
    }


    public async findCommonAncestorCommit(sourceTrackId: string, targetTrackId: string): Promise<string | null> {
        const sourceLineageCommits = await this.getCommitPath(sourceTrackId, null, true);
        const targetLineageCommits = await this.getCommitPath(targetTrackId, null, true);

        const sourceCommitIds = new Set<string>();
        for (const commit of sourceLineageCommits) {
            if (commit[2] && commit[2].length > 0) {
                const commitId = this.getCommitId(commit, commit[2][0]);
                if (commitId) {
                    sourceCommitIds.add(commitId);
                }
            }
        }

        for (let i = targetLineageCommits.length - 1; i >= 0; i--) {
            const commit = targetLineageCommits[i];
            if (commit[2] && commit[2].length > 0) {
                const commitId = this.getCommitId(commit, commit[2][0]);
                if (commitId && sourceCommitIds.has(commitId)) {
                    return commitId;
                }
            }
        }
        return null;
    }

    public async getCommitPath(trackId: string, untilCommitId: string | null, includeAncestor: boolean = false): Promise<TCommitTuple[]> {
        const trackLineage = this.trackService.getTrackLineage(trackId);
        if (!trackLineage.length) { return []; }

        const lineageIds = new Set(trackLineage.map(t => t.id));

        const trackCutoffTimes = new Map<string, number>();
        for (const track of trackLineage) {
            const childTrackInLineage = trackLineage.find(t => t.parentId === track.id);
            trackCutoffTimes.set(track.id, childTrackInLineage ? childTrackInLineage.createdAt : Infinity);
        }

        const allCommits = this.getAllCommits().sort((a, b) => a[0] - b[0]);
        const path: TCommitTuple[] = [];

        let untilIndex = -1;
        if (untilCommitId) {
            untilIndex = allCommits.findIndex(commit => {
                if (!commit) { return false; }
                if (commit[2] && commit[2].length > 0) {
                    const commitId = this.getCommitId(commit, commit[2][0]);
                    return commitId === untilCommitId;
                }
                return false;
            });
        }

        let startIndex = 0;
        if (untilIndex !== -1) {
            startIndex = includeAncestor ? untilIndex : untilIndex + 1;
        }

        for (let i = startIndex; i < allCommits.length; i++) {
            const commit = allCommits[i];

            if (!commit) {
                console.error(`[HistoryService] Пропущен некорректный коммит на индексе ${i}`);
                continue;
            }

            const commitTrackId = commit[1];
            if (lineageIds.has(commitTrackId)) {

                const cutoffTimestamp = trackCutoffTimes.get(commitTrackId);
                if (cutoffTimestamp && commit[0] <= cutoffTimestamp) {
                    path.push(commit);
                }
            }
        }

        return path;
    }

    public getChanges(commit: TCommitTuple): IOperation[] {
        const operations: IOperation[] = [];
        const [, , changes] = commit;

        for (const change of changes) {
            const eventType = change[0];

            switch (eventType) {
                case 'RESTORE': {
                    const relativePath = change[1];
                    const newContent = this._applyChange(null, change, relativePath);
                    operations.push({ type: 'restore', path: relativePath, content: newContent || '' });
                    break;
                }
                case 'CREATE': {
                    const relativePath = change[1];
                    operations.push({ type: 'create', path: relativePath, content: '' });
                    break;
                }
                case 'DELETE': {
                    const relativePath = change[1];
                    operations.push({ type: 'delete', path: relativePath });
                    break;
                }
                case 'MODIFY': {
                    const relativePath = change[1];
                    if (change.length < 5) { continue; }
                    const [, , chunkNum, offset, length] = change;
                    if (chunkNum === 1 && offset === 0 && length === 5) {
                        operations.push({ type: 'create', path: relativePath, content: '' });
                    } else {
                        const patchOrContent = this.readChunk(relativePath, chunkNum, offset, length);
                        if (patchOrContent === null) { continue; }
                        operations.push({ type: 'patch', path: relativePath, content: patchOrContent });
                    }
                    break;
                }
                case 'RENAME': {
                    const oldPath = change[1];
                    const newPath = change[2];
                    operations.push({ type: 'rename', path: oldPath, content: newPath });
                    break;
                }
            }
        }
        return operations;
    }

    private readChunk(relativePath: string, chunkNum: number, offset: number, length: number): string | null {
        if (!this.deltasDir) {
            console.error(`[READ_CHUNK_DEBUG] Deltas directory is not set.`);
            return null;
        }
        if (this.safeDeltasDirCache === undefined) {
            this.safeDeltasDirCache = this.chroniclesDir ? resolveSafeSubpath(this.chroniclesDir, 'deltas') : this.deltasDir;
        }
        const safeDeltasDir = this.safeDeltasDirCache;
        if (!safeDeltasDir) {
            console.error(`[Chronex] Unsafe deltas directory escapes chronicles root.`);
            return null;
        }
        const chunkFileName = `${String(chunkNum).padStart(4, '0')}.chunk`;
        const cacheKey = `${relativePath}\0${chunkFileName}`;
        let chunkPath: string | null;
        if (this.validatedChunkPathCache.has(cacheKey)) {
            chunkPath = this.validatedChunkPathCache.get(cacheKey)!;
        } else {
            const resolved = resolveSafeSubpath(safeDeltasDir, relativePath, chunkFileName);
            chunkPath = (resolved && fs.existsSync(resolved)) ? resolved : null;
            this.validatedChunkPathCache.set(cacheKey, chunkPath);
            if (!chunkPath) {
                console.error(`Chunk file not found or outside deltas root: ${relativePath}/${chunkFileName}`);
            }
        }
        if (!chunkPath) {
            return null;
        }
        const chunkBuffer = Buffer.alloc(length);
        const fd = fs.openSync(chunkPath, 'r');
        try {
            fs.readSync(fd, chunkBuffer, 0, length, offset);
        } finally {
            fs.closeSync(fd);
        }
        const content = chunkBuffer.toString('utf-8').replace(/\n---\n$/, '');
        return content;
    }

    public getCommitId(commit: TCommitTuple, change?: TChangeTuple): string | null {
        const firstChange = change || commit[2]?.[0];

        if (!firstChange || !Array.isArray(firstChange) || firstChange.length < 2) {
            console.warn(`[HistoryService] Invalid change structure in commit ${commit[0]}:`, firstChange);
            return null;
        }

        const eventType = firstChange[0];

        if (eventType === 'MODIFY') {
            if (firstChange.length < 5) {
                console.warn(`[HistoryService] MODIFY change missing required elements:`, firstChange);
                return `${commit[0]}`;
            }
            const chunkNum = firstChange[2];
            return `${commit[0]}-${chunkNum}`;
        }
        return `${commit[0]}`;
    }


    private groupCommitsIntoEpisodes(commits: TCommitTuple[]): TCommitTuple[][] {
        if (commits.length === 0) { return []; }

        const episodes: TCommitTuple[][] = [];
        let currentEpisode: TCommitTuple[] = [commits[0]];
        const config = vscode.workspace.getConfiguration('chronex');
        const EPISODE_GAP = config.get<number>('episodeEndDelay', 300000);

        for (let i = 1; i < commits.length; i++) {
            const currentCommit = commits[i];
            const previousCommit = commits[i - 1];

            const timeDiff = currentCommit[0] - previousCommit[0];

            if (timeDiff <= EPISODE_GAP) {
                currentEpisode.push(currentCommit);
            } else {
                episodes.push(currentEpisode);
                currentEpisode = [currentCommit];
            }
        }

        if (currentEpisode.length > 0) {
            episodes.push(currentEpisode);
        }

        return episodes;
    }

    public async findEntityRelations(entityId: string, episodeId: number): Promise<any[]> {
        const episode = (await this.getWorkEpisodes())[episodeId];
        if (!episode) { return []; }

        const relations = [];
        const targetEntity = episode.entities.find(e => e.id === entityId);
        if (!targetEntity) { return []; }

        for (const file of episode.files) {
            for (const entity of file.entities) {
                if (entity.id !== entityId && entity.content &&
                    entity.content.includes(targetEntity.label)) {
                    relations.push({
                        sourceEntity: entity,
                        targetEntity: targetEntity,
                        relationType: 'reference',
                        strength: 1
                    });
                }
            }
        }

        return relations;
    }

    public async getWorkEpisodes(): Promise<IWorkEpisode[]> {
        // console.log(`[CHRONEX DEBUG | getWorkEpisodes] ==> START calculating episodes with DELTA logic.`);
        this.loadEpisodesIndex();

        if (Object.keys(this.episodesIndex).length === 0) {
            console.warn(`[Chronex Episodes] episodes_index.json is empty. Triggering full history rebuild...`);
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: (vscode.env.language || '').toLowerCase().startsWith('ru') ? 'Chronex: Перестроение истории...' : 'Chronex: Rebuilding history...',
                cancellable: false
            }, (progress) => this._calculateAndSaveAllEpisodes(progress));

            this.loadEpisodesIndex();
            // console.log(`[Chronex Episodes] History rebuild complete. Continuing with populated index.`);
        }

        const allWorkEpisodes: IWorkEpisode[] = [];
        const trackStates = new Map<string, Map<string, string>>();
        const allTracks = this.trackService.getTracks();
        const sortedTracks = allTracks.sort((a, b) => a.createdAt - b.createdAt);

        const fileLastModifiedMap = new Map<string, number>();
        allTracks.forEach(track => {
            track.files.forEach(file => {
                fileLastModifiedMap.set(file.path, file.lastCommitTimestamp);
            });
        });

        for (const track of sortedTracks) {
            const trackId = track.id;
            const trackMetadata = this.episodesIndex[trackId];

            let currentState: Map<string, string>;
            if (track.parentId && trackStates.has(track.parentId)) {
                currentState = await this.reconstructTrackStateAtTime(track.parentId, track.createdAt);
            } else {
                currentState = new Map<string, string>();
            }

            if (!trackMetadata || trackMetadata.episodes.length === 0) {
                trackStates.set(trackId, currentState);
                continue;
            }

            const sortedEpisodesMeta = trackMetadata.episodes.sort((a, b) => a.episodeId - b.episodeId);

            for (const episodeMeta of sortedEpisodesMeta) {
                const stateBefore = new Map(currentState);
                const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${episodeMeta.episodeId}.json`);
                if (!episodeFilePath) { continue; }
                let episodeDelta: IOperation[] = [];
                try {
                    if (fs.existsSync(episodeFilePath)) {
                        episodeDelta = JSON.parse(fs.readFileSync(episodeFilePath, 'utf-8'));
                    }
                } catch (e) {
                    console.error(`Failed to process delta episode: ${episodeFilePath}`, e);
                    continue;
                }
                currentState = this._applyDeltaOperations(stateBefore, episodeDelta);
                const episodeFiles = await this.processEpisodeFilesForTrack(trackId, stateBefore, currentState, episodeDelta, episodeMeta.endTime, fileLastModifiedMap);
                allWorkEpisodes.push({
                    episodeId: episodeMeta.episodeId,
                    startTime: episodeMeta.startTime,
                    endTime: episodeMeta.endTime,
                    trackId: trackId,
                    files: episodeFiles,
                    entities: episodeFiles.flatMap(f => f.entities)
                });
            }
            trackStates.set(trackId, currentState);
        }

        const activeTrackId = this.trackService.getActiveTrackId();
        if (activeTrackId && this.pendingCommits.has(activeTrackId)) {
            const pending = this.pendingCommits.get(activeTrackId) || [];
            if (pending.length > 0) {
                const pendingCommits = [...pending].sort((a, b) => a[0] - b[0]);
                const startTime = pendingCommits[0][0];
                const smartHistoryState = await this._reconstructSmartTrackStateAtTime(activeTrackId, startTime - 1);

                const stateBefore = new Map<string, string>();
                for (const [path, state] of smartHistoryState.entries()) {
                    if (state.status === 'present' || state.status === 'restored') {
                        stateBefore.set(path, state.content || '');
                    }
                }

                for (const commit of pendingCommits) {
                    this._applyCommitToState(smartHistoryState, commit);
                }

                const stateAfter = new Map<string, string>();
                for (const [path, state] of smartHistoryState.entries()) {
                    if (state.status === 'present' || state.status === 'restored') {
                        stateAfter.set(path, state.content || '');
                    }
                }

                const delta = this._compareStatesToGenerateDelta(stateBefore, stateAfter);
                const endTime = pendingCommits[pendingCommits.length - 1][0];
                const episodeFiles = await this.processEpisodeFilesForTrack(activeTrackId, stateBefore, stateAfter, delta, endTime, fileLastModifiedMap);
                allWorkEpisodes.push({
                    episodeId: (this.episodesIndex[activeTrackId]?.episodes.length || 0),
                    startTime: startTime,
                    endTime: endTime,
                    trackId: activeTrackId,
                    files: episodeFiles,
                    entities: episodeFiles.flatMap(f => f.entities)
                });
            }
        }

        allWorkEpisodes.sort((a, b) => a.startTime - b.startTime);
        // console.log(`[CHRONEX DEBUG | getWorkEpisodes] ==> END. Total episodes calculated: ${allWorkEpisodes.length}.`);
        return allWorkEpisodes;
    }

    private async _reconstructSmartTrackStateAtTime(trackId: string, timestamp: number): Promise<TSmartStateMap> {
        const effectiveCommits = await this._getEffectiveCommitHistory(trackId, timestamp);
        let smartState: TSmartStateMap = new Map();
        for (const commit of effectiveCommits) {
            smartState = this._applyCommitToState(smartState, commit);
        }

        return smartState;
    }

    private async _calculateAndSaveAllEpisodes(progress?: vscode.Progress<{ message?: string; increment?: number }>): Promise<void> {
        progress?.report({ message: "Cleaning up old episode data..." });
        const safeEpisodesDir = this.chroniclesDir ? resolveSafeSubpath(this.chroniclesDir, 'episodes') : this.episodesDir;
        if (!safeEpisodesDir) {
            throw new Error('Unsafe episodes directory escapes chronicles root.');
        }
        if (fs.existsSync(safeEpisodesDir)) {
            fs.rmSync(safeEpisodesDir, { recursive: true, force: true });
        }
        fs.mkdirSync(safeEpisodesDir, { recursive: true });
        fs.mkdirSync(this.episodesCacheDir, { recursive: true });

        progress?.report({ message: "Loading all commits..." });
        const allCommits = this.getAllCommits().sort((a, b) => a[0] - b[0]);
        if (allCommits.length === 0) { return; }
        const metaEpisodes = this.groupCommitsIntoEpisodes(allCommits);

        this.episodesIndex = {};

        for (const [index, metaEpisodeCommits] of metaEpisodes.entries()) {
            progress?.report({
                message: `Rebuilding session ${index + 1} of ${metaEpisodes.length}...`,
                increment: (1 / metaEpisodes.length) * 100
            });

            const commitsByTrackInMetaEpisode = new Map<string, TCommitTuple[]>();
            for (const commit of metaEpisodeCommits) {
                const trackId = commit[1];
                if (!commitsByTrackInMetaEpisode.has(trackId)) { commitsByTrackInMetaEpisode.set(trackId, []); }
                commitsByTrackInMetaEpisode.get(trackId)!.push(commit);
            }

            for (const [trackId, episodeCommits] of commitsByTrackInMetaEpisode.entries()) {
                if (episodeCommits.length === 0) { continue; }

                const sortedCommits = episodeCommits.sort((a, b) => a[0] - b[0]);
                const startTime = sortedCommits[0][0];
                const endTime = sortedCommits[sortedCommits.length - 1][0];
                const stateBefore = await this.reconstructTrackStateAtTime(trackId, startTime - 1);
                const stateAfter = await this.reconstructTrackStateAtTime(trackId, endTime);
                const episodeDelta = this._compareStatesToGenerateDelta(stateBefore, stateAfter);
                if (!this.episodesIndex[trackId]) {
                    this.episodesIndex[trackId] = { trackId: trackId, episodes: [], lastCachedEpisodeId: -1 };
                }
                const newEpisodeId = this.episodesIndex[trackId].episodes.length;
                const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${newEpisodeId}.json`);
                if (!episodeFilePath) { continue; }
                fs.mkdirSync(path.dirname(episodeFilePath), { recursive: true });
                writeFileAtomic(episodeFilePath, JSON.stringify(episodeDelta), 'utf8');

                this.episodesIndex[trackId].episodes.push({
                    episodeId: newEpisodeId,
                    startTime: startTime,
                    endTime: endTime,
                    trackId: trackId,
                    type: 'delta'
                });
            }
        }

        this.saveEpisodesIndex();

        // console.log(`[Chronex Episodes] On-demand calculation complete. All episodes were rebuilt and saved.`);
    }

    private async _getEffectiveCommitHistory(trackId: string, timestamp: number): Promise<TCommitTuple[]> {
        const allCommits = this.getAllCommits().sort((a, b) => a[0] - b[0]);

        const buildHistoryRecursive = async (currentTrackId: string): Promise<TCommitTuple[]> => {
            const trackLineage = this.trackService.getTrackLineage(currentTrackId);
            const lineageIds = new Set(trackLineage.map(t => t.id));
            const commitsInLineage = allCommits.filter(c => lineageIds.has(c[1]));
            const adoptedFiles = new Map<string, TCommitTuple>();
            for (const commit of commitsInLineage) {
                if (commit[1] === currentTrackId && commit.length > 3 && Array.isArray(commit[2]) && commit[2].length === 0) {
                    const metadata = commit[3] as any;
                    if (metadata?.adoptedFrom?.path) {
                        adoptedFiles.set(metadata.adoptedFrom.path, commit);
                    }
                }
            }

            const currentTrack = trackLineage.find(t => t.id === currentTrackId);
            let parentHistory: TCommitTuple[] = [];
            if (currentTrack?.parentId) {
                parentHistory = await buildHistoryRecursive(currentTrack.parentId);
                parentHistory = parentHistory.filter(c => c[0] <= currentTrack.createdAt);
            }
            const ownCommits = commitsInLineage.filter(c => c[1] === currentTrackId);

            for (const [filePath, linkCommit] of adoptedFiles.entries()) {
                const metadata = linkCommit[3] as any;
                const parentTrackId = metadata.adoptedFrom.trackId;
                const parentCommitId = metadata.adoptedFrom.commitId;
                const parentCommitTimestamp = parseInt(parentCommitId.split('-')[0], 10);
                const adoptedHistoryChunk = allCommits.filter(c => {
                    return c[1] === parentTrackId &&
                        c[0] > (currentTrack?.createdAt || 0) &&
                        c[0] <= parentCommitTimestamp &&
                        c[2].some(change => change[1] === filePath);
                });
                parentHistory.push(...adoptedHistoryChunk);
            }

            return [...parentHistory, ...ownCommits].sort((a, b) => a[0] - b[0]);
        };

        const fullHistory = await buildHistoryRecursive(trackId);
        return fullHistory.filter(c => c[0] <= timestamp);
    }

    private _applyCommitToState(state: TSmartStateMap, commit: TCommitTuple): TSmartStateMap {

        for (const change of commit[2]) {
            const eventType = change[0];
            switch (eventType) {
                case 'CREATE': {
                    const filePath = change[1];
                    const newContent = this._applyChange(null, change, filePath);
                    state.set(filePath, { content: newContent, status: 'present' });
                    break;
                }
                case 'MODIFY': {
                    const filePath = change[1];
                    const currentState = state.get(filePath);

                    if (!currentState) {
                        const newContent = this._applyChange(null, change, filePath);
                        if (newContent !== null) {
                            state.set(filePath, { content: newContent, status: 'present' });
                        }
                    }
                    else if (currentState.status === 'present' || currentState.status === 'restored') {
                        const newContent = this._applyChange(currentState.content, change, filePath);
                        if (newContent !== null) {
                            state.set(filePath, { content: newContent, status: currentState.status });
                        }
                    }
                    break;
                }
                case 'DELETE': {
                    const filePath = change[1];
                    const currentState = state.get(filePath);
                    if (currentState) {
                        state.set(filePath, { content: currentState.content, status: 'deleted' });
                    }
                    break;
                }
                case 'RESTORE': {
                    const filePath = change[1];
                    const currentState = state.get(filePath);
                    if (currentState && currentState.status === 'deleted') {
                        state.set(filePath, { content: currentState.content, status: 'restored' });
                        // console.log(`[HistoryService._applyCommitToState] SUCCESS: File '${filePath}' was restored in the smart state map.`);
                    } else {
                        console.warn(`[HistoryService._applyCommitToState] RESTORE received for non-deleted file: ${filePath}`);
                    }
                    break;
                }
                case 'RENAME': {
                    const oldPath = change[1];
                    const newPath = change[2];
                    if (state.has(oldPath)) {
                        const smartState = state.get(oldPath)!;
                        state.delete(oldPath);
                        state.set(newPath, smartState);
                    }
                    break;
                }
            }
        }
        return state;
    }

    private async processEpisodeFilesForTrack(
        trackId: string,
        stateBefore: Map<string, string>,
        stateAfter: Map<string, string>,
        episodeOperations: IOperation[],
        endTime: number,
        fileLastModifiedMap: Map<string, number>,
        fileEntitiesCache?: Map<string, ICodeEntity[]>,
        fileContentSeen?: Set<string>,
        onlyChanges: boolean = false
    ): Promise<IEpisodeFile[]> {
        const episodeFiles: IEpisodeFile[] = [];
        const allFilePaths = new Set([...stateBefore.keys(), ...stateAfter.keys()]);        
        const restoreOperations = episodeOperations.filter(op => op.type === 'restore');
        const restoredPaths = new Set(restoreOperations.map(op => op.path));
        for (const filePath of allFilePaths) {
            const contentBefore = stateBefore.get(filePath) ?? null;
            const contentAfter = stateAfter.get(filePath) ?? null;            
            let changeType: IEpisodeFile['changeType'] = 'unchanged';
            let previousFilePath: string | undefined = undefined;
            const renameOp = episodeOperations.find(op => op.type === 'rename' && op.content === filePath);
            
            if (renameOp) {
                changeType = 'renamed';
                previousFilePath = renameOp.path;
            } else if (contentBefore === null && contentAfter !== null) {
                changeType = restoredPaths.has(filePath) ? 'restored' : 'added';
            } else if (contentBefore !== null && contentAfter === null) {
                changeType = 'deleted';
            } else if (contentBefore !== contentAfter) {
                changeType = restoredPaths.has(filePath) ? 'restored' : 'modified';
            }

            if (contentBefore === null && contentAfter === null && changeType === 'unchanged') {
                continue;
            }

            // Режим «только изменения»: неизменные файлы не разбираются и не отправляются вовсе —
            // на эпизодах с сотней файлов это основная экономия времени.
            if (onlyChanges && changeType === 'unchanged') {
                continue;
            }

            // Файл в этом эпизоде не менялся, и его содержимое уже попало в более ранний эпизод:
            // не дублируем ни текст, ни разбор сущностей — карта возьмёт их из ближайшего такого эпизода
            if (changeType === 'unchanged' && fileContentSeen?.has(filePath)) {
                episodeFiles.push({
                    filePath,
                    trackId,
                    entities: [],
                    changeType,
                    contentAfter: '',
                    contentBefore: '',
                    lastModified: fileLastModifiedMap.get(filePath),
                    slim: true
                });
                continue;
            }

            let finalContent: string | null = null;
            let contentBeforeForCompare: string | null = null;

            if (changeType === 'restored') {
                finalContent = contentAfter;
                const deletionTime = await this.findFileDeletionTime(trackId, filePath, endTime);
                if (deletionTime !== null) {
                    const contentBeforeDeletion = await this.reconstructFileAtTime(trackId, filePath, deletionTime - 1);
                    contentBeforeForCompare = contentBeforeDeletion;
                } else {
                    contentBeforeForCompare = contentBefore;
                }
            } else if (changeType === 'deleted') {
                finalContent = contentBefore; 
                contentBeforeForCompare = contentBefore;
            } else {
                finalContent = contentAfter;
                contentBeforeForCompare = contentBefore;
            }

            let processedEntities: ICodeEntity[] = [];

            const cloneWithChangeType = (entity: ICodeEntity, ct: ICodeEntity['changeType']): ICodeEntity => ({
                ...entity,
                changeType: ct,
                children: Array.isArray(entity.children) ? entity.children.map(ch => cloneWithChangeType(ch, ct)) : []
            });

            const diffEntityLists = (listBefore: ICodeEntity[], listAfter: ICodeEntity[]): ICodeEntity[] => {
                const beforeMap = new Map<string, ICodeEntity[]>();
                listBefore.forEach(e => {
                    if (!beforeMap.has(e.signature)) { beforeMap.set(e.signature, []); }
                    beforeMap.get(e.signature)!.push(e);
                });

                const out: ICodeEntity[] = [];
                const addedCandidates: ICodeEntity[] = [];

                for (const rawAfter of listAfter) {
                    const entityAfter: ICodeEntity = {
                        ...rawAfter,
                        children: Array.isArray(rawAfter.children) ? [...rawAfter.children] : []
                    };
                    const candidates = beforeMap.get(entityAfter.signature);
                    const entityBefore = (candidates && candidates.length > 0) ? candidates.shift() : undefined;

                    if (!entityBefore) {
                        addedCandidates.push(entityAfter);
                    } else {
                        const contentA = this._normalizeEntityContent(entityBefore.content);
                        const contentB = this._normalizeEntityContent(entityAfter.content);

                        if (contentA !== contentB) {
                            entityAfter.changeType = 'modified';
                            entityAfter.contentBefore = entityBefore.content;
                            if ((entityBefore.children && entityBefore.children.length > 0) || (entityAfter.children && entityAfter.children.length > 0)) {
                                entityAfter.children = diffEntityLists(entityBefore.children || [], entityAfter.children || []);
                            }
                        } else {
                            entityAfter.changeType = 'unchanged';
                            if (entityAfter.children && entityAfter.children.length > 0) {
                                entityAfter.children = entityAfter.children.map(ch => cloneWithChangeType(ch, 'unchanged'));
                            }
                        }
                        out.push(entityAfter);
                    }
                }

                const deletedCandidates: ICodeEntity[] = [];
                for (const remainingList of beforeMap.values()) {
                    deletedCandidates.push(...remainingList);
                }

                const actuallyAdded: ICodeEntity[] = [];
                for (const addedEntity of addedCandidates) {
                    let bestMatch: ICodeEntity | null = null;
                    let bestScore = 0;
                    let bestMatchIndex = -1;

                    for (let i = 0; i < deletedCandidates.length; i++) {
                        const deletedEntity = deletedCandidates[i];
                        if (addedEntity.type !== deletedEntity.type) { continue; }
                        const normAdded = this._normalizeEntityContent(addedEntity.content);
                        const normDeleted = this._normalizeEntityContent(deletedEntity.content);
                        const maxLen = Math.max(normAdded.length, normDeleted.length);
                        const minLen = Math.min(normAdded.length, normDeleted.length);
                        if (maxLen > 0 && (maxLen - minLen) / maxLen > 0.5) {
                            continue;
                        }
                        const contentSim = this._calculateSimilarity(normAdded, normDeleted);
                        const nameDist = this._levenshteinDistance(addedEntity.label, deletedEntity.label);
                        const maxNameLen = Math.max(addedEntity.label.length, deletedEntity.label.length);
                        const nameSim = maxNameLen > 0 ? 1 - (nameDist / maxNameLen) : 1;
                        let score = 0;
                        if (contentSim > 0.9) { score = contentSim; }
                        else if (nameSim > 0.7 && contentSim > 0.5) { score = (nameSim + contentSim) / 2; }

                        if (score > 0.7 && score > bestScore) {
                            bestScore = score;
                            bestMatch = deletedEntity;
                            bestMatchIndex = i;
                        }
                    }

                    if (bestMatch && bestMatchIndex !== -1) {
                        addedEntity.changeType = 'renamed' as any;
                        addedEntity.contentBefore = bestMatch.content;
                        if ((bestMatch.children && bestMatch.children.length > 0) || (addedEntity.children && addedEntity.children.length > 0)) {
                            addedEntity.children = diffEntityLists(bestMatch.children || [], addedEntity.children || []);
                        }
                        out.push(addedEntity);
                        deletedCandidates.splice(bestMatchIndex, 1);
                    } else {
                        actuallyAdded.push(cloneWithChangeType(addedEntity, 'added'));
                    }
                }
                out.push(...actuallyAdded);
                for (const entityBefore of deletedCandidates) {
                    out.push(cloneWithChangeType(entityBefore, 'deleted'));
                }

                out.sort((a, b) => a.startLine - b.startLine);
                return out;
            };

            if (finalContent) {
                if (changeType === 'unchanged' && fileEntitiesCache && fileEntitiesCache.has(filePath)) {
                    processedEntities = fileEntitiesCache.get(filePath)!.map(entity => cloneWithChangeType(entity, 'unchanged'));
                } else {
                    const entitiesAfter = this._getParsedEntitiesCached(finalContent, filePath);
                    if (fileEntitiesCache) {
                        fileEntitiesCache.set(filePath, entitiesAfter);
                    }

                    if (changeType === 'deleted') {
                        processedEntities = entitiesAfter.map(entity => cloneWithChangeType(entity, 'deleted'));
                    } else if (changeType === 'added' || changeType === 'restored') {
                        processedEntities = entitiesAfter.map(entity => cloneWithChangeType(entity, 'added'));
                    } else if (changeType === 'unchanged') {
                        processedEntities = entitiesAfter.map(entity => cloneWithChangeType(entity, 'unchanged'));
                    } else {
                        const entitiesBeforeSourcePath = changeType === 'renamed' ? previousFilePath : filePath;
                        const entitiesBeforeContent = changeType === 'renamed'
                            ? stateBefore.get(entitiesBeforeSourcePath!) ?? null
                            : contentBeforeForCompare;

                        const entitiesBefore = entitiesBeforeContent ?
                            this._getParsedEntitiesCached(entitiesBeforeContent, entitiesBeforeSourcePath!) : [];

                        processedEntities = diffEntityLists(entitiesBefore, entitiesAfter);
                    }
                }
            }

            if (fileEntitiesCache && changeType === 'deleted') {
                fileEntitiesCache.delete(filePath);
            }

            episodeFiles.push({
                filePath,
                trackId,
                entities: processedEntities,
                changeType,
                contentAfter: finalContent || '',
                contentBefore: contentBeforeForCompare || '',
                lastModified: changeType !== 'unchanged' ? endTime : fileLastModifiedMap.get(filePath),
                previousFilePath
            });
            fileContentSeen?.add(filePath);
        }
        return episodeFiles;
    }

    private async findFileDeletionTime(trackId: string, filePath: string, maxTime: number): Promise<number | null> {
        try {
            const history = await this.getFileHistory(trackId, filePath);
            for (let i = history.length - 1; i >= 0; i--) {
                const version = history[i];
                if (version.timestamp <= maxTime && version.isDeleted) {
                    return version.timestamp;
                }
            }
            return null;
        } catch (error) {
            console.warn(`[findFileDeletionTime] Error finding deletion time for ${filePath}:`, error);
            return null;
        }
    }

    public clearBranchDeltaCache(): void {
        this.branchDeltaCache.clear();
        this.safeDeltasDirCache = undefined;
        this.validatedChunkPathCache.clear();
        // console.log('[HistoryService] In-memory branch delta cache cleared.');
    }

    public async reconstructTrackStateAtTime(trackId: string, timestamp: number): Promise<Map<string, string>> {
        const smartState = await this._reconstructSmartTrackStateAtTime(trackId, timestamp);
        const finalState = new Map<string, string>();
        for (const [path, state] of smartState.entries()) {
            if (state.status === 'present' || state.status === 'restored') {
                finalState.set(path, state.content || '');
            }
        }

        return finalState;
    }

    private _compareStatesToGenerateDelta(stateBefore: Map<string, string>, stateAfter: Map<string, string>): IOperation[] {
        const operations: IOperation[] = [];
        const allKeys = new Set([...stateBefore.keys(), ...stateAfter.keys()]);
        // console.log(`[EPISODE_DEBUG] Comparing states, all keys:`, Array.from(allKeys));

        for (const key of allKeys) {
            const beforeContent = stateBefore.get(key);
            const afterContent = stateAfter.get(key);

            // console.log(`[EPISODE_DEBUG] Processing key: ${key}`);
            // console.log(`[EPISODE_DEBUG] Before: ${beforeContent ? `exists (${beforeContent.length} chars)` : 'null'}`);
            // console.log(`[EPISODE_DEBUG] After: ${afterContent ? `exists (${afterContent.length} chars)` : 'null'}`);

            if (beforeContent === undefined && afterContent !== undefined) {
                // console.log(`[EPISODE_DEBUG] → CREATE operation for: ${key}`);
                operations.push({ type: 'create', path: key, content: afterContent });
            } else if (beforeContent !== undefined && afterContent === undefined) {
                // console.log(`[EPISODE_DEBUG] → DELETE operation for: ${key}`);
                operations.push({ type: 'delete', path: key });
            } else if (beforeContent !== afterContent && afterContent !== undefined && beforeContent !== undefined) {
                // console.log(`[EPISODE_DEBUG] → MODIFY operation for: ${key}`);
                const patch = CdiffService.createPatch(beforeContent, afterContent, CdiffOptions);
                operations.push({ type: 'patch', path: key, content: patch.join('\n') });
            } else {
                // console.log(`[EPISODE_DEBUG] → UNCHANGED for: ${key}`);
            }
        }

        // console.log(`[EPISODE_DEBUG] Generated ${operations.length} operations`);
        return operations;
    }

    private _applyDeltaOperations(baseState: Map<string, string>, delta: IOperation[], inPlace: boolean = false): Map<string, string> {
        const newState = inPlace ? baseState : new Map(baseState);
        for (const op of delta) {
            switch (op.type) {
                case 'restore':
                case 'modify':
                case 'create':
                    newState.set(op.path, op.content || '');
                    break;
                case 'delete':
                    newState.delete(op.path);
                    break;
                case 'patch':
                    const currentContent = newState.get(op.path);
                    if (currentContent !== undefined && op.content) {
                        const patchLines = op.content.split('\n');
                        const patched = CdiffService.applyPatch(currentContent, patchLines);
                        if (patched !== null) { // CdiffService returns null on failure
                            newState.set(op.path, patched);
                        }
                    }
                    break;
                case 'rename':
                    if (op.content && newState.has(op.path)) {
                        const content = newState.get(op.path)!;
                        newState.delete(op.path);
                        newState.set(op.content, content);
                    }
                    break;
            }
        }
        return newState;
    }


    public async getEvolutionMapData(
        progress?: (stage: string, done: number, total: number) => void
    ): Promise<{ episodes: IWorkEpisode[], mapNodes: IEvolutionMapNode[] }> {
        // console.log(`[EVO_DEBUG] (v8) getEvolutionMapData: STARTING BUILD...`);
        if (!this.trackService) { return { episodes: [], mapNodes: [] }; }

        this.loadEpisodesIndex();
        if (Object.keys(this.episodesIndex).length === 0 && this.pendingCommits.size === 0) {
            const allCommits = this.getAllCommits();
            if (allCommits.length > 0) {
                console.warn(`[Chronex Episodes] (v8) episodes_index.json is empty but commits exist. Triggering full history rebuild...`);
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: 'Chronex: Rebuilding history...',
                    cancellable: false
                }, (progress) => this._calculateAndSaveAllEpisodes(progress));
                this.loadEpisodesIndex();
            } else {
                // console.log(`[Chronex Episodes] (v8) No commits and no index. Starting fresh.`);
            }
        }

        const allEpisodesMeta: IEpisodeMetadata[] = Object.values(this.episodesIndex).flatMap(trackMeta => trackMeta.episodes);
        allEpisodesMeta.sort((a, b) => a.startTime - b.startTime);

        const finalWorkEpisodes: IWorkEpisode[] = [];
        const trackStates = new Map<string, Map<string, string>>();
        const fileEntitiesCache = new Map<string, ICodeEntity[]>();
        // пути, чьё содержимое уже вошло в какой-то эпизод: повторно текст не дублируем
        const fileContentSeen = new Set<string>();
        const allTracks = this.trackService.getTracks();
        const fileLastModifiedMap = new Map<string, number>();
        allTracks.forEach(track => {
            track.files.forEach(file => {
                fileLastModifiedMap.set(file.path, file.lastCommitTimestamp);
            });
        });

        let episodeNo = 0;
        for (const episodeMeta of allEpisodesMeta) {
            episodeNo++;
            if (episodeNo % 10 === 0) {
                // отдаём очередь событий: сборка идёт в потоке расширения, без передышки хост «залипает»
                await new Promise(resolve => setImmediate(resolve));
            }
            if (progress && episodeNo % 5 === 0) { progress('episodes', episodeNo, allEpisodesMeta.length); }
            const trackId = episodeMeta.trackId;
            let stateBefore: Map<string, string>;

            if (trackStates.has(trackId)) {
                stateBefore = trackStates.get(trackId)!;
            } else {
                const track = allTracks.find(t => t.id === trackId);
                if (track && track.parentId) {
                    stateBefore = await this.reconstructTrackStateAtTime(track.parentId, track.createdAt);
                } else {
                    stateBefore = new Map<string, string>();
                }
            }

            const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${episodeMeta.episodeId}.json`);
            if (!episodeFilePath) { continue; }
            let episodeDelta: IOperation[] = [];
            try {
                if (fs.existsSync(episodeFilePath)) {
                    episodeDelta = JSON.parse(fs.readFileSync(episodeFilePath, 'utf-8'));
                } else {
                    console.warn(`[EVO_DEBUG] (v8) Delta file not found for episode ${trackId}/${episodeMeta.episodeId}. Skipping.`);
                    continue;
                }
            } catch (e) {
                console.error(`Failed to process delta episode: ${episodeFilePath}`, e);
                continue;
            }

            // копию состояния делает сам _applyDeltaOperations — вторая копия здесь лишняя
            const stateAfter = this._applyDeltaOperations(stateBefore, episodeDelta);

            const episodeFiles = await this.processEpisodeFilesForTrack(
                trackId, stateBefore, stateAfter, episodeDelta, episodeMeta.endTime, fileLastModifiedMap, fileEntitiesCache, fileContentSeen
            );

            finalWorkEpisodes.push({
                episodeId: -1,
                startTime: episodeMeta.startTime,
                endTime: episodeMeta.endTime,
                trackId: episodeMeta.trackId,
                files: episodeFiles,
                // список сущностей дублировал бы файловый (57 МБ на большой истории) — карта берёт их из файлов
                entities: [],
            });

            trackStates.set(trackId, stateAfter);
        }
        const activeTrackId = this.trackService.getActiveTrackId();
        if (activeTrackId) {
            const pendingCommits = (this.pendingCommits.get(activeTrackId) || []).slice().sort((a, b) => a[0] - b[0]);
            // console.log(`[EVO_DEBUG] (v8) Found ${pendingCommits.length} pending commits for ONE virtual episode.`);

            if (pendingCommits.length > 0) {
                const startTime = pendingCommits[0][0];
                const endTime = pendingCommits[pendingCommits.length - 1][0];

                const smartHistoryState = await this._reconstructSmartTrackStateAtTime(activeTrackId, startTime - 1);

                const stateBeforeVirtual = new Map<string, string>();
                for (const [path, state] of smartHistoryState.entries()) {
                    if (state.status === 'present' || state.status === 'restored') {
                        stateBeforeVirtual.set(path, state.content || '');
                    }
                }

                // console.log(`[EVO_DEBUG] (v8.2) Starting virtual render. smartHistoryState (before) has ${smartHistoryState.size} files (incl. deleted).`);

                for (const commit of pendingCommits) {
                    this._applyCommitToState(smartHistoryState, commit);
                }

                const stateAfterVirtual = new Map<string, string>();
                for (const [path, state] of smartHistoryState.entries()) {
                    if (state.status === 'present' || state.status === 'restored') {
                        stateAfterVirtual.set(path, state.content || '');
                    }
                }

                const virtualDelta = this._compareStatesToGenerateDelta(stateBeforeVirtual, stateAfterVirtual);
                const correctedDelta = await this._correctDeltaForVirtualEpisode(pendingCommits, virtualDelta);

                const episodeFiles = await this.processEpisodeFilesForTrack(
                    activeTrackId, stateBeforeVirtual, stateAfterVirtual, correctedDelta, endTime, fileLastModifiedMap, fileEntitiesCache, fileContentSeen
                );

                if (episodeFiles.length > 0 || correctedDelta.length > 0) {

                    finalWorkEpisodes.push({
                        episodeId: -1,
                        startTime: startTime,
                        endTime: endTime,
                        trackId: activeTrackId,
                        files: episodeFiles,
                        entities: []   // файловый список и есть источник сущностей
                    });
                    // console.log(`[EVO_DEBUG] (v8) Added ONE virtual episode with ${episodeFiles.length} files.`);
                } else {
                    // console.log(`[EVO_DEBUG] (v8) Skipping empty virtual episode.`);
                }
            }
        }

        finalWorkEpisodes.forEach(episode => {
            const track = allTracks.find(t => t.id === episode.trackId);
            if (track && episode.startTime < track.createdAt) {
                episode.startTime = track.createdAt;
            }
        });

        finalWorkEpisodes.sort((a, b) => a.startTime - b.startTime);

        finalWorkEpisodes.forEach((episode, index) => {
            episode.episodeId = index;
        });

        if (progress) { progress('nodes', 0, 1); }
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const nodes: IEvolutionMapNode[] = [];
        for (const track of allTracks) {
            nodes.push({
                id: `track_start_${track.id}`, type: 'TRACK_START', timestamp: track.createdAt,
                trackId: track.id, label: isRu ? `Начало трека '${track.name}'` : `Track '${track.name}' started`, parentId: track.parentId,
                activityPeriods: track.activityPeriods || []
            });
            for (const checkpoint of track.checkpoints) {
                nodes.push({
                    id: `checkpoint_${checkpoint.id}`, type: 'CHECKPOINT', timestamp: checkpoint.createdAt,
                    trackId: checkpoint.trackId, label: isRu ? `Контрольная точка: ${checkpoint.name}` : `Checkpoint: ${checkpoint.name}`, data: { checkpointId: checkpoint.id }
                });
            }
        }

        finalWorkEpisodes.forEach((episode) => {
            nodes.push({
                id: `episode_${episode.startTime}_${episode.trackId}`,
                type: 'EPISODE_START',
                timestamp: episode.startTime,
                trackId: episode.trackId,
                label: isRu ? `Эпизод ${episode.episodeId + 1}` : `Episode ${episode.episodeId + 1}`,
                data: {
                    episodeId: episode.episodeId,
                    startTime: episode.startTime,
                    endTime: episode.endTime
                }
            });
        });

        const sortedNodes = nodes.sort((a, b) => a.timestamp - b.timestamp);
        // console.log(`[CHRONEX DEBUG | getEvolutionMapData] (v8) ==> END - Total episodes built: ${finalWorkEpisodes.length}, Total map nodes: ${sortedNodes.length}`);

        return {
            episodes: finalWorkEpisodes,
            mapNodes: sortedNodes
        };
    }

    // ---- Карта эволюции: навигация из манифеста, содержимое эпизода по клику ----
    // Полная сборка (состояния + разбор сущностей по всем эпизодам) держит поток расширения
    // секундами и на большой истории подвешивает весь хост. Поэтому карта строится в два шага:
    // манифест читает только дельты (пути и характер изменений), а эпизод считается по запросу.

    private static readonly REPLAY_KEYFRAME_INTERVAL = 3;
    private static readonly ENTITY_CACHE_MAX_SIZE = 2000;

    private manifestCache: IEpisodeManifest[] | null = null;
    private rawEpisodeMetaByKey = new Map<string, IEpisodeMetadata>();
    private deltaCache = new Map<string, IOperation[]>();
    private replayKeyframes = new Map<string, Array<{ ordinal: number; state: Map<string, string> }>>();
    private lastEpisodeCache = new Map<string, { ordinal: number; stateBefore: Map<string, string>; stateAfter: Map<string, string>; ops: IOperation[] }>();
    private parsedEntitiesCache = new Map<string, ICodeEntity[]>();

    private _fastStringHash(str: string): string {
        let h1 = 0xdeadbeef ^ str.length;
        let h2 = 0x41c6ce57 ^ str.length;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (h2 >>> 0).toString(36) + '-' + (h1 >>> 0).toString(36);
    }

    private _getParsedEntitiesCached(content: string, filePath: string): ICodeEntity[] {
        const key = `${filePath}\0${content.length}:${this._fastStringHash(content)}`;
        const cached = this.parsedEntitiesCache.get(key);
        if (cached) {
            return cached;
        }
        const parsed = this.parserService.getEntities(content, filePath);
        if (this.parsedEntitiesCache.size >= HistoryService.ENTITY_CACHE_MAX_SIZE) {
            const oldestKey = this.parsedEntitiesCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.parsedEntitiesCache.delete(oldestKey);
            }
        }
        this.parsedEntitiesCache.set(key, parsed);
        return parsed;
    }

    private _deltaPath(trackId: string, episodeId: number): string | null {
        return resolveSafeSubpath(this.episodesDir, trackId, `${episodeId}.json`);
    }

    private _readDelta(trackId: string, episodeId: number): IOperation[] | null {
        const cacheKey = `${trackId}:${episodeId}`;
        const cached = this.deltaCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }
        const deltaPath = this._deltaPath(trackId, episodeId);
        if (!deltaPath) { return null; }
        try {
            if (!fs.existsSync(deltaPath)) { return null; }
            const parsed = JSON.parse(fs.readFileSync(deltaPath, 'utf-8')) as IOperation[];
            this.deltaCache.set(cacheKey, parsed);
            return parsed;
        } catch (e) {
            console.error(`[EvolutionManifest] Дельта не прочитана: ${trackId}/${episodeId}`, e);
            return null;
        }
    }

    private _changeTypeOf(op: IOperation): IEpisodeManifestFile['changeType'] {
        switch (op.type) {
            case 'create':
            case 'copy': return 'added';
            case 'restore': return 'restored';
            case 'delete': return 'deleted';
            case 'rename': return 'renamed';
            default: return 'modified';
        }
    }

    /** Навигация карты: эпизоды, их файлы и узлы. Текста файлов и разбора сущностей здесь нет. */
    public getEvolutionManifest(progress?: (stage: string, done: number, total: number) => void): { episodes: IEpisodeManifest[]; mapNodes: IEvolutionMapNode[] } {
        this.loadEpisodesIndex();
        this.rawEpisodeMetaByKey.clear();

        // Время рождения трека — нижняя граница времени его эпизодов: первый эпизод дочернего трека
        // не должен вставать в навигации выше узла «начало трека», иначе ветка уходит не в ту точку.
        const tracks = this.trackService.getTracks();
        const trackCreatedAt = new Map<string, number>();
        tracks.forEach(track => trackCreatedAt.set(track.id, track.createdAt));

        // Внутри каждого трека эпизоды ДОЛЖНЫ сохранять строгий порядок создания (episodeId),
        // даже если у старого сбойного эпизода startTime оказался раньше предыдущего endTime.
        const orderedMetas: Array<{ meta: IEpisodeMetadata; displayStartTime: number; isOverlapping: boolean }> = [];
        for (const trackMeta of Object.values(this.episodesIndex)) {
            const trackEps = [...(trackMeta.episodes || [])].sort((a, b) => a.episodeId - b.episodeId);
            const createdAt = trackCreatedAt.get(trackMeta.trackId);
            let prevEndTime = createdAt ?? 0;

            for (let i = 0; i < trackEps.length; i++) {
                const meta = trackEps[i];
                this.rawEpisodeMetaByKey.set(`${meta.trackId}::${meta.episodeId}`, meta);
                const isOverlapping = i > 0 && meta.startTime < prevEndTime;
                let displayStartTime = meta.startTime;
                if (createdAt !== undefined && displayStartTime < createdAt) {
                    displayStartTime = createdAt;
                }
                if (isOverlapping) {
                    displayStartTime = Math.max(prevEndTime, meta.endTime);
                }
                orderedMetas.push({ meta, displayStartTime, isOverlapping });
                prevEndTime = Math.max(prevEndTime, meta.endTime);
            }
        }

        orderedMetas.sort((a, b) => {
            if (a.displayStartTime !== b.displayStartTime) {
                return a.displayStartTime - b.displayStartTime;
            }
            if (a.meta.trackId === b.meta.trackId) {
                return a.meta.episodeId - b.meta.episodeId;
            }
            return a.meta.endTime - b.meta.endTime;
        });

        const episodes: IEpisodeManifest[] = [];
        orderedMetas.forEach(({ meta, displayStartTime }, index) => {
            if (progress && index % 25 === 0) { progress('manifest', index, orderedMetas.length); }
            const files = new Map<string, IEpisodeManifestFile>();
            const ops = this._readDelta(meta.trackId, meta.episodeId);
            if (ops) {
                for (const op of ops) {
                    const targetPath = op.type === 'rename' ? (op.content || op.path) : op.path;
                    if (!targetPath) { continue; }
                    files.set(targetPath, {
                        filePath: targetPath,
                        trackId: meta.trackId,
                        changeType: this._changeTypeOf(op),
                        previousFilePath: op.type === 'rename' ? op.path : undefined
                    });
                }
            }
            episodes.push({
                index,
                sourceEpisodeId: meta.episodeId,
                trackId: meta.trackId,
                startTime: displayStartTime,
                endTime: meta.endTime,
                files: [...files.values()]
            });
        });

        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const nodes: IEvolutionMapNode[] = [];
        for (const track of tracks) {
            nodes.push({
                id: `track_start_${track.id}`, type: 'TRACK_START', timestamp: track.createdAt,
                trackId: track.id, label: isRu ? `Начало трека '${track.name}'` : `Track '${track.name}' started`,
                parentId: track.parentId, color: track.color, activityPeriods: track.activityPeriods || []
            });
            for (const checkpoint of track.checkpoints || []) {
                nodes.push({
                    id: `checkpoint_${checkpoint.id}`, type: 'CHECKPOINT', timestamp: checkpoint.createdAt, trackId: checkpoint.trackId,
                    label: isRu ? `Контрольная точка: ${checkpoint.name}` : `Checkpoint: ${checkpoint.name}`,
                    data: { checkpointId: checkpoint.id }
                });
            }
        }
        episodes.forEach(ep => nodes.push({
            id: `episode_${ep.startTime}_${ep.trackId}`, type: 'EPISODE_START', timestamp: ep.startTime, trackId: ep.trackId,
            label: isRu ? `Эпизод ${ep.index + 1}` : `Episode ${ep.index + 1}`,
            data: { episodeId: ep.index, startTime: ep.startTime, endTime: ep.endTime }
        }));

        this.manifestCache = episodes;
        this.deltaCache.clear();
        this.replayKeyframes.clear();
        this.lastEpisodeCache.clear();
        return { episodes, mapNodes: nodes.sort((a, b) => a.timestamp - b.timestamp) };
    }

    /** Файлы одного эпизода с текстом и разбором. Состояние трека проигрывается с опорными снапшотами (keyframes). */
    public async getEpisodeFiles(
        index: number,
        onlyChanges: boolean = true,
        onProgress?: (stage: 'replay' | 'parse', done: number, total: number) => void
    ): Promise<IEpisodeFile[]> {
        const manifest = this.manifestCache;
        const ep = manifest?.[index];
        if (!manifest || !ep) { return []; }

        const trackEpisodes = manifest
            .filter(e => e.trackId === ep.trackId)
            .sort((a, b) => a.sourceEpisodeId - b.sourceEpisodeId);
        const ordinal = trackEpisodes.findIndex(e => e.index === ep.index);
        if (ordinal < 0) { return []; }

        const tracks = this.trackService.getTracks();
        const fileLastModifiedMap = new Map<string, number>();
        tracks.forEach(track => track.files.forEach(f => fileLastModifiedMap.set(f.path, f.lastCommitTimestamp)));

        // Повторный запрос того же эпизода (например, переключение «только изменения» ↔ «все файлы»)
        const lastCached = this.lastEpisodeCache.get(ep.trackId);
        if (lastCached && lastCached.ordinal === ordinal) {
            onProgress?.('parse', 0, Math.max(1, lastCached.stateAfter.size));
            await new Promise(resolve => setImmediate(resolve));
            return this.processEpisodeFilesForTrack(
                ep.trackId, lastCached.stateBefore, lastCached.stateAfter, lastCached.ops, ep.endTime, fileLastModifiedMap, undefined, undefined, onlyChanges
            );
        }

        let keyframes = this.replayKeyframes.get(ep.trackId);
        if (!keyframes) {
            keyframes = [];
            this.replayKeyframes.set(ep.trackId, keyframes);
        }

        const saveKeyframeIfMissing = (ord: number, st: Map<string, string>) => {
            if (!keyframes!.some(kf => kf.ordinal === ord)) {
                keyframes!.push({ ordinal: ord, state: new Map(st) });
            }
        };

        const isOverlapEpisode = (ord: number): boolean => {
            if (ord <= 0) { return false; }
            const cur = trackEpisodes[ord];
            const prev = trackEpisodes[ord - 1];
            const rawMeta = this.rawEpisodeMetaByKey.get(`${cur.trackId}::${cur.sourceEpisodeId}`);
            return Boolean(prev && rawMeta && rawMeta.startTime < prev.endTime);
        };

        // Выбираем ближайший keyframe строго до целевого эпизода (или последний кэшированный, если он ближе)
        let startOrdinal = -2;
        let startState: Map<string, string> | null = null;
        for (const kf of keyframes) {
            if (kf.ordinal < ordinal && kf.ordinal > startOrdinal) {
                startOrdinal = kf.ordinal;
                startState = kf.state;
            }
        }
        if (lastCached && lastCached.ordinal < ordinal && lastCached.ordinal > startOrdinal) {
            startOrdinal = lastCached.ordinal;
            startState = lastCached.stateAfter;
        }

        // Оптимизация: если между startOrdinal и ordinal есть перекрывающиеся legacy-эпизоды,
        // каждый из которых всё равно полностью заменяет состояние через reconstructTrackStateAtTime,
        // прыгаем сразу к ПОСЛЕДНЕМУ такому эпизоду (< ordinal) и реконструируем состояние ровно 1 раз
        // (вместо 10+ полных реконструкций с самого начала трека!).
        let lastOverlapBeforeTarget = -1;
        const scanFloor = Math.max(1, startOrdinal + 1);
        for (let k = ordinal - 1; k >= scanFloor; k--) {
            if (isOverlapEpisode(k)) {
                lastOverlapBeforeTarget = k;
                break;
            }
        }

        if (lastOverlapBeforeTarget >= 0) {
            onProgress?.('replay', 0, Math.max(1, ordinal - lastOverlapBeforeTarget));
            await new Promise(resolve => setImmediate(resolve));
            const overlapItem = trackEpisodes[lastOverlapBeforeTarget];
            const exactState = await this.reconstructTrackStateAtTime(overlapItem.trackId, overlapItem.endTime);
            saveKeyframeIfMissing(lastOverlapBeforeTarget, exactState);
            startOrdinal = lastOverlapBeforeTarget;
            startState = exactState;
        } else if (!startState) {
            const track = tracks.find(t => t.id === ep.trackId);
            const base = track && track.parentId
                ? await this.reconstructTrackStateAtTime(track.parentId, track.createdAt)
                : new Map<string, string>();
            saveKeyframeIfMissing(-1, base);
            startOrdinal = -1;
            startState = base;
        }

        const workingState = new Map(startState);
        let stateBefore: Map<string, string> = workingState;
        let stateAfter: Map<string, string> = workingState;
        let ops: IOperation[] = [];

        const totalReplaySteps = Math.max(1, ordinal - startOrdinal);
        onProgress?.('replay', 0, totalReplaySteps);
        await new Promise(resolve => setImmediate(resolve));

        for (let k = startOrdinal + 1; k <= ordinal; k++) {
            const item = trackEpisodes[k];
            const isOverlappingLegacy = isOverlapEpisode(k);

            if (k === ordinal) {
                if (k > 0) {
                    saveKeyframeIfMissing(k - 1, workingState);
                }
                stateBefore = workingState;
                if (isOverlappingLegacy) {
                    stateAfter = await this.reconstructTrackStateAtTime(item.trackId, item.endTime);
                    ops = this._compareStatesToGenerateDelta(stateBefore, stateAfter);
                } else {
                    const delta = this._readDelta(item.trackId, item.sourceEpisodeId) || [];
                    ops = delta;
                    stateAfter = this._applyDeltaOperations(stateBefore, delta, false);
                }
                if (k % HistoryService.REPLAY_KEYFRAME_INTERVAL === 0) {
                    saveKeyframeIfMissing(k, stateAfter);
                }
            } else {
                const delta = this._readDelta(item.trackId, item.sourceEpisodeId) || [];
                this._applyDeltaOperations(workingState, delta, true);
                if (k % HistoryService.REPLAY_KEYFRAME_INTERVAL === 0 || k === ordinal - 1) {
                    saveKeyframeIfMissing(k, workingState);
                }
            }
            const stepDone = k - startOrdinal;
            if (stepDone % 10 === 0 || k === ordinal) {
                onProgress?.('replay', stepDone, totalReplaySteps);
                await new Promise(resolve => setImmediate(resolve));
            }
        }

        this.lastEpisodeCache.set(ep.trackId, { ordinal, stateBefore, stateAfter, ops });

        onProgress?.('parse', 0, Math.max(1, stateAfter.size));
        await new Promise(resolve => setImmediate(resolve));

        return this.processEpisodeFilesForTrack(
            ep.trackId, stateBefore, stateAfter, ops, ep.endTime, fileLastModifiedMap, undefined, undefined, onlyChanges
        );
    }

    public async performSearch(query: string): Promise<any[]> {
        return this.indexingService.search(query);
    }

    // HistoryService.ts

    public async getElementHistory(filePath: string, identifier: string, occurrenceIndex: number = 0): Promise<IElementVersion[]> {
        console.log(`[HistoryService] getElementHistory START. File: ${filePath}, Sig: "${identifier}", Index: ${occurrenceIndex}`);

        // 1. Ищем все записи в индексе, соответствующие этому имени
        const results = await this.indexingService.search(identifier);
        console.log(`[HistoryService] Index search returned ${results.length} total records for "${identifier}".`);

        // 2. Фильтруем только для нужного файла
        // Важно: нормализуем пути, чтобы избежать проблем с слешами
        const normalizedTarget = normalizePath(filePath);
        const recordsInFile = results.filter(r => normalizePath(r.filePath) === normalizedTarget);

        console.log(`[HistoryService] Records matching file "${normalizedTarget}": ${recordsInFile.length}`);

        let record: any = null;

        if (recordsInFile.length === 0) {
            console.warn(`[HistoryService] No index records found for "${identifier}" in "${normalizedTarget}". Falling back to direct file history scan.`);
            const activeTrackId = this.trackService.getActiveTrackId() || this.trackService.getRootTrack()?.id;
            if (!activeTrackId) {
                return [];
            }
            const fullFileHistory = await this.getFileHistory(activeTrackId, normalizedTarget);
            if (fullFileHistory.length === 0) {
                return [];
            }
            const fallbackTrackName = this.trackService.findTrackById(this.trackService.getRootTrack(), activeTrackId)?.name || activeTrackId;
            const fallbackHistory: IElementVersion[] = [];
            let lastContent: string | null = null;
            const flattenAll = (list: ICodeEntity[]): ICodeEntity[] => {
                const out: ICodeEntity[] = [];
                for (const ent of list) {
                    out.push(ent);
                    if (ent.children && ent.children.length > 0) {
                        out.push(...flattenAll(ent.children));
                    }
                }
                return out;
            };

            for (let idx = 0; idx < fullFileHistory.length; idx++) {
                if (idx > 0 && idx % 5 === 0) {
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                const fv = fullFileHistory[idx];
                if (!fv.content) { continue; }
                const allEnts = flattenAll(this.parserService.getEntities(fv.content, normalizedTarget));
                const matches = allEnts.filter(e =>
                    e.label === identifier ||
                    e.signature === identifier
                );
                const chosen = matches[occurrenceIndex] || matches[0];
                if (chosen && chosen.content !== lastContent) {
                    fallbackHistory.push({
                        timestamp: fv.timestamp,
                        trackId: activeTrackId,
                        trackName: fallbackTrackName,
                        changeType: lastContent === null ? 'added' : 'modified',
                        content: chosen.content,
                        signature: chosen.signature
                    });
                    lastContent = chosen.content;
                }
            }
            return fallbackHistory;
        } else if (recordsInFile.length === 1) {
            record = recordsInFile[0];
            console.log(`[HistoryService] Single match found. StableId: ${record.stableId}`);
        } else {
            // КОМПЛЕКСНОЕ РЕШЕНИЕ:
            // Если дубликатов несколько, сортируем их топологически по последней известной позиции
            recordsInFile.sort((a, b) => {
                const verA = a.versions[a.versions.length - 1];
                const verB = b.versions[b.versions.length - 1];
                // Если entity удалена, startLine может быть старым, но порядок обычно сохраняется по timestamp создания
                // Лучше всего сортировать по startLine последней версии
                return (verA ? verA.startLine : 0) - (verB ? verB.startLine : 0);
            });
            
            // Логируем кандидатов для отладки
            recordsInFile.forEach((r, idx) => {
                const lastVer = r.versions[r.versions.length - 1];
                console.log(`   [Candidate ${idx}] ID: ${r.stableId}, Line: ${lastVer?.startLine}, Status: ${lastVer?.changeType}`);
            });

            // Берем нужный по счету
            record = recordsInFile[occurrenceIndex];
            
            if (!record) {
                console.warn(`[HistoryService] Requested index ${occurrenceIndex} is out of bounds (max ${recordsInFile.length - 1}). Fallback to last.`);
                record = recordsInFile[recordsInFile.length - 1];
            }
            console.log(`[HistoryService] Selected candidate #${occurrenceIndex} -> StableId: ${record.stableId}`);
        }

        // Собираем версии из выбранного record, а также добираем версии с тем же identifier,
        // которые могли оказаться в другом record из-за старых шардов с ложным rename
        const idEscapedPre = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const idWordRePre = new RegExp(`\\b${idEscapedPre}\\b`);
        const matchesReqPre = (sig: string) => sig === identifier || idWordRePre.test(sig);

        const versionsToProcess: Array<{ version: any; filePath: string }> = [];
        const seenVerKeys = new Set<string>();
        const pushVer = (ver: any, fp: string) => {
            const key = `${ver.timestamp}:${ver.trackId}:${ver.signature}`;
            if (!seenVerKeys.has(key)) {
                seenVerKeys.add(key);
                versionsToProcess.push({ version: ver, filePath: fp });
            }
        };

        for (const v of record.versions) {
            pushVer(v, record.filePath);
        }
        if (recordsInFile.length > 1) {
            for (const otherRec of recordsInFile) {
                if (otherRec === record) { continue; }
                for (const v of otherRec.versions) {
                    if (matchesReqPre(v.signature)) {
                        pushVer(v, otherRec.filePath);
                    }
                }
            }
        }
        versionsToProcess.sort((a, b) => a.version.timestamp - b.version.timestamp);

        const history: IElementVersion[] = [];
        const fileHistoryByTrack = new Map<string, IHistoricalVersion[]>();
        const trackNameCache = new Map<string, string>();
        const rootTrack = this.trackService.getRootTrack();

        // 3. Собираем историю (кешируем getFileHistory по trackId, чтобы не реконструировать весь файл заново на каждой версии)
        for (let i = 0; i < versionsToProcess.length; i++) {
            const version = versionsToProcess[i].version;
            const versionFilePath = versionsToProcess[i].filePath;
            if (i > 0) {
                await new Promise<void>(resolve => setImmediate(resolve));
            }
            let versionContent = "";

            if ((version as any).content) {
                versionContent = (version as any).content;
            } else {
                // Пытаемся восстановить контент
                const timestampToReconstruct = version.changeType === 'deleted' ? version.timestamp - 1 : version.timestamp;
                try {
                    const cacheKey = `${version.trackId}::${versionFilePath}`;
                    let fullHistory = fileHistoryByTrack.get(cacheKey);
                    if (!fullHistory) {
                        fullHistory = await this.getFileHistory(version.trackId, versionFilePath);
                        fileHistoryByTrack.set(cacheKey, fullHistory);
                    }

                    let fileContent: string | null = null;
                    for (let h = fullHistory.length - 1; h >= 0; h--) {
                        if (fullHistory[h].timestamp <= timestampToReconstruct) {
                            fileContent = fullHistory[h].content;
                            break;
                        }
                    }

                    if (fileContent) {
                        const entities = this.parserService.getEntities(fileContent, versionFilePath);
                        
                        // Ищем сущность.
                        // Для точности проверяем сигнатуру И примерное положение, 
                        // т.к. в старой версии файла порядок мог быть другим, но мы надеемся на уникальность контента или близость.
                        const targetEntity = entities.find(e => 
                            e.signature === version.signature && 
                            Math.abs(e.startLine - version.startLine) < 50 // Увеличил допуск
                        ) || entities.find(e => e.signature === version.signature);

                        if (targetEntity) {
                            versionContent = targetEntity.content;
                        } else {
                             // console.log(`[HistoryService] Content reconstruction: Entity not found in parsed file at ${timestampToReconstruct}`);
                        }
                    }
                } catch (e) {
                    console.error(`[HistoryService] Failed to reconstruct content for ver ${version.timestamp}`, e);
                }
            }

            let trackName = trackNameCache.get(version.trackId);
            if (!trackName) {
                trackName = this.trackService.findTrackById(rootTrack, version.trackId)?.name || String(version.trackId);
                trackNameCache.set(version.trackId, trackName);
            }

            history.push({
                timestamp: version.timestamp,
                trackId: version.trackId,
                trackName: trackName,
                changeType: version.changeType,
                content: versionContent || "// Content not available",
                signature: version.signature
            });
        }

        fileHistoryByTrack.clear();
        history.sort((a, b) => a.timestamp - b.timestamp);

        // Sanitize legacy shard false-renames against the actual requested identifier:
        // keep versions matching the requested identifier OR genuinely renamed versions with similar body (>= 0.35 Jaccard)
        const idEscaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const idWordRe = new RegExp(`\\b${idEscaped}\\b`);
        const matchesRequested = (sig: string) => sig === identifier || idWordRe.test(sig);
        const anchor = [...history].reverse().find(h => matchesRequested(h.signature) && h.content && h.content !== '// Content not available')
            || [...history].reverse().find(h => matchesRequested(h.signature));

        const cleanedHistory: IElementVersion[] = [];
        const extractTokens = (txt: string) => new Set((txt || '').match(/[a-zA-Z_$][a-zA-Z0-9_$]{2,}/g) || []);
        const anchorTokens = anchor ? extractTokens(anchor.content) : null;

        for (const item of history) {
            if (anchor && !matchesRequested(item.signature)) {
                if (anchorTokens && anchorTokens.size > 0 && item.content && item.content !== '// Content not available') {
                    const itemTokens = extractTokens(item.content);
                    let inter = 0;
                    for (const t of anchorTokens) { if (itemTokens.has(t)) { inter++; } }
                    const union = anchorTokens.size + itemTokens.size - inter;
                    const sim = union > 0 ? inter / union : 0;
                    if (sim < 0.35) {
                        continue;
                    }
                } else {
                    continue;
                }
            }
            const prev = cleanedHistory.length > 0 ? cleanedHistory[cleanedHistory.length - 1] : null;
            if (item.changeType === 'renamed' && (!prev || item.signature === prev.signature)) {
                item.changeType = prev ? 'modified' : 'added';
            }
            // Пропускаем дубликаты без реальных изменений тела (например, когда функция просто сдвинулась по строкам)
            if (
                prev &&
                item.changeType !== 'deleted' &&
                prev.changeType !== 'deleted' &&
                item.signature === prev.signature &&
                this._normalizeEntityContent(item.content) === this._normalizeEntityContent(prev.content)
            ) {
                continue;
            }
            cleanedHistory.push(item);
        }

        console.log(`[HistoryService] Returning ${cleanedHistory.length} history items.`);
        return cleanedHistory;
    }

    private async _createAndSaveEpisode(
        params: {
            trackId: string;
            startTime: number;
            endTime: number;
            commits: TCommitTuple[];
            type: 'delta' | 'virtual' | 'split';
            parentTrackId?: string;
            fileLastModifiedMap?: Map<string, number>;
        }
    ): Promise<IEpisodeMetadata | null> {

        const { trackId, startTime, endTime, commits, type, parentTrackId, fileLastModifiedMap } = params;

        // console.log(`[EPISODE_DEBUG] === START Creating ${type} episode ===`);
        // console.log(`[EPISODE_DEBUG] Track: ${trackId}, Time: ${new Date(startTime).toISOString()} - ${new Date(endTime).toISOString()}`);
        // console.log(`[EPISODE_DEBUG] Commits count: ${commits.length}`);

        if (startTime >= endTime) {
            console.warn(`[EPISODE_DEBUG] ❌ INVALID time range: ${startTime} >= ${endTime}`);
            return null;
        }

        // console.log(`[EPISODE_DEBUG] Getting states...`);
        const { stateBefore, stateAfter } = await this._getEpisodeStates(trackId, startTime, endTime, type, parentTrackId);

        // console.log(`[EPISODE_DEBUG] StateBefore size: ${stateBefore?.size || 0}`);
        // console.log(`[EPISODE_DEBUG] StateAfter size: ${stateAfter?.size || 0}`);

        if (stateBefore === null || stateAfter === null) {
            console.warn(`[EPISODE_DEBUG] ❌ FAILED to get states`);
            return null;
        }

        // console.log(`[EPISODE_DEBUG] StateBefore files:`, Array.from(stateBefore.keys()));
        // console.log(`[EPISODE_DEBUG] StateAfter files:`, Array.from(stateAfter.keys()));

        // console.log(`[EPISODE_DEBUG] Generating delta...`);
        const rawDelta = this._compareStatesToGenerateDelta(stateBefore, stateAfter);
        // console.log(`[EPISODE_DEBUG] Raw delta operations: ${rawDelta.length}`);
        // console.log(`[EPISODE_DEBUG] Raw delta:`, rawDelta.map(op => ({ type: op.type, path: op.path })));

        // console.log(`[EPISODE_DEBUG] Correcting delta...`);
        const correctedDelta = await this._correctDeltaOperations({
            operations: rawDelta,
            trackId,
            commits,
            startTime,
            stateBefore,
            stateAfter
        });
        // console.log(`[EPISODE_DEBUG] Corrected delta operations: ${correctedDelta.length}`);

        // console.log(`[EPISODE_DEBUG] Creating episode files...`);
        const episodeFiles = await this._createEpisodeFiles({
            trackId,
            stateBefore,
            stateAfter,
            operations: correctedDelta,
            endTime,
            fileLastModifiedMap: fileLastModifiedMap || new Map()
        });
        // console.log(`[EPISODE_DEBUG] Episode files created: ${episodeFiles.length}`);

        // console.log(`[EPISODE_DEBUG] Saving episode data...`);
        const result = this._saveEpisodeData({
            trackId,
            startTime,
            endTime,
            operations: correctedDelta,
            episodeFiles,
            type
        });

        // console.log(`[EPISODE_DEBUG] === END Episode creation: ${result ? 'SUCCESS' : 'FAILED'} ===`);
        return result;
    }

    private _shouldSplitEpisode(commits: TCommitTuple[]): { shouldSplit: boolean; splitIndex?: number } {

        const fileEvents: Array<{
            commitIndex: number;
            filePath: string;
            eventType: 'CREATE' | 'MODIFY' | 'DELETE' | 'RESTORE' | 'RENAME' | 'COPY';
            timestamp: number;
        }> = [];

        for (let commitIndex = 0; commitIndex < commits.length; commitIndex++) {
            const commit = commits[commitIndex];

            for (const change of commit[2]) {
                const eventType = change[0];
                const timestamp = commit[0];

                if (eventType === 'RENAME') {
                    const oldPath = change[1];
                    const newPath = change[2];

                    fileEvents.push({
                        commitIndex,
                        filePath: oldPath,
                        eventType: 'DELETE',
                        timestamp
                    });

                    fileEvents.push({
                        commitIndex,
                        filePath: newPath,
                        eventType: 'CREATE',
                        timestamp
                    });

                } else if (eventType === 'COPY') {
                    const sourcePath = change[1];
                    const targetPath = change[2];

                    fileEvents.push({
                        commitIndex,
                        filePath: targetPath,
                        eventType: 'CREATE',
                        timestamp
                    });

                } else if (eventType === 'CREATE' || eventType === 'MODIFY' ||
                    eventType === 'DELETE' || eventType === 'RESTORE') {

                    fileEvents.push({
                        commitIndex,
                        filePath: change[1],
                        eventType,
                        timestamp
                    });
                }
            }
        }

        const eventsByFile = new Map<string, typeof fileEvents>();
        for (const event of fileEvents) {
            if (!eventsByFile.has(event.filePath)) {
                eventsByFile.set(event.filePath, []);
            }
            eventsByFile.get(event.filePath)!.push(event);
        }

        // console.log(`[EPISODE_SPLIT] Events by file:`, Object.fromEntries(eventsByFile));

        for (const [filePath, events] of eventsByFile.entries()) {
            events.sort((a, b) => a.timestamp - b.timestamp);
            // console.log(`[EPISODE_SPLIT] Analyzing ${filePath}:`, events.map(e => e.eventType));

            for (let i = 0; i < events.length - 1; i++) {
                const current = events[i];
                const next = events[i + 1];

                const isCriticalTransition =
                    ((current.eventType === 'CREATE' || current.eventType === 'MODIFY') && next.eventType === 'DELETE') ||
                    (current.eventType === 'DELETE' && next.eventType === 'RESTORE') ||
                    (current.eventType === 'RESTORE' && next.eventType === 'DELETE');

                // console.log(`[EPISODE_SPLIT] ${filePath}: ${current.eventType} → ${next.eventType} = ${isCriticalTransition}`);

                if (isCriticalTransition) {
                    // console.log(`[EPISODE_SPLIT] CRITICAL: Splitting at commit index ${current.commitIndex}`);
                    return { shouldSplit: true, splitIndex: current.commitIndex };
                }
            }
        }

        // console.log(`[EPISODE_SPLIT] No critical transitions found`);
        return { shouldSplit: false };
    }

    private async _getEpisodeStates(
        trackId: string,
        startTime: number,
        endTime: number,
        type: 'delta' | 'virtual' | 'split',
        parentTrackId?: string
    ): Promise<{ stateBefore: Map<string, string> | null; stateAfter: Map<string, string> | null }> {

        try {
            let stateBefore: Map<string, string>;
            let stateAfter: Map<string, string>;

            // console.log(`[EPISODE_DEBUG] Getting states for type: ${type}`);

            switch (type) {
                case 'delta':
                    // console.log(`[EPISODE_DEBUG] Reconstructing state at startTime: ${new Date(startTime).toISOString()}`);
                    stateBefore = await this.reconstructTrackStateAtTime(trackId, startTime);
                    // console.log(`[EPISODE_DEBUG] Reconstructing state at endTime: ${new Date(endTime).toISOString()}`);
                    stateAfter = await this.reconstructTrackStateAtTime(trackId, endTime);
                    break;

                case 'virtual':
                    stateBefore = await this.reconstructTrackStateAtTime(trackId, startTime);
                    // console.log(`[EPISODE_DEBUG] Getting current workspace state...`);
                    stateAfter = await this._getCurrentWorkspaceState(trackId);
                    break;

                case 'split':
                    if (!parentTrackId) {
                        throw new Error('Parent track ID required for split episodes');
                    }
                    // console.log(`[EPISODE_DEBUG] Using parent track: ${parentTrackId}`);
                    stateBefore = await this.reconstructTrackStateAtTime(parentTrackId, startTime);
                    stateAfter = await this.reconstructTrackStateAtTime(trackId, endTime);
                    break;

                default:
                    throw new Error(`Unknown episode type: ${type}`);
            }

            // console.log(`[EPISODE_DEBUG] StateBefore keys: ${Array.from(stateBefore.keys())}`);
            // console.log(`[EPISODE_DEBUG] StateAfter keys: ${Array.from(stateAfter.keys())}`);

            return { stateBefore, stateAfter };

        } catch (error) {
            console.error(`[EPISODE_DEBUG] ❌ FAILED to get episode states:`, error);
            return { stateBefore: null, stateAfter: null };
        }
    }

    private async _getCurrentWorkspaceState(trackId: string): Promise<Map<string, string>> {
        const state = new Map<string, string>();

        // console.log(`[EPISODE_DEBUG] Getting current workspace state for track: ${trackId}`);

        const modifiedFiles = await this.getTrackModifiedFiles(trackId);
        // console.log(`[EPISODE_DEBUG] Track modified files: ${modifiedFiles.length}`, modifiedFiles);

        for (const relativePath of modifiedFiles) {
            const safe = resolveSafeWorkspacePath(this.workspaceRoot, relativePath);
            if (!safe) {
                console.warn(`[HistoryService] Skipping unsafe workspace path: ${relativePath}`);
                continue;
            }
            const fullPath = safe.absPath;

            // console.log(`[EPISODE_DEBUG] Checking file: ${relativePath}`);

            const openDoc = vscode.workspace.textDocuments.find(doc => {
                const docPath = doc.uri.fsPath;
                const normalizedDocPath = docPath.replace(/\\/g, '/');
                const normalizedRelativePath = fullPath.replace(/\\/g, '/');
                return normalizedDocPath === normalizedRelativePath && doc.isDirty;
            });

            if (openDoc) {
                // console.log(`[EPISODE_DEBUG] Using dirty document: ${relativePath}`);
                state.set(relativePath, openDoc.getText());
                continue;
            }

            try {
                if (fs.existsSync(fullPath)) {
                    const content = fs.readFileSync(fullPath, 'utf-8');
                    state.set(relativePath, content);
                    // console.log(`[EPISODE_DEBUG] Read from disk: ${relativePath} (${content.length} chars)`);
                } else {
                    // console.log(`[EPISODE_DEBUG] File not found: ${relativePath}`);
                }
            } catch (e) {
                console.warn(`[EPISODE_DEBUG] Failed to read file ${relativePath}:`, e);
            }
        }

        // console.log(`[EPISODE_DEBUG] Final workspace state: ${state.size} files`);
        return state;
    }

    private async _correctDeltaOperations(params: {
        operations: IOperation[];
        trackId: string;
        commits: TCommitTuple[];
        startTime: number;
        stateBefore: Map<string, string>;
        stateAfter: Map<string, string>;
    }): Promise<IOperation[]> {

        const { operations, trackId, commits, startTime, stateBefore, stateAfter } = params;
        const correctedOperations = [...operations];
        const restorePathsFromCommits = new Set<string>();
        const deletePathsFromCommits = new Set<string>();

        for (const commit of commits) {
            for (const change of commit[2]) {
                const eventType = change[0];
                const filePath = change[1];

                if (eventType === 'RESTORE') {
                    restorePathsFromCommits.add(filePath);
                } else if (eventType === 'DELETE') {
                    deletePathsFromCommits.add(filePath);
                }
            }
        }

        for (const operation of correctedOperations) {
            if (operation.type === 'create') {
                const shouldBeRestore = await this._shouldBeRestoreOperation({
                    filePath: operation.path,
                    trackId,
                    startTime,
                    restorePathsFromCommits,
                    stateBefore,
                    stateAfter
                });

                if (shouldBeRestore) {
                    operation.type = 'restore';
                    // console.log(`[EPISODE_CREATOR] Corrected CREATE → RESTORE for: ${operation.path}`);
                }
            }

            if (operation.type === 'delete') {
                const shouldRemainDelete = await this._shouldRemainDeleteOperation({
                    filePath: operation.path,
                    trackId,
                    deletePathsFromCommits,
                    stateAfter
                });

                if (!shouldRemainDelete) {
                    // console.log(`[EPISODE_CREATOR] File ${operation.path} was not actually deleted, changing operation type`);
                    operation.type = 'patch';
                }
            }
        }
        return correctedOperations;
    }

    private async _shouldBeRestoreOperation(params: {
        filePath: string;
        trackId: string;
        startTime: number;
        restorePathsFromCommits: Set<string>;
        stateBefore: Map<string, string>;
        stateAfter: Map<string, string>;
    }): Promise<boolean> {

        const { filePath, trackId, startTime, restorePathsFromCommits, stateBefore, stateAfter } = params;

        if (restorePathsFromCommits.has(filePath)) {
            return true;
        }
        const existedInHistory = await this.fileExistedAt(trackId, filePath, startTime - 1);
        if (existedInHistory) {
            return true;
        }
        const wasDeletedAndRestored = await this._wasFileDeletedAndRestoredInPeriod({
            filePath,
            trackId,
            startTime,
            stateBefore,
            stateAfter
        });

        return wasDeletedAndRestored;
    }

    private async _wasFileDeletedAndRestoredInPeriod(params: {
        filePath: string;
        trackId: string;
        startTime: number;
        stateBefore: Map<string, string>;
        stateAfter: Map<string, string>;
    }): Promise<boolean> {

        const { filePath, trackId, startTime, stateBefore, stateAfter } = params;

        const inStateAfter = stateAfter.has(filePath);
        const inStateBefore = stateBefore.has(filePath);

        if (!inStateBefore && inStateAfter) {
            const historyBefore = await this.getFileHistory(trackId, filePath);
            const hadHistoryBefore = historyBefore.some(version =>
                version.timestamp < startTime && version.content !== null
            );
            return hadHistoryBefore;
        }
        return false;
    }

    private async _createEpisodeFiles(params: {
        trackId: string;
        stateBefore: Map<string, string>;
        stateAfter: Map<string, string>;
        operations: IOperation[];
        endTime: number;
        fileLastModifiedMap: Map<string, number>;
    }): Promise<IEpisodeFile[]> {

        const { trackId, stateBefore, stateAfter, operations, endTime, fileLastModifiedMap } = params;

        try {
            return await this.processEpisodeFilesForTrack(
                trackId,
                stateBefore,
                stateAfter,
                operations,
                endTime,
                fileLastModifiedMap
            );
        } catch (error) {
            console.error(`[EPISODE_CREATOR] Failed to create episode files:`, error);
            return [];
        }
    }

    private _saveEpisodeData(params: {
        trackId: string;
        startTime: number;
        endTime: number;
        operations: IOperation[];
        episodeFiles: IEpisodeFile[];
        type: 'delta' | 'virtual' | 'split';
    }): IEpisodeMetadata | null {

        const { trackId, startTime, endTime, operations, episodeFiles, type } = params;

        try {
            if (!this.episodesIndex[trackId]) {
                this.episodesIndex[trackId] = { trackId, episodes: [], lastCachedEpisodeId: -1 };
            }

            const trackMetadata = this.episodesIndex[trackId];
            const newEpisodeId = trackMetadata.episodes.length;
            const episodeType: 'delta' | 'keyframe' | undefined =
                type === 'virtual' || type === 'split' ? 'delta' : type;

            const episodeMetadata: IEpisodeMetadata = {
                episodeId: newEpisodeId,
                startTime,
                endTime,
                trackId,
                type: episodeType
            };

            const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${newEpisodeId}.json`);
            if (!episodeFilePath) { return null; }
            fs.mkdirSync(path.dirname(episodeFilePath), { recursive: true });
            writeFileAtomic(episodeFilePath, JSON.stringify(operations), 'utf8');

            trackMetadata.episodes.push(episodeMetadata);

            this.saveEpisodesIndex();

            // console.log(`[EPISODE_CREATOR] Successfully saved ${type} episode ${newEpisodeId} for track ${trackId}`);
            return episodeMetadata;

        } catch (error) {
            console.error(`[EPISODE_CREATOR] Failed to save episode data:`, error);
            return null;
        }
    }

    private async _shouldRemainDeleteOperation(params: {
        filePath: string;
        trackId: string;
        deletePathsFromCommits: Set<string>;
        stateAfter: Map<string, string>;
    }): Promise<boolean> {
        const { filePath, trackId, deletePathsFromCommits, stateAfter } = params;

        if (deletePathsFromCommits.has(filePath)) {
            return true;
        }

        if (!stateAfter.has(filePath)) {
            return true;
        }

        const fileHistory = await this.getFileHistory(trackId, filePath);
        const lastVersion = fileHistory[fileHistory.length - 1];

        if (lastVersion?.isDeleted) {
            return true;
        }
        return false;
    }

    private async _correctDeltaForVirtualEpisode(commits: TCommitTuple[], operations: IOperation[]): Promise<IOperation[]> {
        const correctedOperations = [...operations];

        const restorePathsInCommits = new Set<string>();
        for (const commit of commits) {
            for (const change of commit[2]) {
                if (change[0] === 'RESTORE') {
                    restorePathsInCommits.add(change[1]);
                }
            }
        }

        if (restorePathsInCommits.size > 0) {
            for (const operation of correctedOperations) {
                if (operation.type === 'create' && restorePathsInCommits.has(operation.path)) {
                    operation.type = 'restore';
                    // console.log(`[EVO_DEBUG] (v5-virtual) Corrected 'create' to 'restore' for: ${operation.path}`);
                }
            }
        }

        return correctedOperations;
    }

    public async finalizeAndSaveEpisode(trackId: string, isCriticalEvent: boolean = false): Promise<void> {
        // console.log(`[EPISODE_ENGINE] (v7) 🚀 START finalization for track: ${trackId}. Critical: ${isCriticalEvent}`);

        const commits = this.getPendingCommits(trackId);
        // console.log(`[EPISODE_ENGINE] (v7) Consumed ${commits.length} pending commits.`);

        if (commits.length === 0) {
            // console.log(`[EPISODE_ENGINE] (v7) ❌ No pending commits to save.`);
            return;
        }

        const { shouldSplit, splitIndex } = this._shouldSplitEpisode(commits);

        if (shouldSplit && splitIndex !== undefined && splitIndex < commits.length - 1) {
            // console.log(`[EPISODE_ENGINE] (v7) 🔄 SPLITTING episode at commit index ${splitIndex}`);

            const firstPart = commits.slice(0, splitIndex + 1);
            const secondPart = commits.slice(splitIndex + 1);

            // console.log(`[EPISODE_ENGINE] (v7) Chunk 1 (to save): ${firstPart.length} commits`);
            // console.log(`[EPISODE_ENGINE] (v7) Chunk 2 (to keep virtual): ${secondPart.length} commits`);

            if (firstPart.length > 0) {
                await this._createEpisodeFromCommits(trackId, firstPart, 'split');
            }

            if (secondPart.length > 0) {
                secondPart.forEach(commit => this.addCommitToPending(commit));
                // console.log(`[EPISODE_ENGINE] (v7) Returned ${secondPart.length} commits to pending (virtual) queue.`);
            }

        } else if (!isCriticalEvent) {
            // console.log(`[EPISODE_ENGINE] (v7) ✅ No split required OR is timer. Saving all ${commits.length} commits.`);
            await this._createEpisodeFromCommits(trackId, commits, 'delta');
        } else {
            // console.log(`[EPISODE_ENGINE] (v7) ⚠️ No split, IS critical event. Keeping all ${commits.length} commits virtual.`);
            commits.forEach(commit => this.addCommitToPending(commit));
        }
        await this.checkForCacheCreation(trackId);
    }

    private _calculateSimilarity(s1: string, s2: string): number {
        if (s1 === s2) {return 1;}
        if (!s1 || !s2) {return 0;}
        const longer = s1.length > s2.length ? s1 : s2;
        const shorter = s1.length > s2.length ? s2 : s1;
        const longerLength = longer.length;
        if (longerLength === 0) {return 1.0;}
        return (longerLength - this._levenshteinDistance(longer, shorter)) / longerLength;
    }

    private _levenshteinDistance(s1: string, s2: string): number {
        const costs: number[] = [];
        for (let i = 0; i <= s1.length; i++) {
            let lastValue = i;
            for (let j = 0; j <= s2.length; j++) {
                if (i === 0) {
                    costs[j] = j;
                } else {
                    if (j > 0) {
                        let newValue = costs[j - 1];
                        if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
                            newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                        }
                        costs[j - 1] = lastValue;
                        lastValue = newValue;
                    }
                }
            }
            if (i > 0) {costs[s2.length] = lastValue;}
        }
        return costs[s2.length];
    }

    private _areStatesEqual(stateA: Map<string, string>, stateB: Map<string, string>): boolean {
        if (stateA.size !== stateB.size) {
            return false;
        }
        for (const [key, valA] of stateA) {
            if (!stateB.has(key)) {
                return false;
            }
            const valB = stateB.get(key);
            if (valB !== valA) {
                return false;
            }
        }
        return true;
    }

    private async _createEpisodeFromCommits(
        trackId: string,
        commits: TCommitTuple[],
        type: 'delta' | 'virtual' | 'split'
    ): Promise<IEpisodeMetadata | null> {

        if (commits.length === 0) {
            // console.log(`[EPISODE_ENGINE] _createEpisodeFromCommits: No commits provided. Returning null.`);
            return null;
        }

        // Гарантируем монотонность: не включаем уже сохранённые старые коммиты в новый эпизод
        this.loadEpisodesIndex();
        const existingEps = this.episodesIndex[trackId]?.episodes || [];
        const lastSavedEndTime = existingEps.length > 0
            ? Math.max(...existingEps.map(e => e.endTime || 0))
            : 0;
        const freshCommits = lastSavedEndTime > 0
            ? commits.filter(c => c[0] > lastSavedEndTime)
            : commits;
        if (freshCommits.length === 0) {
            return null;
        }
        commits = freshCommits;

        // console.log(`[EPISODE_ENGINE] Creating ${type} episode from ${commits.length} commits for track ${trackId}`);

        const startTime = commits[0][0];
        const endTime = commits[commits.length - 1][0];
        // console.log(`[EPISODE_ENGINE] Reconstructing stateBefore at timestamp: ${startTime - 1}`);

        const stateBefore = await this.reconstructTrackStateAtTime(trackId, startTime - 1);
        // console.log(`[EPISODE_ENGINE] Reconstructing stateAfter at timestamp: ${endTime}`);

        const stateAfter = await this.reconstructTrackStateAtTime(trackId, endTime);
        // console.log(`[EPISODE_ENGINE] Calculating state delta for period: ${startTime} to ${endTime}`);

        if (this._areStatesEqual(stateBefore, stateAfter)) {
            // console.log(`[EPISODE_ENGINE] Skipped episode creation for track ${trackId}: Net zero change detected (State Before === State After).`);
            return null;
        }

        const episodeDelta = this._compareStatesToGenerateDelta(stateBefore, stateAfter);
        // console.log(`[EPISODE_ENGINE] State delta calculated. Operations count: ${episodeDelta.length}`);

        if (episodeDelta.length === 0) {
            console.log(`[EPISODE_ENGINE] Skipped episode creation for track ${trackId}: Net zero change detected.`);
            return null;
        }

        const restorePathsInCommits = new Set<string>();
        for (const commit of commits) {
            for (const change of commit[2]) {
                if (change[0] === 'RESTORE') {
                    restorePathsInCommits.add(change[1]);
                }
            }
        }

        if (restorePathsInCommits.size > 0) {
            // console.log(`[EPISODE_ENGINE] Found RESTORE commits. Checking delta for corrections...`);
            for (const operation of episodeDelta) {
                if (operation.type === 'create' && restorePathsInCommits.has(operation.path)) {
                    // console.log(`[EPISODE_ENGINE] Correcting 'create' to 'restore' for: ${operation.path}`);
                    operation.type = 'restore';

                }
            }
        }

        if (!this.episodesIndex[trackId]) {
            this.episodesIndex[trackId] = { trackId: trackId, episodes: [], lastCachedEpisodeId: -1 };
        }

        const trackMetadata = this.episodesIndex[trackId];
        const newEpisodeId = trackMetadata.episodes.length;

        const episodeMetadata: IEpisodeMetadata = {
            episodeId: newEpisodeId,
            startTime,
            endTime,
            trackId,
            type: 'delta'
        };

        const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${newEpisodeId}.json`);
        if (!episodeFilePath) { return null; }
        fs.mkdirSync(path.dirname(episodeFilePath), { recursive: true });
        writeFileAtomic(episodeFilePath, JSON.stringify(episodeDelta), 'utf8');

        trackMetadata.episodes.push(episodeMetadata);
        this.saveEpisodesIndex();

        // console.log(`[EPISODE_ENGINE] ✅ SUCCESS: ${type} Episode ${newEpisodeId} saved for track ${trackId}`);
        return episodeMetadata;
    }

    public addCommitToPending(commit: TCommitTuple): void {
        const trackId = commit[1];
        if (!this.pendingCommits.has(trackId)) {
            this.pendingCommits.set(trackId, []);
        }
        this.pendingCommits.get(trackId)!.push(commit);
    }


    private getPendingCommits(trackId: string): TCommitTuple[] {
        const commits = this.pendingCommits.get(trackId) || [];
        // console.log(`[CHRONEX DEBUG | getPendingCommits] ==> CONSUMING ${commits.length} commits for track ${trackId}. Map will be CLEARED.`);
        this.pendingCommits.delete(trackId);
        return commits.sort((a, b) => a[0] - b[0]);
    }


    public async checkForCacheCreation(trackId: string, isHardTrigger: boolean = false): Promise<void> {
        this.loadEpisodesIndex();
        const trackMetadata = this.episodesIndex[trackId];
        if (!trackMetadata || !trackMetadata.episodes || trackMetadata.episodes.length === 0) {
            return;
        }

        const lastCachedId = trackMetadata.lastCachedEpisodeId ?? -1;
        const newEpisodes = trackMetadata.episodes.filter(ep => ep.episodeId > lastCachedId);

        if (newEpisodes.length === 0) {
            return;
        }

        if (isHardTrigger || newEpisodes.length >= CACHE_EPISODE_THRESHOLD) {
            const fromEpisodeId = lastCachedId + 1;
            const toEpisodeId = newEpisodes[newEpisodes.length - 1].episodeId;

            // console.log(`[Chronex Cache] Triggered cache creation for track '${trackId}'. Episodes: ${fromEpisodeId}-${toEpisodeId}. Reason: ${isHardTrigger ? 'Hard Trigger' : 'Threshold Met'}`);

            await this.createCacheFragment(trackId, fromEpisodeId, toEpisodeId);
        }
    }


    private async createCacheFragment(trackId: string, fromEpisodeId: number, toEpisodeId: number): Promise<void> {
        this.loadEpisodesIndex();
        const trackMetadata = this.episodesIndex[trackId];
        if (!trackMetadata) { return; }

        const startEpisode = trackMetadata.episodes.find(ep => ep.episodeId === fromEpisodeId);
        const endEpisode = trackMetadata.episodes.find(ep => ep.episodeId === toEpisodeId);
        if (!startEpisode || !endEpisode) { return; }

        const startTime = startEpisode.startTime;
        const endTime = endEpisode.endTime;

        try {
            const delta = await this._createStateDeltaForPeriod(trackId, startTime, endTime);

            const cacheFileName = `cache_episodes_${fromEpisodeId}-${toEpisodeId}.json`;
            const cacheFilePath = resolveSafeSubpath(this.episodesCacheDir, trackId, cacheFileName);
            if (!cacheFilePath) { return; }
            fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
            writeFileAtomic(cacheFilePath, JSON.stringify(delta), 'utf8');

            trackMetadata.lastCachedEpisodeId = toEpisodeId;
            this.saveEpisodesIndex();

            // console.log(`[Chronex Cache] Successfully created DELTA cache fragment: ${cacheFileName}. Operations: ${delta.length}`);
        } catch (error) {
            console.error(`[Chronex Cache] CRITICAL FAILURE while creating cache for track ${trackId}`, error);
        }
    }

    public async splitEpisodeAndInsertTrack(
        parentTrack: ITrack,
        targetEpisodeId: number,
        newTrack: ITrack,
        branchTimestamp: number
    ): Promise<void> {

        // console.log(`[EPISODE_CREATOR] Splitting episode ${targetEpisodeId} for new track creation`);

        const parentTrackMetadata = this.episodesIndex[parentTrack.id];
        if (!parentTrackMetadata) { return; }

        const originalEpisodeIndex = parentTrackMetadata.episodes.findIndex(ep => ep.episodeId === targetEpisodeId);
        if (originalEpisodeIndex === -1) { return; }

        const originalEpisodeMeta = parentTrackMetadata.episodes[originalEpisodeIndex];
        const commitsInOriginalEpisode = this._getCommitsInTimeRange(parentTrack.id, originalEpisodeMeta.startTime, originalEpisodeMeta.endTime);

        const originalEpisodeFilePath = resolveSafeSubpath(this.episodesDir, parentTrack.id, `${originalEpisodeMeta.episodeId}.json`);
        if (originalEpisodeFilePath && fs.existsSync(originalEpisodeFilePath)) {
            fs.unlinkSync(originalEpisodeFilePath);
        }

        const commitsBefore = commitsInOriginalEpisode.filter(c => c[0] <= branchTimestamp);
        const commitsAfter = commitsInOriginalEpisode.filter(c => c[0] > branchTimestamp);

        const newMetaParts: IEpisodeMetadata[] = [];

        if (commitsBefore.length > 0) {
            const meta = await this._createAndSaveEpisode({
                trackId: parentTrack.id,
                startTime: originalEpisodeMeta.startTime,
                endTime: branchTimestamp,
                commits: commitsBefore,
                type: 'split',
                parentTrackId: parentTrack.id
            });
            if (meta) { newMetaParts.push(meta); }
        }

        if (commitsAfter.length > 0) {
            const meta = await this._createAndSaveEpisode({
                trackId: parentTrack.id,
                startTime: branchTimestamp + 1,
                endTime: originalEpisodeMeta.endTime,
                commits: commitsAfter,
                type: 'split',
                parentTrackId: parentTrack.id
            });
            if (meta) { newMetaParts.push(meta); }
        }

        parentTrackMetadata.episodes.splice(originalEpisodeIndex, 1, ...newMetaParts);
        parentTrackMetadata.episodes.forEach((ep, index) => ep.episodeId = index);

        parentTrack.tracks.push(newTrack);
        parentTrack.tracks.sort((a, b) => a.createdAt - b.createdAt);

        this.saveEpisodesIndex();
        await this.checkForCacheCreation(parentTrack.id, true);
    }

    public getEpisodesIndex(): IEpisodesIndex {
        this.loadEpisodesIndex();
        return this.episodesIndex;
    }


    private _getCommitsInTimeRange(trackId: string, startTime: number, endTime: number): TCommitTuple[] {
        return this.getAllCommits().filter(commit =>
            commit[1] === trackId &&
            commit[0] >= startTime &&
            commit[0] <= endTime
        );
    }


    public hasPendingCommits(trackId: string): boolean {
        return (this.pendingCommits.get(trackId) || []).length > 0;
    }

    public async getOperationsForPeriod(trackId: string, fromTimestamp: number, toTimestamp: number): Promise<IOperation[]> {
        this.loadEpisodesIndex();
        const trackMetadata = this.episodesIndex[trackId];
        if (!trackMetadata) { return []; }

        let allOperations: IOperation[] = [];
        let lastCoveredTimestamp = fromTimestamp;

        const cacheDir = this.episodesCacheDir;
        if (fs.existsSync(cacheDir)) {
            const cacheFiles = fs.readdirSync(cacheDir)
                .filter(f => f.startsWith(`${trackId}_cache_`))
                .sort();

            for (const file of cacheFiles) {
                const match = file.match(/_(\d+)-(\d+)\.json/);
                if (!match) { continue; }

                const startEpisodeId = parseInt(match[1], 10);
                const endEpisodeId = parseInt(match[2], 10);
                const startEpisode = trackMetadata.episodes.find(ep => ep.episodeId === startEpisodeId);
                const endEpisode = trackMetadata.episodes.find(ep => ep.episodeId === endEpisodeId);
                if (!startEpisode || !endEpisode) { continue; }

                if (endEpisode.endTime > fromTimestamp && startEpisode.startTime < toTimestamp) {
                    if (startEpisode.startTime > lastCoveredTimestamp) {
                        const commitsInGap = this._getCommitsInTimeRange(trackId, lastCoveredTimestamp + 1, startEpisode.startTime - 1);
                        allOperations.push(...commitsInGap.flatMap(c => this.getChanges(c)));
                    }

                    const cachedOps = JSON.parse(fs.readFileSync(path.join(cacheDir, file), 'utf-8'));
                    allOperations.push(...cachedOps);
                    lastCoveredTimestamp = endEpisode.endTime;
                }
            }
        }

        if (toTimestamp > lastCoveredTimestamp) {
            const finalCommits = this._getCommitsInTimeRange(trackId, lastCoveredTimestamp + 1, toTimestamp);
            allOperations.push(...finalCommits.flatMap(c => this.getChanges(c)));
        }

        return allOperations;
    }

    public async getInvertedOperationsForPeriod(trackId: string, fromTimestamp: number, toTimestamp: number): Promise<IOperation[]> {
        const forwardOperations = await this.getOperationsForPeriod(trackId, fromTimestamp, toTimestamp);
        return this._invertOperations(forwardOperations.slice().reverse(), trackId);
    }

    private async _invertOperations(operations: IOperation[], trackId: string): Promise<IOperation[]> {
        const inverted: IOperation[] = [];
        for (const op of operations) {
            switch (op.type) {
                case 'create':
                    inverted.push({ type: 'delete', path: op.path });
                    break;
                case 'delete':
                    inverted.push({ type: 'create', path: op.path, content: '' });
                    break;
                case 'rename':
                    inverted.push({ type: 'rename', path: op.content!, content: op.path });
                    break;
                case 'patch':
                    const patchLines = (op.content || '').split('\n');
                    const invertedPatchLines = CdiffService.invertPatch(patchLines);
                    if (invertedPatchLines) {
                        const invertedPatch = invertedPatchLines.join('\n');
                        inverted.push({ type: 'patch', path: op.path, content: invertedPatch });
                    } else {
                        console.warn(`[HistoryService] Failed to invert patch for ${op.path}. Ignoring operation.`);
                    }
                    break;
                case 'modify':
                    break;
            }
        }
        return inverted;
    }

    private loadEpisodesIndex(): void {
        try {
            if (fs.existsSync(this.episodesIndexPath)) {
                const rawData = fs.readFileSync(this.episodesIndexPath, 'utf-8');
                this.episodesIndex = rawData ? JSON.parse(rawData) : {};
            } else {
                this.episodesIndex = {};
            }
        } catch (error) {
            console.error('[Chronex Episodes] Failed to load episodes_index.json.', error);
            this.episodesIndex = {};
        }
    }

    private saveEpisodesIndex(): void {
        try {
            const data = JSON.stringify(this.episodesIndex, null, 2);
            writeFileAtomic(this.episodesIndexPath, data, 'utf8');
        } catch (error) {
            console.error('[Chronex Episodes] CRITICAL: Failed to save episodes_index.json!', error);
        }
    }

    private async _createStateDeltaForPeriod(trackId: string, startTime: number, endTime: number): Promise<IOperation[]> {
        const stateBefore = await this.reconstructTrackStateAtTime(trackId, startTime);
        const stateAfter = await this.reconstructTrackStateAtTime(trackId, endTime);
        return this._compareStatesToGenerateDelta(stateBefore, stateAfter);
    }

    private async _buildAndSaveDeltaEpisode(trackId: string, commits: TCommitTuple[]): Promise<IEpisodeMetadata | null> {
        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] STARTED for track: ${trackId}, with ${commits.length} commits.`);
        if (commits.length === 0) {
            // console.log(`[DEBUG _buildAndSaveDeltaEpisode] No commits provided. Returning null.`);
            return null;
        }
        if (!this.episodesIndex[trackId]) {
            this.episodesIndex[trackId] = { trackId: trackId, episodes: [] };
            // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Initialized new episodes index for track: ${trackId}`);
        }
        const trackMetadata = this.episodesIndex[trackId];
        const previousEpisode = trackMetadata.episodes[trackMetadata.episodes.length - 1];
        const startTime = previousEpisode
            ? previousEpisode.endTime
            : this.trackService.findTrackById(this.trackService.getRootTrack(), trackId)?.createdAt || commits[0][0] - 1;

        const endTime = commits[commits.length - 1][0];

        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Calculating state delta for period: ${startTime} to ${endTime}`);

        const episodeDelta = await this._createStateDeltaForPeriod(trackId, startTime, endTime);

        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] State delta calculated. Operations count: ${episodeDelta.length}`);

        const restorePathsInCommits = new Set<string>();
        for (const commit of commits) {
            for (const change of commit[2]) {
                if (change[0] === 'RESTORE') {
                    restorePathsInCommits.add(change[1]);
                }
            }
        }

        if (restorePathsInCommits.size > 0) {
            // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Found RESTORE commits. Checking delta for corrections...`);
            for (const operation of episodeDelta) {
                if (operation.type === 'create' && restorePathsInCommits.has(operation.path)) {
                    // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Correcting 'create' to 'restore' for: ${operation.path}`);
                    operation.type = 'restore';
                }
            }
        }

        const newEpisodeId = trackMetadata.episodes.length;
        const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${newEpisodeId}.json`);
        if (!episodeFilePath) { return null; }
        fs.mkdirSync(path.dirname(episodeFilePath), { recursive: true });

        writeFileAtomic(episodeFilePath, JSON.stringify(episodeDelta), 'utf8');

        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Delta episode file saved: ${episodeFilePath}`);

        const episodeMetadata: IEpisodeMetadata = {
            episodeId: newEpisodeId,
            startTime,
            endTime,
            trackId,
            type: 'delta'
        };
        trackMetadata.episodes.push(episodeMetadata);
        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] Episode metadata added to index. New episode ID: ${newEpisodeId}`);
        // console.log(`[DEBUG _buildAndSaveDeltaEpisode] FINISHED for track: ${trackId}`);
        return episodeMetadata;
    }

    // private async _createEpisodeFilesFromStates(
    //     trackId: string,
    //     stateBefore: Map<string, string>,
    //     stateAfter: Map<string, string>,
    //     episodeOperations: IOperation[],
    //     endTime: number
    // ): Promise<IEpisodeFile[]> {
    //     const episodeFiles: IEpisodeFile[] = [];
    //     const allFilePaths = new Set([...stateBefore.keys(), ...stateAfter.keys()]);

    //     for (const filePath of allFilePaths) {
    //         const contentBefore = stateBefore.get(filePath) ?? null;
    //         const contentAfter = stateAfter.get(filePath) ?? null;

    //         let changeType: IEpisodeFile['changeType'] = 'unchanged';
    //         let previousFilePath: string | undefined = undefined;

    //         const renameOp = episodeOperations.find(op => op.type === 'rename' && op.content === filePath);
    //         if (renameOp) {
    //             changeType = 'renamed';
    //             previousFilePath = renameOp.path;
    //         } else if (contentBefore === null && contentAfter !== null) {
    //             const isRestored = episodeOperations.some(op => op.path === filePath && op.type === 'restore');
    //             changeType = isRestored ? 'restored' : 'added';
    //         } else if (contentBefore !== null && contentAfter === null) {
    //             changeType = 'deleted';
    //         } else if (contentBefore !== contentAfter) {
    //             changeType = 'modified';
    //         }

    //         if (contentBefore === null && contentAfter === null && changeType === 'unchanged') {
    //             continue;
    //         }

    //         const finalContent = changeType === 'deleted' ? contentBefore : contentAfter;
    //         let processedEntities: ICodeEntity[] = [];

    //         if (finalContent) {
    //             const entitiesAfter = this.parserService.getEntities(finalContent, filePath);
    //             if (changeType === 'unchanged') {
    //                 processedEntities = entitiesAfter.map(entity => ({ ...entity, changeType: 'unchanged' as const }));
    //             } else {
    //                 const entitiesBeforeSourcePath = changeType === 'renamed' ? previousFilePath : filePath;
    //                 const entitiesBeforeContent = stateBefore.get(entitiesBeforeSourcePath!) ?? null;
    //                 const entitiesBefore = entitiesBeforeContent ? this.parserService.getEntities(entitiesBeforeContent, entitiesBeforeSourcePath!) : [];

    //                 const beforeMap = new Map(entitiesBefore.map(e => [e.signature, e]));
    //                 for (const entityAfter of entitiesAfter) {
    //                     const entityBefore = beforeMap.get(entityAfter.signature);
    //                     if (!entityBefore) {
    //                         entityAfter.changeType = 'added';
    //                     } else {
    //                         if (entityBefore.content !== entityAfter.content) {
    //                             entityAfter.changeType = 'modified';
    //                             entityAfter.contentBefore = entityBefore.content;
    //                         } else {
    //                             entityAfter.changeType = 'unchanged';
    //                         }
    //                         beforeMap.delete(entityAfter.signature);
    //                     }
    //                     processedEntities.push(entityAfter);
    //                 }
    //                 for (const entityBefore of beforeMap.values()) {
    //                     entityBefore.changeType = 'deleted';
    //                     processedEntities.push(entityBefore);
    //                 }
    //             }
    //         }

    //         episodeFiles.push({
    //             filePath, trackId, entities: processedEntities, changeType,
    //             contentAfter: contentAfter || '',
    //             contentBefore: contentBefore || '',
    //             lastModified: changeType !== 'unchanged' ? endTime : undefined,
    //             previousFilePath
    //         });
    //     }
    //     return episodeFiles;
    // }

    public generateDeltaBetweenStates(stateBefore: Map<string, string>, stateAfter: Map<string, string>): IOperation[] {
        return this._compareStatesToGenerateDelta(stateBefore, stateAfter);
    }

    public async getTrackDateBoundaries(trackId: string): Promise<{ start: number, end: number }> {
        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
        if (!track) { throw new Error(`Track ${trackId} not found`); }

        const start = track.createdAt;
        const allCommits = this.getAllCommits();
        const trackCommits = allCommits.filter(c => c[1] === trackId).sort((a, b) => a[0] - b[0]);

        let end = Date.now();
        if (trackCommits.length > 0) {
            end = trackCommits[trackCommits.length - 1][0];
        }

        return { start, end };
    }

    public async createSyntheticEpisode(trackId: string, delta: IOperation[], startTime: number, endTime: number): Promise<void> {
        this.loadEpisodesIndex();
        if (!this.episodesIndex[trackId]) {
            this.episodesIndex[trackId] = { trackId: trackId, episodes: [], lastCachedEpisodeId: -1 };
        }

        const trackMetadata = this.episodesIndex[trackId];
        const newEpisodeId = trackMetadata.episodes.length;

        const episodeFilePath = resolveSafeSubpath(this.episodesDir, trackId, `${newEpisodeId}.json`);
        if (!episodeFilePath) { return; }
        fs.mkdirSync(path.dirname(episodeFilePath), { recursive: true });
        writeFileAtomic(episodeFilePath, JSON.stringify(delta), 'utf8');

        trackMetadata.episodes.push({
            episodeId: newEpisodeId,
            startTime: startTime,
            endTime: endTime,
            trackId: trackId,
            type: 'delta'
        });

        this.saveEpisodesIndex();
        // console.log(`[HistoryService] Created synthetic episode ${newEpisodeId} for imported track ${trackId}`);
    }

    public simulateStateFromDelta(baseState: Map<string, string>, delta: IOperation[]): Map<string, string> {
        const newState = new Map(baseState);
        for (const op of delta) {
            switch (op.type) {
                case 'create':
                case 'restore':
                case 'modify':
                    newState.set(op.path, op.content || '');
                    break;
                case 'delete':
                    newState.delete(op.path);
                    break;
                case 'patch':
                    const currentContent = newState.get(op.path);
                    if (currentContent !== undefined && op.content) {
                        const patchLines = op.content.split('\n');
                        const patched = CdiffService.applyPatch(currentContent, patchLines);
                        if (patched !== null) {
                            newState.set(op.path, patched);
                        }
                    }
                    break;
                case 'rename':
                    if (op.content && newState.has(op.path)) {
                        const content = newState.get(op.path)!;
                        newState.delete(op.path);
                        newState.set(op.content, content);
                    }
                    break;
            }
        }
        return newState;
    }

    public async getRecordsForFile(filePath: string): Promise<any[]> {
        return this.indexingService.getRecordsForFile(filePath);
    }

}