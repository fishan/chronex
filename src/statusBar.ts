// src/statusBar.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import { TrackService } from './services/TrackService';

export function updateStatusBar(trackService: TrackService, statusBarItem: vscode.StatusBarItem): void {
    const activeId = trackService.getActiveTrackId();
    if (activeId) {
        const track = trackService.getTracks().find(t => t.id === activeId);
        if (track) {
            statusBarItem.text = `$(repo-fork) ${track.name}`;
            statusBarItem.tooltip = `Chronicle Active Track: ${track.name}`;
            statusBarItem.command = 'chronex.chronicle.focus';
            statusBarItem.show();
            return;
        }
    }
    statusBarItem.hide();
}