// src/services/TransferService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as yazl from 'yazl';
import * as yauzl from 'yauzl';
import { TrackService } from './TrackService';
import { HistoryService } from './HistoryService';
import { ChronicleService } from './ChronicleService';
import { IOperation, ITrack } from '../models/chronicle.models';
import { resolveSafeWorkspacePath, resolveSafeSubpath, validateImportedTrackArchive } from '../utils';

const MAX_IMPORT_JSON_BYTES = 200 * 1024 * 1024; // 200 MB zip-bomb guard
const MAX_ZIP_ENTRIES = 100; // Guard against zip entry-count flood DoS

interface ITrackExportData {
    version: number;
    name: string;
    createdAt: number;
    exportedAt: number;
    originalTrackId: string;
    parentId: string | null; 
    branchTimestamp: number;
    delta: IOperation[];
}

export class TransferService {
    constructor(
        private trackService: TrackService,
        private historyService: HistoryService,
        private chronicleService: ChronicleService
    ) {}

    public async exportTrack(trackId: string): Promise<void> {
        const track = this.trackService.findTrackById(this.trackService.getRootTrack(), trackId);
        if (!track) {
            vscode.window.showErrorMessage(`Track ${trackId} not found.`);
            return;
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Exporting track '${track.name}'...`,
            cancellable: false
        }, async (progress) => {
            try {
                progress.report({ message: "Analyzing track history..." });
                const { start, end } = await this.historyService.getTrackDateBoundaries(trackId);

                progress.report({ message: "Calculating base state..." });
                const stateBefore = await this.historyService.reconstructTrackStateAtTime(trackId, start - 1);

                progress.report({ message: "Calculating final state..." });
                const stateAfter = await this.historyService.reconstructTrackStateAtTime(trackId, end);

                progress.report({ message: "Generating squeezed delta..." });
                const delta = this.historyService.generateDeltaBetweenStates(stateBefore, stateAfter);

                const exportData: ITrackExportData = {
                    version: 1,
                    name: track.name,
                    createdAt: track.createdAt,
                    exportedAt: Date.now(),
                    originalTrackId: track.id,
                    parentId: track.parentId,
                    branchTimestamp: track.createdAt,
                    delta: delta
                };

                const saveUri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file(`${track.name.replace(/\s+/g, '-')}.chronex`),
                    filters: { 'Chronex Track': ['chronex'] },
                    title: 'Export Track'
                });

                if (saveUri) {
                    progress.report({ message: "Compressing and saving..." });
                    await this.compressAndSave(saveUri.fsPath, exportData);
                    vscode.window.showInformationMessage(`Track '${track.name}' exported successfully.`);
                }

            } catch (error: any) {
                vscode.window.showErrorMessage(`Export failed: ${error.message}`);
                console.error(error);
            }
        });
    }

    public async importTrack(): Promise<void> {
        const uris = await vscode.window.showOpenDialog({
            canSelectMany: false,
            filters: { 'Chronex Track': ['chronex'] },
            title: 'Import Track'
        });

        if (!uris || uris.length === 0) { return; }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Reading import file...",
            cancellable: false
        }, async (progress) => {
            try {
                progress.report({ message: "Decompressing..." });
                const data = await this.readAndDecompress(uris[0].fsPath);

                progress.report({ message: "Scanning imported track for security issues..." });
                const workspaceRoot = this.trackService.getWorkspaceRoot();
                const scan = validateImportedTrackArchive(workspaceRoot, data);
                if (!scan.ok) {
                    const details = scan.errors.slice(0, 5).join('\n• ');
                    throw new Error(`Security scan blocked track import:\n• ${details}`);
                }

                if (scan.warnings.length > 0) {
                    const proceedBtn = 'Import Anyway';
                    const cancelBtn = 'Cancel';
                    const warningList = scan.warnings.slice(0, 8).map(w => `• ${w}`).join('\n');
                    const moreCount = scan.warnings.length > 8 ? `\n...and ${scan.warnings.length - 8} more` : '';
                    const decision = await vscode.window.showWarningMessage(
                        `Security review for imported track "${data.name}" (${scan.summary.creates} created, ${scan.summary.modifies} modified, ${scan.summary.deletes} deleted, ${scan.summary.renames} renamed).`,
                        { modal: true, detail: `Flagged items:\n${warningList}${moreCount}` },
                        proceedBtn,
                        cancelBtn
                    );
                    if (decision !== proceedBtn) {
                        return;
                    }
                }

                let parentTrack: ITrack | null = null;
                const rootTrack = this.trackService.getRootTrack();

                if (data.parentId === null) {
                    if (rootTrack && rootTrack.id === data.originalTrackId) {
                        parentTrack = null; 
                    } else {
                        throw new Error("Cannot import a root track. ID mismatch.");
                    }
                } else {
                    parentTrack = this.trackService.findTrackById(rootTrack, data.parentId);
                    if (!parentTrack) {
                        throw new Error(`Parent track with ID '${data.parentId}' not found. Import impossible.`);
                    }
                }

                const existingTrack = this.trackService.findTrackById(rootTrack, data.originalTrackId);
                
                if (existingTrack) {
                    const choice = await vscode.window.showQuickPick(
                        [
                            { label: 'Merge (Update Track)', description: 'Update existing track with imported changes', mode: 'merge' },
                            { label: 'Create New Branch', description: 'Import as a separate copy', mode: 'branch' }
                        ],
                        { placeHolder: `Track '${data.name}' already exists. What to do?` }
                    );
                    
                    if (!choice) { return; }

                    if (choice.mode === 'merge') {
                        await this.performMergeImport(existingTrack.id, data, progress);
                    } else {
                        await this.performBranchImport(parentTrack!, data, progress);
                    }
                } else {
                    await this.performBranchImport(parentTrack, data, progress, data.originalTrackId); 
                }

            } catch (error: any) {
                vscode.window.showErrorMessage(`Import failed: ${error.message}`);
                console.error(error);
            }
        });
    }

    private compressAndSave(filePath: string, data: ITrackExportData): Promise<void> {
        return new Promise((resolve, reject) => {
            const zipfile = new yazl.ZipFile();
            zipfile.addBuffer(Buffer.from(JSON.stringify(data)), "track.json");
            
            const writeStream = fs.createWriteStream(filePath);
            
            zipfile.outputStream.pipe(writeStream)
                .on("close", () => resolve())
                .on("error", (err) => reject(err));
                
            zipfile.end();
        });
    }

    private readAndDecompress(filePath: string): Promise<ITrackExportData> {
        return new Promise((resolve, reject) => {
            yauzl.open(filePath, { lazyEntries: true }, (err, zipfile) => {
                if (err) {
                    return reject(err);
                }
                if (!zipfile) {
                    return reject(new Error("Failed to open zip file."));
                }

                let entryCount = 0;
                zipfile.readEntry();
                zipfile.on("entry", (entry) => {
                    entryCount++;
                    if (entryCount > MAX_ZIP_ENTRIES) {
                        zipfile.close();
                        reject(new Error(`Import archive exceeds maximum allowed entry count (${MAX_ZIP_ENTRIES}).`));
                        return;
                    }
                    if (entry.fileName === "track.json") {
                        zipfile.openReadStream(entry, (err, readStream) => {
                            if (err) {
                                return reject(err);
                            }
                            if (!readStream) {
                                return reject(new Error("Failed to read stream."));
                            }

                            const chunks: Buffer[] = [];
                            let totalBytes = 0;
                            let aborted = false;
                            readStream.on("data", (chunk: Buffer) => {
                                if (aborted) { return; }
                                totalBytes += chunk.length;
                                if (totalBytes > MAX_IMPORT_JSON_BYTES) {
                                    aborted = true;
                                    readStream.destroy();
                                    zipfile.close();
                                    reject(new Error(`Import archive exceeds maximum allowed uncompressed size (${MAX_IMPORT_JSON_BYTES / (1024 * 1024)} MB).`));
                                    return;
                                }
                                chunks.push(chunk);
                            });
                            readStream.on("end", () => {
                                if (aborted) { return; }
                                try {
                                    const jsonString = Buffer.concat(chunks).toString('utf-8');
                                    resolve(JSON.parse(jsonString));
                                    zipfile.close();
                                } catch (e) {
                                    reject(e);
                                    zipfile.close();
                                }
                            });
                            readStream.on("error", (streamErr) => {
                                if (!aborted) {
                                    aborted = true;
                                    zipfile.close();
                                    reject(streamErr);
                                }
                            });
                        });
                    } else {
                        zipfile.readEntry();
                    }
                });

                zipfile.on("end", () => {
                    reject(new Error("Invalid Chronex file: track.json not found inside the archive."));
                });

                zipfile.on("error", (err) => reject(err));
            });
        });
    }

    private async performMergeImport(targetTrackId: string, data: ITrackExportData, progress: vscode.Progress<{ message?: string }>) {
        progress.report({ message: "Calculating sync delta..." });
        const localState = await this.historyService.reconstructTrackStateAtTime(targetTrackId, Date.now());
        let baseStateForImport = new Map<string, string>();
        if (data.parentId) {
            baseStateForImport = await this.historyService.reconstructTrackStateAtTime(data.parentId, data.branchTimestamp - 1);
        }
        const importedState = this.historyService.simulateStateFromDelta(baseStateForImport, data.delta);
        const mergeDelta = this.historyService.generateDeltaBetweenStates(localState, importedState);

        if (mergeDelta.length === 0) {
            vscode.window.showInformationMessage("Track is already up to date.");
            return;
        }

        progress.report({ message: "Applying updates..." });
        await this.historyService.finalizeAndSaveEpisode(targetTrackId, true);
        await this.chronicleService.processImportedDelta(targetTrackId, mergeDelta);
        const now = Date.now();
        await this.historyService.createSyntheticEpisode(targetTrackId, mergeDelta, now, now + 1000);

        if (this.trackService.getActiveTrackId() === targetTrackId) {
            progress.report({ message: "Updating workspace..." });
            await this.trackService.switchTrack(targetTrackId);
        }
        vscode.window.showInformationMessage(`Track '${data.name}' merged successfully.`);
    }

    private async performBranchImport(parentTrack: ITrack | null, data: ITrackExportData, progress: vscode.Progress<{ message?: string }>, forceId?: string) {
        progress.report({ message: "Creating track..." });
        let newName = data.name;
        if (!forceId) {
            const inputName = await vscode.window.showInputBox({
                prompt: "Enter name for imported branch",
                value: `${data.name} (Copy)`
            });
            if (!inputName) { return; }
            newName = inputName;
        }

        const creationTime = Date.now();
        const safeForceId = forceId && !/[\/\\]|\.\./.test(forceId) ? forceId : undefined;
        const newTrackId = safeForceId || `${creationTime}-imported`;
        
        const newTrack: ITrack = {
            id: newTrackId,
            parentId: parentTrack ? parentTrack.id : null,
            name: newName,
            createdAt: creationTime,
            color: 'charts.green',
            status: 'active',
            type: 'standard',
            tracks: [],
            checkpoints: [],
            files: [],
            events: [],
            activityPeriods: [{ startTime: creationTime }]
        };

        if (parentTrack) {
            parentTrack.tracks.push(newTrack);
        } else {
             throw new Error("Root track restoration not supported via standard import.");
        }

        const tracksDir = this.trackService.getTracksDir();
        if (!tracksDir) {
            throw new Error("Tracks directory is not initialized. Cannot import track.");
        }

        const safeTrackDir = resolveSafeSubpath(tracksDir, newTrackId);
        if (!safeTrackDir) {
            throw new Error(`Unsafe track ID in imported archive: "${newTrackId}".`);
        }
        fs.mkdirSync(safeTrackDir, { recursive: true });
        this.trackService.saveIndex(); 
        
        progress.report({ message: "Materializing history..." });
        await this.chronicleService.processImportedDelta(newTrackId, data.delta);

        progress.report({ message: "Creating episode..." });
        await this.historyService.createSyntheticEpisode(newTrackId, data.delta, creationTime, creationTime + 1000);

        const shouldSwitch = await vscode.window.showInformationMessage(
            `Track '${newName}' imported. Switch to it?`, "Yes", "No"
        );

        if (shouldSwitch === "Yes") {
            await this.trackService.switchTrack(newTrackId);
        }
    }
}