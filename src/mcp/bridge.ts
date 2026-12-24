// src/mcp/bridge.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { TrackService } from '../services/TrackService';
import { HistoryService } from '../services/HistoryService';
import { ChronicleService } from '../services/ChronicleService';
import { ParserService } from '../services/ParserService';
import { IndexingService } from '../services/IndexingService';
import { WorkshopProvider } from '../providers/WorkshopProvider';
import { NotesEditorViewProvider } from '../providers/NotesEditorViewProvider';
import { MarginNotesService } from '../services/MarginNotesService';
import { ICodeEntity, ITrack } from '../models/chronicle.models';
import { IBridgeConnectionInfo, IBridgeMessage, IBridgeResponse } from './types';
import { ChronexDiskReader } from './disk-reader';
import { normalizePath, resolveSafeWorkspacePath } from '../utils';

const MAX_BRIDGE_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MB guard against unbounded socket buffer

export class McpBridgeService {
    private server: net.Server | null = null;
    private bridgeInfoPath: string | null = null;
    private token: string = '';

    constructor(
        private workspaceRoot: string,
        private chroniclesDir: string,
        private trackService: TrackService,
        private historyService: HistoryService,
        private chronicleService: ChronicleService,
        private parserService: ParserService,
        private indexingService: IndexingService,
        private workshopProvider?: WorkshopProvider,
        private notesEditorViewProvider?: NotesEditorViewProvider,
        private marginNotesService?: MarginNotesService
    ) {}

    public start(): void {
        this.token = crypto.randomBytes(16).toString('hex');
        this.bridgeInfoPath = path.join(this.chroniclesDir, 'mcp-bridge.json');

        this.server = net.createServer(socket => {
            let buffer = '';

            socket.on('error', err => {
                console.warn('[Chronex MCP Bridge] Client socket error:', err.message);
                socket.destroy();
            });

            const safeWrite = (payload: string) => {
                if (!socket.destroyed && socket.writable) {
                    socket.write(payload);
                }
            };

            socket.on('data', async chunk => {
                buffer += chunk.toString('utf8');
                if (Buffer.byteLength(buffer, 'utf8') > MAX_BRIDGE_BUFFER_BYTES) {
                    safeWrite(JSON.stringify({ id: null, error: 'Bridge message exceeds maximum allowed size (16 MB).' }) + '\n');
                    socket.destroy();
                    return;
                }
                let newlineIdx: number;
                while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.substring(0, newlineIdx).trim();
                    buffer = buffer.substring(newlineIdx + 1);
                    if (line) {
                        try {
                            const msg: IBridgeMessage = JSON.parse(line);
                            const res = await this.handleMessage(msg);
                            safeWrite(JSON.stringify(res) + '\n');
                        } catch (err: any) {
                            safeWrite(JSON.stringify({ id: null, error: err.message || 'Invalid JSON' }) + '\n');
                        }
                    }
                }
            });
        });

        this.server.listen(0, '127.0.0.1', () => {
            const addr = this.server?.address() as net.AddressInfo;
            if (!addr) { return; }

            const info: IBridgeConnectionInfo = {
                port: addr.port,
                token: this.token,
                pid: process.pid,
                workspaceRoot: this.workspaceRoot,
                chroniclesDir: this.chroniclesDir,
                updatedAt: Date.now()
            };

            try {
                if (!fs.existsSync(this.chroniclesDir)) {
                    fs.mkdirSync(this.chroniclesDir, { recursive: true });
                }
                fs.writeFileSync(this.bridgeInfoPath!, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
                console.log(`[Chronex MCP Bridge] Listening on 127.0.0.1:${addr.port}`);
            } catch (err) {
                console.error('[Chronex MCP Bridge] Failed to write mcp-bridge.json:', err);
            }
        });

        this.server.on('error', err => {
            console.error('[Chronex MCP Bridge] Server error:', err);
        });
    }

    private resolveTargetTracks(scope: string = 'active', trackId?: string): ITrack[] {
        const rootTrack = this.trackService.getRootTrack();
        const allTracks = this.trackService.getTracks();
        if (scope === 'all') {
            return allTracks;
        }
        if (scope === 'track' && trackId) {
            const found = this.trackService.findTrackById(rootTrack, trackId);
            return found ? [found] : [];
        }
        if (scope === 'mainstream') {
            const msTrack = this.trackService.getMainstreamTrack();
            return msTrack ? [msTrack] : [];
        }
        const activeId = this.trackService.getActiveTrackId();
        const activeTrack = activeId ? this.trackService.findTrackById(rootTrack, activeId) : null;
        return activeTrack ? [activeTrack] : (rootTrack ? [rootTrack] : []);
    }

    private async getReconstructedFilesForTrack(track: ITrack, filePathFilter?: string): Promise<Map<string, string>> {
        const state = await this.historyService.reconstructTrackStateAtTime(track.id, Date.now());
        const normalizedFilter = filePathFilter ? normalizePath(filePathFilter).toLowerCase() : undefined;

        if (track.id === this.trackService.getActiveTrackId() && Array.isArray(track.files)) {
            for (const f of track.files) {
                if (f.status === 'present') {
                    const safe = resolveSafeWorkspacePath(this.workspaceRoot, f.path);
                    if (safe && fs.existsSync(safe.absPath)) {
                        try {
                            state.set(safe.relPath, fs.readFileSync(safe.absPath, 'utf8'));
                        } catch {
                            // ignore read error
                        }
                    }
                }
            }
        }

        if (!normalizedFilter) {
            return state;
        }

        const filtered = new Map<string, string>();
        for (const [k, v] of state.entries()) {
            const normK = normalizePath(k).toLowerCase();
            if (normK === normalizedFilter || normK.includes(normalizedFilter)) {
                filtered.set(k, v);
            }
        }
        return filtered;
    }

    private flattenEntities(entities: ICodeEntity[], parentClass?: string): Array<ICodeEntity & { parentClass?: string }> {
        const result: Array<ICodeEntity & { parentClass?: string }> = [];
        for (const entity of entities) {
            result.push({ ...entity, parentClass });
            if (entity.children && entity.children.length > 0) {
                result.push(...this.flattenEntities(entity.children, entity.label));
            }
        }
        return result;
    }

    private isTokenValid(candidate: unknown): boolean {
        if (typeof candidate !== 'string' || !this.token) {
            return false;
        }
        const a = Buffer.from(candidate, 'utf8');
        const b = Buffer.from(this.token, 'utf8');
        if (a.length !== b.length) {
            return false;
        }
        return crypto.timingSafeEqual(a, b);
    }

    private async handleMessage(msg: IBridgeMessage): Promise<IBridgeResponse> {
        if (!this.isTokenValid(msg.token)) {
            return { id: msg.id, error: 'Unauthorized: Invalid bridge token.' };
        }

        try {
            switch (msg.action) {
                case 'status': {
                    const activeTrackId = this.trackService.getActiveTrackId();
                    const rootTrack = this.trackService.getRootTrack();
                    const activeTrack = activeTrackId ? this.trackService.findTrackById(rootTrack, activeTrackId) : null;
                    const allTracks = this.trackService.getTracks();
                    const checkpoints = this.trackService.getCheckpoints();
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const mainstreamPath = this.trackService.getMainstreamLineage().map(t => ({ id: t.id, name: t.name }));

                    return {
                        id: msg.id,
                        result: {
                            workspaceRoot: this.workspaceRoot,
                            chroniclesDir: this.chroniclesDir,
                            activeTrack: activeTrack ? {
                                id: activeTrack.id,
                                name: activeTrack.name,
                                status: activeTrack.status,
                                isMainstream: activeTrack.id === mainstreamTrackId,
                                createdAt: activeTrack.createdAt,
                                trackCommitId: activeTrack.trackCommitId
                            } : null,
                            mainstreamTrackId,
                            mainstreamPath,
                            tracksCount: allTracks.length,
                            checkpointsCount: checkpoints.length,
                            aiModeActive: this.chronicleService.isAiModeActive
                        }
                    };
                }

                case 'list_tracks': {
                    const rootTrack = this.trackService.getRootTrack();
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const mainstreamLineage = this.trackService.getMainstreamLineage();
                    const mainstreamLineageIds = new Set(mainstreamLineage.map(t => t.id));
                    const mainstreamPath = mainstreamLineage.map(t => ({ id: t.id, name: t.name }));
                    const list: any[] = [];
                    const collect = (t: any) => {
                        if (!t) { return; }
                        list.push({
                            id: t.id,
                            name: t.name,
                            status: t.status,
                            parentId: t.parentId,
                            isMainstream: t.id === mainstreamTrackId,
                            onMainstreamPath: mainstreamLineageIds.has(t.id),
                            createdAt: t.createdAt,
                            filesCount: t.files?.length || 0,
                            checkpointsCount: t.checkpoints?.length || 0
                        });
                        for (const child of t.tracks || []) {
                            collect(child);
                        }
                    };
                    collect(rootTrack);
                    return {
                        id: msg.id,
                        result: {
                            mainstreamTrackId,
                            mainstreamPath,
                            tracks: list
                        }
                    };
                }

                case 'create_track': {
                    const trackName = msg.params?.name;
                    if (!trackName) {
                        return { id: msg.id, error: 'Parameter "name" is required for create_track.' };
                    }
                    const newTrack = await this.trackService.createTrack(undefined, trackName);
                    if (!newTrack) {
                        return { id: msg.id, error: 'Failed to create track in Chronex.' };
                    }
                    return {
                        id: msg.id,
                        result: {
                            success: true,
                            track: {
                                id: newTrack.id,
                                name: newTrack.name,
                                parentId: newTrack.parentId,
                                createdAt: newTrack.createdAt
                            }
                        }
                    };
                }

                case 'switch_track': {
                    const trackId = msg.params?.trackId;
                    if (!trackId) {
                        return { id: msg.id, error: 'Parameter "trackId" is required for switch_track.' };
                    }
                    await this.trackService.switchTrack(trackId);
                    return {
                        id: msg.id,
                        result: {
                            success: true,
                            activeTrackId: this.trackService.getActiveTrackId()
                        }
                    };
                }

                case 'set_mainstream': {
                    const trackQuery = msg.params?.trackId;
                    if (!trackQuery) {
                        return { id: msg.id, error: 'Parameter "trackId" is required for set_mainstream.' };
                    }
                    const rootTrack = this.trackService.getRootTrack();
                    if (!rootTrack) {
                        return { id: msg.id, error: 'No root track initialized in workspace.' };
                    }
                    const all = this.trackService.getAllTracksAsFlatList();
                    const target = all.find(t => t.id === trackQuery || (typeof t.name === 'string' && t.name.toLowerCase() === trackQuery.toLowerCase()));
                    if (!target) {
                        return { id: msg.id, error: `Track "${trackQuery}" not found.` };
                    }
                    if (target.status === 'archived') {
                        return { id: msg.id, error: `Track "${target.name}" (${target.id}) is archived and cannot be marked as Mainstream.` };
                    }
                    const ok = this.trackService.setMainstreamTrack(target.id);
                    if (!ok) {
                        return { id: msg.id, error: `Failed to set Mainstream track to "${target.name}".` };
                    }
                    const mainstreamPath = this.trackService.getMainstreamLineage().map(t => ({ id: t.id, name: t.name }));
                    return {
                        id: msg.id,
                        result: {
                            success: true,
                            mainstreamTrackId: target.id,
                            mainstreamTrackName: target.name,
                            mainstreamPath
                        }
                    };
                }

                case 'create_checkpoint': {
                    const name = msg.params?.name;
                    const comment = msg.params?.comment || '';
                    if (!name) {
                        return { id: msg.id, error: 'Parameter "name" is required for create_checkpoint.' };
                    }
                    const cp = await this.trackService.createCheckpoint(name, comment);
                    if (!cp) {
                        return { id: msg.id, error: 'Failed to create checkpoint in Chronex.' };
                    }
                    return {
                        id: msg.id,
                        result: {
                            success: true,
                            checkpoint: {
                                id: cp.id,
                                name: cp.name,
                                comment: cp.comment,
                                trackId: cp.trackId,
                                createdAt: cp.createdAt
                            }
                        }
                    };
                }

                case 'list_checkpoints': {
                    const checkpoints = this.trackService.getCheckpoints();
                    return { id: msg.id, result: { checkpoints } };
                }

                case 'get_history': {
                    const filePath = msg.params?.filePath;
                    const activeTrackId = this.trackService.getActiveTrackId();
                    if (!activeTrackId) {
                        return { id: msg.id, result: { history: [] } };
                    }
                    if (filePath) {
                        const history = await this.historyService.getFileHistory(activeTrackId, filePath);
                        return { id: msg.id, result: { history } };
                    } else {
                        const allCommits = this.historyService.getAllCommits();
                        return { id: msg.id, result: { totalCommits: allCommits.length, latestCommits: allCommits.slice(-20) } };
                    }
                }

                case 'find_entity': {
                    const query = (msg.params?.query || '').trim();
                    if (!query) {
                        return { id: msg.id, error: 'Parameter "query" is required for chronex_find_entity.' };
                    }
                    const typeFilter = msg.params?.type ? String(msg.params.type).toLowerCase() : undefined;
                    const filePathFilter = msg.params?.filePath ? String(msg.params.filePath) : undefined;
                    const scope = msg.params?.scope || 'active';
                    const trackId = msg.params?.trackId;
                    const includeContent = msg.params?.includeContent !== false;

                    const targetTracks = this.resolveTargetTracks(scope, trackId);
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const queryLower = query.toLowerCase();
                    const matches: any[] = [];

                    for (const track of targetTracks) {
                        const filesMap = await this.getReconstructedFilesForTrack(track, filePathFilter);
                        for (const [relPath, content] of filesMap.entries()) {
                            if (!content) { continue; }
                            const parsed = this.parserService.getEntities(content, relPath);
                            const flat = this.flattenEntities(parsed);
                            for (const ent of flat) {
                                if (ent.type === 'plaintext' || ent.type === 'comment') { continue; }
                                if (typeFilter && ent.type.toLowerCase() !== typeFilter) { continue; }
                                const labelMatch = ent.label.toLowerCase().includes(queryLower);
                                const sigMatch = ent.signature.toLowerCase().includes(queryLower);
                                if (labelMatch || sigMatch) {
                                    matches.push({
                                        trackId: track.id,
                                        trackName: track.name,
                                        isMainstream: track.id === mainstreamTrackId,
                                        filePath: normalizePath(relPath),
                                        type: ent.type,
                                        label: ent.label,
                                        parentClass: ent.parentClass,
                                        signature: ent.signature,
                                        startLine: ent.startLine,
                                        endLine: ent.endLine,
                                        ...(includeContent ? { content: ent.content } : {})
                                    });
                                }
                            }
                        }
                    }

                    return {
                        id: msg.id,
                        result: {
                            query,
                            scope,
                            totalMatches: matches.length,
                            matches
                        }
                    };
                }

                case 'find_callers': {
                    const symbol = (msg.params?.symbol || '').trim();
                    if (!symbol) {
                        return { id: msg.id, error: 'Parameter "symbol" is required for chronex_find_callers.' };
                    }
                    const filePathFilter = msg.params?.filePath ? String(msg.params.filePath) : undefined;
                    const scope = msg.params?.scope || 'active';
                    const trackId = msg.params?.trackId;
                    const includeCallerContent = msg.params?.includeCallerContent !== false;

                    const targetTracks = this.resolveTargetTracks(scope, trackId);
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const escapedSymbol = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const symbolRegex = new RegExp(`\\b${escapedSymbol}\\b`);
                    const callers: any[] = [];

                    for (const track of targetTracks) {
                        const filesMap = await this.getReconstructedFilesForTrack(track, filePathFilter);
                        for (const [relPath, content] of filesMap.entries()) {
                            if (!content || !content.includes(symbol)) { continue; }
                            const parsed = this.parserService.getEntities(content, relPath);
                            const flat = this.flattenEntities(parsed);

                            for (const ent of flat) {
                                if (!['function', 'class', 'variable'].includes(ent.type)) { continue; }
                                // If a class has children methods, prefer reporting the specific method caller rather than the whole class
                                if (ent.type === 'class' && ent.children && ent.children.length > 0) {
                                    continue;
                                }

                                const entLines = ent.content.split('\n');
                                const callSites: Array<{ lineNumber: number; lineText: string }> = [];
                                for (let idx = 0; idx < entLines.length; idx++) {
                                    const lineText = entLines[idx];
                                    // Skip the declaration signature line of the symbol itself
                                    if (idx === 0 && ent.label === symbol) {
                                        continue;
                                    }
                                    if (symbolRegex.test(lineText)) {
                                        callSites.push({
                                            lineNumber: ent.startLine + idx,
                                            lineText: lineText.trim()
                                        });
                                    }
                                }

                                if (callSites.length > 0) {
                                    callers.push({
                                        trackId: track.id,
                                        trackName: track.name,
                                        isMainstream: track.id === mainstreamTrackId,
                                        filePath: normalizePath(relPath),
                                        callerEntity: {
                                            label: ent.label,
                                            type: ent.type,
                                            parentClass: ent.parentClass,
                                            signature: ent.signature,
                                            startLine: ent.startLine,
                                            endLine: ent.endLine,
                                            ...(includeCallerContent ? { content: ent.content } : {})
                                        },
                                        callSites
                                    });
                                }
                            }
                        }
                    }

                    return {
                        id: msg.id,
                        result: {
                            symbol,
                            scope,
                            totalCallers: callers.length,
                            callers
                        }
                    };
                }

                case 'compare_entity_across_tracks': {
                    const entityName = (msg.params?.entityName || '').trim();
                    if (!entityName) {
                        return { id: msg.id, error: 'Parameter "entityName" is required for chronex_compare_entity_across_tracks.' };
                    }
                    const filePathFilter = msg.params?.filePath ? String(msg.params.filePath) : undefined;
                    const baseTrackId = msg.params?.baseTrackId || this.trackService.getMainstreamTrackId();
                    const targetTrackId = msg.params?.targetTrackId;

                    const rootTrack = this.trackService.getRootTrack();
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const activeTrackId = this.trackService.getActiveTrackId();

                    let tracksToInspect: ITrack[] = [];
                    if (targetTrackId && targetTrackId !== 'all') {
                        const baseTrack = baseTrackId ? this.trackService.findTrackById(rootTrack, baseTrackId) : null;
                        const targetTrack = this.trackService.findTrackById(rootTrack, targetTrackId);
                        if (baseTrack) { tracksToInspect.push(baseTrack); }
                        if (targetTrack && (!baseTrack || targetTrack.id !== baseTrack.id)) {
                            tracksToInspect.push(targetTrack);
                        }
                    } else {
                        tracksToInspect = this.trackService.getTracks();
                    }

                    const entityLower = entityName.toLowerCase();
                    const trackVersions: any[] = [];
                    let resolvedFilePath: string | undefined = filePathFilter;

                    for (const track of tracksToInspect) {
                        const filesMap = await this.getReconstructedFilesForTrack(track, filePathFilter);
                        for (const [relPath, content] of filesMap.entries()) {
                            if (!content) { continue; }
                            const parsed = this.parserService.getEntities(content, relPath);
                            const flat = this.flattenEntities(parsed);
                            const matched = flat.find(e =>
                                e.label.toLowerCase() === entityLower ||
                                e.signature.toLowerCase().includes(entityLower)
                            );
                            if (matched) {
                                if (!resolvedFilePath) {
                                    resolvedFilePath = normalizePath(relPath);
                                }
                                trackVersions.push({
                                    trackId: track.id,
                                    trackName: track.name,
                                    isMainstream: track.id === mainstreamTrackId,
                                    isActive: track.id === activeTrackId,
                                    filePath: normalizePath(relPath),
                                    label: matched.label,
                                    type: matched.type,
                                    signature: matched.signature,
                                    startLine: matched.startLine,
                                    endLine: matched.endLine,
                                    content: matched.content
                                });
                            }
                        }
                    }

                    const baselineVersion = trackVersions.find(v => v.trackId === baseTrackId) || trackVersions.find(v => v.isMainstream) || trackVersions[0];
                    const baselineContentNorm = baselineVersion ? baselineVersion.content.replace(/\r/g, '').trim() : null;

                    for (const ver of trackVersions) {
                        const verNorm = ver.content.replace(/\r/g, '').trim();
                        ver.matchesBaseline = baselineContentNorm !== null ? verNorm === baselineContentNorm : false;
                    }

                    let elementHistory: any[] = [];
                    if (resolvedFilePath) {
                        try {
                            elementHistory = await this.historyService.getElementHistory(resolvedFilePath, entityName, 0);
                        } catch {
                            elementHistory = [];
                        }
                    }

                    return {
                        id: msg.id,
                        result: {
                            entityName,
                            filePath: resolvedFilePath || null,
                            baseTrackId: baselineVersion?.trackId || baseTrackId || null,
                            mainstreamTrackId,
                            activeTrackId,
                            tracksFound: trackVersions.length,
                            trackVersions,
                            elementHistory
                        }
                    };
                }

                case 'get_entity_history': {
                    const filePath = (msg.params?.filePath || '').trim();
                    const entityName = (msg.params?.entityName || '').trim();
                    const occurrenceIndex = typeof msg.params?.occurrenceIndex === 'number' ? msg.params.occurrenceIndex : 0;

                    if (!filePath || !entityName) {
                        return { id: msg.id, error: 'Parameters "filePath" and "entityName" are required for chronex_get_entity_history.' };
                    }

                    const versions = await this.historyService.getElementHistory(filePath, entityName, occurrenceIndex);
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const mainstreamLineageIds = new Set(this.trackService.getMainstreamLineageIds());

                    const enrichedVersions = versions.map(v => ({
                        ...v,
                        isMainstreamTrack: v.trackId === mainstreamTrackId,
                        onMainstreamPath: mainstreamLineageIds.has(v.trackId)
                    }));

                    return {
                        id: msg.id,
                        result: {
                            filePath: normalizePath(filePath),
                            entityName,
                            occurrenceIndex,
                            mainstreamTrackId,
                            totalVersions: enrichedVersions.length,
                            versions: enrichedVersions
                        }
                    };
                }

                case 'get_recent_episodes': {
                    const rawLimit = typeof msg.params?.limit === 'number' && msg.params.limit > 0 ? msg.params.limit : 10;
                    const limit = Math.min(rawLimit, 100);
                    const offset = typeof msg.params?.offset === 'number' && msg.params.offset >= 0 ? msg.params.offset : 0;
                    const pathPrefix = typeof msg.params?.pathPrefix === 'string' ? normalizePath(msg.params.pathPrefix.trim()).toLowerCase() : undefined;
                    const scope = msg.params?.scope || 'all';
                    const trackId = msg.params?.trackId;

                    const evoData = await this.historyService.getEvolutionMapData();
                    const rootTrack = this.trackService.getRootTrack();
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();
                    const mainstreamLineageIds = new Set(this.trackService.getMainstreamLineageIds());
                    const activeTrackId = this.trackService.getActiveTrackId();

                    let filteredEpisodes = evoData.episodes;
                    if (scope === 'active' && activeTrackId) {
                        filteredEpisodes = filteredEpisodes.filter(ep => ep.trackId === activeTrackId);
                    } else if (scope === 'mainstream') {
                        filteredEpisodes = filteredEpisodes.filter(ep => mainstreamLineageIds.has(ep.trackId));
                    } else if (scope === 'track' && trackId) {
                        filteredEpisodes = filteredEpisodes.filter(ep => ep.trackId === trackId);
                    }

                    if (pathPrefix) {
                        filteredEpisodes = filteredEpisodes.filter(ep =>
                            (ep.files || []).some(f => {
                                const norm = normalizePath(f.filePath).toLowerCase();
                                return norm.startsWith(pathPrefix) || norm.includes(pathPrefix);
                            })
                        );
                    }

                    const total = filteredEpisodes.length;
                    const reversed = [...filteredEpisodes].reverse();
                    const paginated = reversed.slice(offset, offset + limit);
                    const hasMore = offset + limit < total;

                    const episodes = paginated.map(ep => {
                        const track = this.trackService.findTrackById(rootTrack, ep.trackId);
                        const changedFiles = (ep.files || [])
                            .filter(f => f.changeType && f.changeType !== 'unchanged')
                            .filter(f => !pathPrefix || normalizePath(f.filePath).toLowerCase().includes(pathPrefix))
                            .map(f => ({
                                filePath: normalizePath(f.filePath),
                                changeType: f.changeType,
                                previousFilePath: f.previousFilePath,
                                changedEntities: (f.entities || [])
                                    .filter(e => e.changeType && e.changeType !== 'unchanged' && e.type !== 'plaintext')
                                    .map(e => ({
                                        label: e.label,
                                        type: e.type,
                                        changeType: e.changeType,
                                        signature: e.signature,
                                        startLine: e.startLine,
                                        endLine: e.endLine
                                    }))
                            }));

                        return {
                            episodeId: ep.episodeId,
                            trackId: ep.trackId,
                            trackName: track?.name || ep.trackId,
                            isMainstreamTrack: ep.trackId === mainstreamTrackId,
                            onMainstreamPath: mainstreamLineageIds.has(ep.trackId),
                            startTime: ep.startTime,
                            endTime: ep.endTime,
                            changedFilesCount: changedFiles.length,
                            changedFiles
                        };
                    });

                    return {
                        id: msg.id,
                        result: {
                            scope,
                            mainstreamTrackId,
                            totalEpisodes: total,
                            limit,
                            offset,
                            hasMore,
                            returnedEpisodes: episodes.length,
                            episodes
                        }
                    };
                }

                case 'read_track_file_or_entity': {
                    const filePath = (msg.params?.filePath || '').trim();
                    if (!filePath) {
                        return { id: msg.id, error: 'Parameter "filePath" is required for chronex_read_track_file_or_entity.' };
                    }
                    const entityName = msg.params?.entityName ? String(msg.params.entityName).trim() : undefined;
                    const scope = msg.params?.scope || 'mainstream';
                    const trackId = msg.params?.trackId;

                    const targetTracks = this.resolveTargetTracks(scope, trackId);
                    if (targetTracks.length === 0) {
                        return { id: msg.id, error: `Could not resolve target track for scope="${scope}" trackId="${trackId || ''}".` };
                    }
                    const targetTrack = targetTracks[0];
                    const mainstreamTrackId = this.trackService.getMainstreamTrackId();

                    const normalizedTarget = normalizePath(filePath);
                    let content = await this.historyService.reconstructFileState(targetTrack.id, normalizedTarget);
                    if (content === null) {
                        const filesMap = await this.getReconstructedFilesForTrack(targetTrack, normalizedTarget);
                        for (const [, fileContent] of filesMap.entries()) {
                            content = fileContent;
                            break;
                        }
                    }

                    if (content === null) {
                        return {
                            id: msg.id,
                            error: `File "${normalizedTarget}" not found in track "${targetTrack.name}" (${targetTrack.id}).`
                        };
                    }

                    const parsed = this.parserService.getEntities(content, normalizedTarget);
                    const flat = this.flattenEntities(parsed).filter(e => e.type !== 'plaintext');

                    if (entityName) {
                        const entityLower = entityName.toLowerCase();
                        const matched = flat.filter(e =>
                            e.label.toLowerCase() === entityLower ||
                            e.label.toLowerCase().includes(entityLower) ||
                            e.signature.toLowerCase().includes(entityLower)
                        );
                        return {
                            id: msg.id,
                            result: {
                                trackId: targetTrack.id,
                                trackName: targetTrack.name,
                                isMainstream: targetTrack.id === mainstreamTrackId,
                                filePath: normalizedTarget,
                                entityName,
                                matchedCount: matched.length,
                                entities: matched.map(e => ({
                                    label: e.label,
                                    type: e.type,
                                    parentClass: e.parentClass,
                                    signature: e.signature,
                                    startLine: e.startLine,
                                    endLine: e.endLine,
                                    content: e.content
                                }))
                            }
                        };
                    }

                    return {
                        id: msg.id,
                        result: {
                            trackId: targetTrack.id,
                            trackName: targetTrack.name,
                            isMainstream: targetTrack.id === mainstreamTrackId,
                            filePath: normalizedTarget,
                            content,
                            entitiesOutline: flat.map(e => ({
                                label: e.label,
                                type: e.type,
                                parentClass: e.parentClass,
                                signature: e.signature,
                                startLine: e.startLine,
                                endLine: e.endLine
                            }))
                        }
                    };
                }

                case 'workshop_list': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const summary = this.workshopProvider.getWorkshopSummary();
                    return { id: msg.id, result: summary };
                }

                case 'workshop_create_workbench': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const name = (msg.params?.name || '').trim();
                    if (!name) {
                        return { id: msg.id, error: 'Parameter "name" is required for chronex_workshop_create_workbench.' };
                    }
                    const created = this.workshopProvider.createWorkbenchProgrammatic({
                        name,
                        parentWorkbenchId: msg.params?.parentWorkbenchId,
                        description: msg.params?.description,
                        color: msg.params?.color,
                        trackId: msg.params?.trackId,
                        filePaths: msg.params?.filePaths
                    });
                    return { id: msg.id, result: { success: true, workbench: created } };
                }

                case 'workshop_manage_files': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const res = this.workshopProvider.manageWorkbenchFilesProgrammatic({
                        workbenchId: msg.params?.workbenchId,
                        workbenchName: msg.params?.workbenchName,
                        action: msg.params?.action || 'add',
                        filePaths: msg.params?.filePaths
                    });
                    return { id: msg.id, result: { success: true, ...res } };
                }

                case 'workshop_create_or_update_note': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const res = this.workshopProvider.createOrUpdateNoteProgrammatic({
                        noteId: msg.params?.noteId,
                        title: msg.params?.title,
                        workbenchId: msg.params?.workbenchId,
                        workbenchName: msg.params?.workbenchName,
                        content: msg.params?.content,
                        mode: msg.params?.mode || 'replace',
                        checklistItemText: msg.params?.checklistItemText,
                        checked: msg.params?.checked
                    }, this.notesEditorViewProvider);
                    return { id: msg.id, result: { success: true, ...res } };
                }

                case 'workshop_create_note': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const title = (msg.params?.title || '').trim();
                    if (!title) {
                        return { id: msg.id, error: 'Parameter "title" is required for chronex_workshop_create_note.' };
                    }
                    const res = this.workshopProvider.createOrUpdateNoteProgrammatic({
                        title,
                        workbenchId: msg.params?.workbenchId,
                        workbenchName: msg.params?.workbenchName,
                        content: typeof msg.params?.content === 'string' ? msg.params.content : '',
                        mode: 'replace',
                        forceNew: true
                    }, this.notesEditorViewProvider);
                    return { id: msg.id, result: { success: true, ...res } };
                }

                case 'workshop_delete_note': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const res = await this.workshopProvider.deleteNoteProgrammatic({
                        noteId: msg.params?.noteId,
                        title: msg.params?.title,
                        workbenchId: msg.params?.workbenchId || msg.params?.workbenchName
                    });
                    // The deleted note must not stay open in the notes editor.
                    if (this.notesEditorViewProvider?.getCurrentNoteUri()?.authority === res.noteId) {
                        await vscode.commands.executeCommand('chronex.notes.closeEditor');
                    }
                    return { id: msg.id, result: { success: true, ...res } };
                }

                case 'margin_note_add': {
                    if (!this.marginNotesService) {
                        return { id: msg.id, error: 'MarginNotesService is not available.' };
                    }
                    const note = this.marginNotesService.addNoteProgrammatic({
                        filePath: msg.params?.filePath,
                        line: msg.params?.line,
                        body: msg.params?.body,
                        anchorText: msg.params?.anchorText
                    });
                    return { id: msg.id, result: { success: true, note } };
                }

                case 'margin_note_list': {
                    if (!this.marginNotesService) {
                        return { id: msg.id, error: 'MarginNotesService is not available.' };
                    }
                    const notes = this.marginNotesService.listNotesProgrammatic(msg.params?.filePath);
                    return { id: msg.id, result: { count: notes.length, notes } };
                }

                case 'margin_note_delete': {
                    if (!this.marginNotesService) {
                        return { id: msg.id, error: 'MarginNotesService is not available.' };
                    }
                    const res = this.marginNotesService.deleteNoteProgrammatic(msg.params?.noteId);
                    return { id: msg.id, result: { success: true, ...res } };
                }

                case 'workshop_read_note': {
                    if (!this.workshopProvider) {
                        return { id: msg.id, error: 'WorkshopProvider is not available.' };
                    }
                    const res = this.workshopProvider.readNoteProgrammatic({
                        noteId: msg.params?.noteId,
                        title: msg.params?.title,
                        workbenchId: msg.params?.workbenchId
                    });
                    return { id: msg.id, result: res };
                }

                case 'track_files': {
                    const paths: string[] = Array.isArray(msg.params?.paths) ? msg.params.paths : [];
                    if (paths.length === 0) {
                        return { id: msg.id, error: 'Parameter "paths" must be a non-empty array of file paths.' };
                    }
                    const res = await this.chronicleService.trackFiles(paths);
                    return { id: msg.id, result: res };
                }

                case 'create_file': {
                    if (!msg.params?.path) {
                        return { id: msg.id, error: 'Parameter "path" is required.' };
                    }
                    const content: string = typeof msg.params?.content === 'string' ? msg.params.content : '';
                    const res = await this.chronicleService.createFile(msg.params.path, content);
                    return { id: msg.id, result: res };
                }

                case 'untrack_files': {
                    const paths: string[] = Array.isArray(msg.params?.paths) ? msg.params.paths : [];
                    if (paths.length === 0) {
                        return { id: msg.id, error: 'Parameter "paths" must be a non-empty array of file paths.' };
                    }
                    const res = await this.chronicleService.untrackFiles(paths);
                    return { id: msg.id, result: res };
                }

                case 'list_untracked': {
                    const limit = typeof msg.params?.limit === 'number' && msg.params.limit > 0 ? msg.params.limit : 50;
                    const offset = typeof msg.params?.offset === 'number' && msg.params.offset >= 0 ? msg.params.offset : 0;
                    const pathPrefix = typeof msg.params?.pathPrefix === 'string' ? msg.params.pathPrefix.trim() : undefined;
                    const res = await this.chronicleService.listUntrackedFiles({ limit, offset, pathPrefix });
                    return { id: msg.id, result: res };
                }

                case 'commit_changes': {
                    const paths = Array.isArray(msg.params?.paths) ? msg.params.paths : undefined;
                    const message = typeof msg.params?.message === 'string' ? msg.params.message : undefined;
                    const source = (msg.params?.source === 'human' || msg.params?.source === 'ai') ? msg.params.source : 'ai';
                    const res = await this.chronicleService.commitChanges({ paths, message, source });
                    return { id: msg.id, result: res };
                }

                case 'begin_external_edit': {
                    const paths = Array.isArray(msg.params?.paths) ? msg.params.paths : undefined;
                    const res = this.chronicleService.beginExternalEdit(paths);
                    return { id: msg.id, result: res };
                }

                case 'end_external_edit': {
                    const res = await this.chronicleService.endExternalEdit();
                    return { id: msg.id, result: res };
                }

                case 'pin_track': {
                    const trackId = msg.params?.trackId;
                    if (!trackId) {
                        return { id: msg.id, error: 'Parameter "trackId" is required.' };
                    }
                    const aliasName = msg.params?.aliasName ? String(msg.params.aliasName).trim() : undefined;
                    const ok = this.trackService.pinTrack(trackId, aliasName);
                    if (!ok) {
                        return { id: msg.id, error: `Track "${trackId}" not found or archived.` };
                    }
                    return {
                        id: msg.id,
                        result: {
                            success: true,
                            trackId,
                            aliasName,
                            pinnedTracks: this.trackService.getQuickAccessTracks()
                        }
                    };
                }

                case 'unpin_track': {
                    const trackId = msg.params?.trackId;
                    if (!trackId) {
                        return { id: msg.id, error: 'Parameter "trackId" is required.' };
                    }
                    const ok = this.trackService.unpinTrack(trackId);
                    return {
                        id: msg.id,
                        result: {
                            success: ok,
                            trackId,
                            pinnedTracks: this.trackService.getQuickAccessTracks()
                        }
                    };
                }

                case 'list_pinned_tracks': {
                    const pinned = this.trackService.getQuickAccessTracks();
                    const rootTrack = this.trackService.getRootTrack();
                    const activeTrackId = this.trackService.getActiveTrackId();
                    const result = pinned.map(p => {
                        const track = this.trackService.findTrackById(rootTrack, p.trackId);
                        const lineage = track ? this.trackService.getTrackLineage(track.id).map(t => t.name) : [];
                        return {
                            trackId: p.trackId,
                            trackName: track?.name || p.trackId,
                            aliasName: p.aliasName,
                            isActive: p.trackId === activeTrackId,
                            lineagePath: lineage.join(' → '),
                            pinnedAt: p.createdAt
                        };
                    });
                    return {
                        id: msg.id,
                        result: {
                            totalPinned: result.length,
                            pinnedTracks: result
                        }
                    };
                }

                case 'verify_storage': {
                    return {
                        id: msg.id,
                        result: ChronexDiskReader.verifyStorageOnDisk(this.chroniclesDir)
                    };
                }

                default:
                    return { id: msg.id, error: `Unknown action: ${msg.action}` };
            }
        } catch (err: any) {
            return { id: msg.id, error: err.message || String(err) };
        }
    }

    public updateChroniclesDir(newDir: string): void {
        if (!newDir || newDir === this.chroniclesDir) {
            return;
        }
        this.stop();
        this.chroniclesDir = newDir;
        this.start();
    }

    public stop(): void {
        if (this.server) {
            this.server.close();
            this.server = null;
        }
        if (this.bridgeInfoPath && fs.existsSync(this.bridgeInfoPath)) {
            try {
                fs.unlinkSync(this.bridgeInfoPath);
            } catch {
                // ignore cleanup error
            }
        }
    }
}
