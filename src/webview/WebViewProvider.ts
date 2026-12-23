// src/webview/WebViewProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { HistoryService } from '../services/HistoryService';
import { TrackService } from '../services/TrackService';
import { EvolutionMapManager } from './evolution-map/EvolutionMapManager';
import { ProjectGraphManager } from './project-graph/ProjectGraphManager';
import { FileHistoryManager } from './file-history/FileHistoryManager';
import { TrackTimelineManager } from './track-timeline/TrackTimelineManager';

export class WebViewProvider {
    private evolutionMapManager: EvolutionMapManager;
    private projectGraphManager: ProjectGraphManager;
    private trackTimelineManager: TrackTimelineManager;
    private fileHistoryManager: FileHistoryManager;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly historyService: HistoryService,
        private readonly trackService: TrackService,
    ) {
        this.evolutionMapManager = new EvolutionMapManager(
            this.context, this.historyService, this.trackService
        );

        this.projectGraphManager = new ProjectGraphManager(
            this.context, this.historyService, this.trackService
        );

        this.fileHistoryManager = new FileHistoryManager(
            this.context, this.historyService, this.trackService
        );

        this.trackTimelineManager = new TrackTimelineManager(
            this.context, this.historyService, this.trackService, this.fileHistoryManager
        );

    }

    public showEvolutionMap(): void {
        this.evolutionMapManager.show();
    }

    public showProjectGraph(): void {
        this.projectGraphManager.show();
    }

    public showTrackTimeline(trackId: string): void {
        this.trackTimelineManager.show(trackId);
    }

    public showFileHistory(trackId: string, relativePath: string, historyMode: 'full' | 'track' = 'track'): void {
        this.fileHistoryManager.show(trackId, relativePath, historyMode);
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

        const attachmentsPath = path.join(workspaceRoot, '.chronicles', 'attachments', checkpointId);

        if (fs.existsSync(attachmentsPath)) {
            const folderUri = vscode.Uri.file(attachmentsPath);
            vscode.env.openExternal(folderUri);
        } else {
            vscode.window.showWarningMessage(`Attachments folder for this checkpoint does not exist (Path: ${attachmentsPath}). It might be empty.`);
        }
    }
}