// src/services/DndService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import { FileItem } from '../models/FileItem';
import * as vscode from 'vscode';

export class DndService {
    private payload: readonly FileItem[] | null = null;
    private static instance: DndService;

    public static getInstance(): DndService {
        if (!DndService.instance) {
            DndService.instance = new DndService();
        }
        return DndService.instance;
    }

    public startDrag(source: readonly FileItem[]): void {
        // console.log(`[DndService] Drag started. Storing ${source.length} items.`);
        this.payload = source;
    }

    public getPayload(): readonly FileItem[] | null {
        // console.log(`[DndService] Payload requested. Returning ${this.payload?.length || 0} items.`);
        return this.payload;
    }

    public endDrag(): void {
        // console.log(`[DndService] Drag ended. Clearing payload.`);
        this.payload = null;
    }
}