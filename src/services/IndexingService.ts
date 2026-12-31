// src/services/IndexingService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { HistoryService } from './HistoryService';
import { ParserService } from './ParserService';
import { TCommitTuple, ICodeEntity } from '../models/chronicle.models';
import { writeFileAtomic } from '../utils';

export interface IEntityVersion {
    timestamp: number;
    trackId: string;
    changeType: 'added' | 'modified' | 'deleted' | 'renamed';
    startLine: number;
    signature: string;
    contentHash: string;
    contentFingerprint?: string;
    bodyHash?: string;
    bodyTokens?: string[];
}

export interface IEntityRecord {
    stableId: string;
    type: string;
    filePath: string;
    names: { name: string, timestamp: number }[];
    versions: IEntityVersion[];
}

interface IGlobalIndex {
    keys: { [name: string]: string[] }; 
    files: { [fileHash: string]: string };
}

interface IFileShard {
    filePath: string;
    topology: string[];
    entities: { [stableId: string]: IEntityRecord };
}

export class IndexingService {
    private globalIndex: IGlobalIndex = { keys: {}, files: {} };
    private indicesDir: string | null = null;
    private shardsDir: string | null = null;
    private globalIndexPath: string | null = null;
    private workspaceRoot: string;

    constructor(
        private readonly historyService: HistoryService,
        private readonly parserService: ParserService
    ) {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders?.[0]) {
            throw new Error("IndexingService: No workspace folder is open.");
        }
        this.workspaceRoot = workspaceFolders[0].uri.fsPath;
    }

    public initialize(storageRoot: string): void {
        this.indicesDir = path.join(storageRoot, 'indices');
        this.shardsDir = path.join(this.indicesDir, 'shards');
        this.globalIndexPath = path.join(this.indicesDir, 'global_index.json');

        const oldIndexPath = path.join(storageRoot, 'search_index.json');
        if (fs.existsSync(oldIndexPath)) {
            console.log('[Chronex] Detected legacy search_index.json. Starting migration to sharded format...');
            this.migrateFromMonolith(oldIndexPath);
        } else {
            this.loadGlobalIndex();
        }
    }

    private migrateFromMonolith(oldPath: string): void {
        try {
            const rawData = fs.readFileSync(oldPath, 'utf-8');
            const oldIndex = JSON.parse(rawData);

            if (!fs.existsSync(this.indicesDir!)) {fs.mkdirSync(this.indicesDir!, { recursive: true });}
            if (!fs.existsSync(this.shardsDir!)) {fs.mkdirSync(this.shardsDir!, { recursive: true });}

            const files = oldIndex.file_topology || {};
            
            for (const filePath of Object.keys(files)) {
                const topologyIds = files[filePath];
                const fileHash = this._computePathHash(filePath);
                
                const shard: IFileShard = {
                    filePath: filePath,
                    topology: topologyIds,
                    entities: {}
                };

                for (const id of topologyIds) {
                    if (oldIndex.entities[id]) {
                        shard.entities[id] = oldIndex.entities[id];
                        
                        const rec = oldIndex.entities[id];
                        rec.names.forEach((n: any) => {
                            if (!this.globalIndex.keys[n.name]) {this.globalIndex.keys[n.name] = [];}
                            if (!this.globalIndex.keys[n.name].includes(fileHash)) {
                                this.globalIndex.keys[n.name].push(fileHash);
                            }
                        });
                    }
                }
                for (const id in oldIndex.entities) {
                    const rec = oldIndex.entities[id];
                    if (rec.filePath === filePath) {
                        shard.entities[id] = rec;
                         rec.names.forEach((n: any) => {
                            if (!this.globalIndex.keys[n.name]) {this.globalIndex.keys[n.name] = [];}
                            if (!this.globalIndex.keys[n.name].includes(fileHash)) {
                                this.globalIndex.keys[n.name].push(fileHash);
                            }
                        });
                    }
                }

                this.globalIndex.files[fileHash] = filePath;
                this._saveShard(shard);
            }

            this._saveGlobalIndex();
            
            fs.renameSync(oldPath, oldPath + '.bak');
            console.log('[Chronex] Migration completed successfully.');

        } catch (error) {
            console.error('[Chronex] Migration failed:', error);
        }
    }

    private loadGlobalIndex(): void {
        if (!this.globalIndexPath) {return;}
        try {
            if (fs.existsSync(this.globalIndexPath)) {
                const raw = fs.readFileSync(this.globalIndexPath, 'utf-8');
                this.globalIndex = JSON.parse(raw);
            }
        } catch (e) {
            console.error('[Chronex] Failed to load global index', e);
            this.globalIndex = { keys: {}, files: {} };
        }
    }

    private _saveGlobalIndex(): void {
        if (!this.globalIndexPath || !this.indicesDir) {return;}
        writeFileAtomic(this.globalIndexPath, JSON.stringify(this.globalIndex, null, 2), 'utf8');
    }

    private _computePathHash(filePath: string): string {
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        return crypto.createHash('md5').update(normalized).digest('hex');
    }

    private _loadShard(filePath: string): IFileShard {
        const fileHash = this._computePathHash(filePath);
        const shardPath = path.join(this.shardsDir!, `${fileHash}.json`);
        
        if (fs.existsSync(shardPath)) {
            try {
                return JSON.parse(fs.readFileSync(shardPath, 'utf-8'));
            } catch (e) {
                console.error(`[Chronex] Error loading shard for ${filePath}`, e);
            }
        }
        
        return {
            filePath,
            topology: [],
            entities: {}
        };
    }

    private _saveShard(shard: IFileShard): void {
        if (!this.shardsDir) {return;}
        const fileHash = this._computePathHash(shard.filePath);
        const shardPath = path.join(this.shardsDir, `${fileHash}.json`);
        writeFileAtomic(shardPath, JSON.stringify(shard, null, 2), 'utf8');
    }

    private _generateStableId(timestamp: number, trackId: string, entityName: string): string {
        const sanitized = entityName.toLowerCase().replace(/[^\w]/g, '').slice(0, 20);
        const rnd = Math.random().toString(36).substring(2, 6);
        return `${timestamp}-${sanitized}-${rnd}`;
    }

    private _computeHash(content: string): string {
        return crypto.createHash('md5').update(content.trim()).digest('hex').substring(0, 8);
    }

    private _generateContentFingerprint(entity: ICodeEntity): string {
        const contentPreview = entity.content.substring(0, Math.min(200, entity.content.length));
        return this._computeHash(entity.signature + contentPreview);
    }

    private _extractNormalizedBody(entity: ICodeEntity): string {
        const content = (entity.content || '').replace(/\r\n/g, '\n');
        const sig = (entity.signature || '').replace(/\r\n/g, '\n').trim();
        let body = content;
        if (sig && body.trimStart().startsWith(sig)) {
            const idx = body.indexOf(sig);
            body = body.slice(idx + sig.length);
        } else {
            const firstNl = body.indexOf('\n');
            body = firstNl !== -1 ? body.slice(firstNl + 1) : '';
        }
        return body.replace(/\s+/g, ' ').trim();
    }

    private _computeBodyHash(entity: ICodeEntity): string {
        const body = this._extractNormalizedBody(entity);
        return body ? this._computeHash(body) : '';
    }

    private _computeBodyTokens(entity: ICodeEntity): string[] {
        const body = this._extractNormalizedBody(entity);
        if (!body) { return []; }
        const matches = body.match(/[a-zA-Z_$][a-zA-Z0-9_$]{2,}/g) || [];
        return Array.from(new Set(matches)).slice(0, 80);
    }

    private _isSameFunctionBody(oldVer: IEntityVersion, newEntity: ICodeEntity): boolean {
        const newBodyHash = this._computeBodyHash(newEntity);
        if (oldVer.bodyHash && newBodyHash && oldVer.bodyHash === newBodyHash) {
            return true;
        }
        if (oldVer.bodyTokens && oldVer.bodyTokens.length > 0) {
            const newTokens = this._computeBodyTokens(newEntity);
            if (newTokens.length === 0) { return false; }
            const oldSet = new Set(oldVer.bodyTokens);
            const newSet = new Set(newTokens);
            let intersection = 0;
            for (const tok of oldSet) {
                if (newSet.has(tok)) { intersection++; }
            }
            const union = oldSet.size + newSet.size - intersection;
            const jaccard = union > 0 ? intersection / union : 0;
            return jaccard >= 0.45;
        }
        // Fallback for legacy shard versions without bodyHash/bodyTokens:
        // only treat as rename if full content hash matches identically
        return false;
    }
    private async _processCommit(commit: TCommitTuple): Promise<void> {
        const [timestamp, trackId, changes] = commit;
        const commitId = this.historyService.getCommitId(commit);
        if (!commitId) {return;}

        console.log(`\n[Idx] === COMMIT ${timestamp} ===`);

        const affectedFiles = new Set<string>();
        changes.forEach(c => affectedFiles.add(c[1]));
        if (changes[0][0] === 'RENAME') {affectedFiles.add(changes[0][2]);}

        let globalIndexDirty = false;

        for (const filePath of affectedFiles) {
            const shard = this._loadShard(filePath);
            const fileHash = this._computePathHash(filePath);

            if (!this.globalIndex.files[fileHash]) {
                this.globalIndex.files[fileHash] = filePath;
                globalIndexDirty = true;
            }

            const contentAfter = await this.historyService.reconstructFileAtTime(trackId, filePath, timestamp);
            const oldTopologyIds = shard.topology || [];
            const newEntities = contentAfter
                ? this.parserService.getEntities(contentAfter, filePath).filter(e => e.type !== 'comment')
                : [];
            
            if (!contentAfter && oldTopologyIds.length > 0) {
                console.log(`[Idx] File deleted: ${filePath}`);
                this._markAllDeleted(shard, oldTopologyIds, timestamp, trackId);
                shard.topology = [];
                this._saveShard(shard);
                continue;
            }

            console.log(`[Idx] Processing ${path.basename(filePath)} | Old IDs: ${oldTopologyIds.length} | New Ents: ${newEntities.length}`);

            const newTopologyIds: string[] = [];
            const newEntitiesWithHash = newEntities.map(e => ({
                entity: e,
                hash: this._computeHash(e.content)
            }));

            let oldIdx = 0;
            let newIdx = 0;
            while (oldIdx < oldTopologyIds.length || newIdx < newEntitiesWithHash.length) {
                const oldId = oldTopologyIds[oldIdx];
                const newItem = newEntitiesWithHash[newIdx];

                if (!newItem && oldId) {
                    const rec = shard.entities[oldId];
                    const lastVer = rec.versions.at(-1)!;
                    console.log(`   [DELETE-TAIL] ${lastVer.signature} (ID: ${oldId})`);
                    this._recordVersion(shard, oldId, timestamp, trackId, 'deleted', 0, lastVer.signature, lastVer.contentHash, lastVer.contentFingerprint); 
                    oldIdx++;
                    continue;
                }
                if (!oldId && newItem) {
                    console.log(`   [ADD-TAIL] ${newItem.entity.signature}`);
                    const newId = this._createNewEntity(shard, newItem.entity, newItem.hash, timestamp, trackId, filePath);
                    globalIndexDirty = true; // Added new entity -> need to update global keys
                    newTopologyIds.push(newId);
                    newIdx++;
                    continue;
                }

                const oldRec = shard.entities[oldId];
                if (!oldRec) { 
                    oldIdx++; continue; 
                }
                const lastVer = oldRec.versions[oldRec.versions.length - 1];

                if (newItem.entity.signature === lastVer.signature &&
                    newItem.hash === lastVer.contentHash &&
                    (!lastVer.contentFingerprint || !this._generateContentFingerprint(newItem.entity) ||
                     this._generateContentFingerprint(newItem.entity) === lastVer.contentFingerprint)) {
                    newTopologyIds.push(oldId);
                    oldIdx++;
                    newIdx++;
                    continue;
                }

                if (newItem.entity.signature === lastVer.signature) {
                    console.log(`   [MODIFIED] ${lastVer.signature} (ID: ${oldId})`);
                    this._recordVersion(
                        shard, oldId, timestamp, trackId, 'modified',
                        newItem.entity.startLine, newItem.entity.signature, newItem.hash,
                        this._generateContentFingerprint(newItem.entity),
                        this._computeBodyHash(newItem.entity),
                        this._computeBodyTokens(newItem.entity)
                    );
                    newTopologyIds.push(oldId);
                    oldIdx++;
                    newIdx++;
                    continue;
                }

                let foundOldInNew = -1;
                for (let k = newIdx + 1; k < newEntitiesWithHash.length; k++) {
                    const futureNew = newEntitiesWithHash[k];
                    if (futureNew.entity.signature === lastVer.signature) {
                        foundOldInNew = k; break;
                    }
                }

                if (foundOldInNew !== -1) {
                    console.log(`   [INSERT] ${newItem.entity.signature} inserted before ${lastVer.signature}`);
                    const newId = this._createNewEntity(shard, newItem.entity, newItem.hash, timestamp, trackId, filePath);
                    globalIndexDirty = true;
                    newTopologyIds.push(newId);
                    newIdx++; 
                    continue;
                }
                let foundNewInOld = -1;
                for (let k = oldIdx + 1; k < oldTopologyIds.length; k++) {
                    const futureOldId = oldTopologyIds[k];
                    const futureRec = shard.entities[futureOldId];
                    const futureVer = futureRec?.versions.at(-1);
                    if (futureVer && futureVer.signature === newItem.entity.signature) {
                        foundNewInOld = k; break;
                    }
                }

                if (foundNewInOld !== -1) {
                    console.log(`   [DELETED] ${lastVer.signature}`);
                    this._recordVersion(shard, oldId, timestamp, trackId, 'deleted', 0, lastVer.signature, lastVer.contentHash, lastVer.contentFingerprint, lastVer.bodyHash, lastVer.bodyTokens);
                    oldIdx++;
                    continue;
                }

                if (oldRec.type === newItem.entity.type && this._isSameFunctionBody(lastVer, newItem.entity)) {
                    console.log(`   [RENAME] ${lastVer.signature} -> ${newItem.entity.signature} (ID: ${oldId})`);
                    
                    if (!this.globalIndex.keys[newItem.entity.label]) {
                        this.globalIndex.keys[newItem.entity.label] = [];
                    }
                    if (!this.globalIndex.keys[newItem.entity.label].includes(fileHash)) {
                        this.globalIndex.keys[newItem.entity.label].push(fileHash);
                    }
                    if (newItem.entity.signature) {
                        if (!this.globalIndex.keys[newItem.entity.signature]) {
                            this.globalIndex.keys[newItem.entity.signature] = [];
                        }
                        if (!this.globalIndex.keys[newItem.entity.signature].includes(fileHash)) {
                            this.globalIndex.keys[newItem.entity.signature].push(fileHash);
                        }
                    }
                    globalIndexDirty = true;

                    oldRec.names.push({ name: newItem.entity.label, timestamp });

                    this._recordVersion(
                        shard, oldId, timestamp, trackId, 'renamed',
                        newItem.entity.startLine, newItem.entity.signature, newItem.hash,
                        this._generateContentFingerprint(newItem.entity),
                        this._computeBodyHash(newItem.entity),
                        this._computeBodyTokens(newItem.entity)
                    );
                    
                    newTopologyIds.push(oldId);
                    oldIdx++;
                    newIdx++;
                    continue;
                }

                console.log(`   [REPLACE] ${lastVer.signature} -> ${newItem.entity.signature}`);
                this._recordVersion(shard, oldId, timestamp, trackId, 'deleted', 0, lastVer.signature, lastVer.contentHash, lastVer.contentFingerprint);
                
                const newId = this._createNewEntity(shard, newItem.entity, newItem.hash, timestamp, trackId, filePath);
                globalIndexDirty = true;
                newTopologyIds.push(newId);
                
                oldIdx++;
                newIdx++;
            }

            shard.topology = newTopologyIds;
            this._saveShard(shard);
        }

        if (globalIndexDirty) {
            this._saveGlobalIndex();
        }
    }

    private _markAllDeleted(shard: IFileShard, ids: string[], timestamp: number, trackId: string) {
        for (const id of ids) {
            const rec = shard.entities[id];
            if (!rec) {continue;}
            const last = rec.versions[rec.versions.length-1];
            if (last.changeType !== 'deleted') {
                this._recordVersion(shard, id, timestamp, trackId, 'deleted', 0, last.signature, last.contentHash, last.contentFingerprint);
            }
        }
    }

    private _createNewEntity(shard: IFileShard, entity: ICodeEntity, hash: string, timestamp: number, trackId: string, filePath: string): string {
        const stableId = this._generateStableId(timestamp, trackId, entity.label);
        shard.entities[stableId] = {
            stableId,
            type: entity.type,
            filePath,
            names: [{ name: entity.label, timestamp }],
            versions: [{
                timestamp, trackId, changeType: 'added',
                startLine: entity.startLine, signature: entity.signature,
                contentHash: hash,
                contentFingerprint: this._generateContentFingerprint(entity),
                bodyHash: this._computeBodyHash(entity),
                bodyTokens: this._computeBodyTokens(entity)
            }]
        };
        const fileHash = this._computePathHash(filePath);
        const addIndexKey = (key: string) => {
            if (!key) { return; }
            if (!this.globalIndex.keys[key]) {
                this.globalIndex.keys[key] = [];
            }
            if (!this.globalIndex.keys[key].includes(fileHash)) {
                this.globalIndex.keys[key].push(fileHash);
            }
        };
        addIndexKey(entity.label);
        addIndexKey(entity.signature);
        addIndexKey(stableId);

        return stableId;
    }

    private _recordVersion(shard: IFileShard, stableId: string, timestamp: number, trackId: string, type: 'modified'|'deleted'|'renamed', startLine: number, signature: string, hash: string, contentFingerprint?: string, bodyHash?: string, bodyTokens?: string[]) {
        const rec = shard.entities[stableId];
        const lastVer = rec.versions[rec.versions.length - 1];
        
        if (type !== 'deleted' && lastVer.changeType !== 'deleted') {
            if (lastVer.contentHash === hash && lastVer.signature === signature) {
                return;
            }
        }

        rec.versions.push({
            timestamp, trackId, changeType: type,
            startLine, signature,
            contentHash: hash,
            contentFingerprint,
            bodyHash,
            bodyTokens
        });
    }

    public async updateIndexForCommit(commit: TCommitTuple): Promise<void> {
        await this._processCommit(commit);
    }
    
    public async search(query: string): Promise<IEntityRecord[]> {
        const results: IEntityRecord[] = [];
        let fileHashes = this.globalIndex.keys[query];
        if (!fileHashes || fileHashes.length === 0) {
            fileHashes = Object.keys(this.globalIndex.files);
        }
        const seen = new Set<string>();
        for (const hash of fileHashes) {
            const filePath = this.globalIndex.files[hash];
            if (filePath) {
                const shard = this._loadShard(filePath);                
                for (const id in shard.entities) {
                    const rec = shard.entities[id];
                    if (seen.has(rec.stableId)) { continue; }
                    
                    const isStableIdMatch = rec.stableId === query;
                    const lastVer = rec.versions[rec.versions.length - 1];
                    const isDeleted = lastVer?.changeType === 'deleted';

                    if (isStableIdMatch) {
                        seen.add(rec.stableId);
                        results.push(rec);
                    } else if (!isDeleted) {
                        const isNameMatch = rec.names.some(n => n.name === query);
                        const isSigMatch = lastVer && (lastVer.signature === query || lastVer.signature.includes(query));
                        if (isNameMatch || isSigMatch) {
                            seen.add(rec.stableId);
                            results.push(rec);
                        }
                    }
                }
            }
        }
        return results;
    }

    public async getRecordsForFile(filePath: string): Promise<IEntityRecord[]> {
        const shard = this._loadShard(filePath);
        return Object.values(shard.entities);
    }

    public purgePaths(filePaths: Iterable<string>): number {
        const hashesToRemove = new Set<string>();
        let removedShards = 0;

        for (const fp of filePaths) {
            const hash = this._computePathHash(fp);
            hashesToRemove.add(hash);
            if (this.shardsDir) {
                const shardPath = path.join(this.shardsDir, `${hash}.json`);
                if (fs.existsSync(shardPath)) {
                    try {
                        fs.unlinkSync(shardPath);
                        removedShards++;
                    } catch (e) {
                        console.error(`[IndexingService] Failed to remove shard ${shardPath}:`, e);
                    }
                }
            }
        }

        if (hashesToRemove.size === 0) { return 0; }

        let indexDirty = false;
        for (const hash of hashesToRemove) {
            if (hash in this.globalIndex.files) {
                delete this.globalIndex.files[hash];
                indexDirty = true;
            }
        }
        for (const sym of Object.keys(this.globalIndex.keys)) {
            const arr = this.globalIndex.keys[sym];
            const filtered = arr.filter(h => !hashesToRemove.has(h));
            if (filtered.length !== arr.length) {
                indexDirty = true;
                if (filtered.length === 0) {
                    delete this.globalIndex.keys[sym];
                } else {
                    this.globalIndex.keys[sym] = filtered;
                }
            }
        }
        if (indexDirty) {
            this._saveGlobalIndex();
        }
        return removedShards;
    }

    public async buildFullIndex(): Promise<void> {
        // Reset Everything
        if (this.shardsDir && fs.existsSync(this.shardsDir)) {
            fs.rmSync(this.shardsDir, { recursive: true, force: true });
        }
        this.globalIndex = { keys: {}, files: {} };
        this._saveGlobalIndex();

        const allCommits = this.historyService.getAllCommits();
        
        vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Rebuilding Index (Sharded)..."
        }, async (p) => {
            for (let i = 0; i < allCommits.length; i++) {
                p.report({ message: `${i+1}/${allCommits.length}`, increment: 100/allCommits.length });
                await this._processCommit(allCommits[i]);
            }
        });
    }
}