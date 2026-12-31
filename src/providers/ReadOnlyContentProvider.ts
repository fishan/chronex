// src/providers/ReadOnlyContentProvider.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import { HistoryService } from '../services/HistoryService';

export class ReadOnlyContentProvider implements vscode.TextDocumentContentProvider {
    
    readonly onDidChange = new vscode.EventEmitter<vscode.Uri>().event;

    constructor(private historyService: HistoryService) {}

    public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        try {
            const params = new URLSearchParams(uri.query);
            const trackId = params.get('trackId');
            const relativePath = params.get('relativePath');
            const timestampStr = params.get('timestamp'); 

            if (!trackId || !relativePath) {
                return `// [Chronicle Explorer] Error: Failed to load file. Missing trackId or relativePath.`;
            }

            let content: string | null = null;

            if (timestampStr) {
                const timestamp = parseInt(timestampStr, 10);
                content = await this.historyService.reconstructFileAtTime(trackId, relativePath, timestamp);
            } else {
                // A deleted file has no current state: show what it held right before deletion.
                content = await this.historyService.reconstructFileState(trackId, relativePath)
                    ?? (await this.historyService.getLastSavedVersion(trackId, relativePath))?.content
                    ?? null;
            }
            
            if (content === null) {
                const timeInfo = timestampStr ? `at time ${new Date(parseInt(timestampStr, 10)).toLocaleString()}` : '';
                return `// [Chronicle Explorer] Error: File '${relativePath}' not found in track history '${trackId}' ${timeInfo}.`;
            }

            return content;
        } catch (error: any) {
            console.error('[Chronicle Explorer] Error in ReadOnlyContentProvider:', error);
            return `// [Chronicle Explorer] An unexpected error occurred while assembling the file.\n// Details in the developer console (Help > Toggle Developer Tools).\n\n// Error: ${error.message}`;
        }
    }
}