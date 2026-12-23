// src/services/IconService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';

export class IconService {

    private static iconCache: Map<string, vscode.Uri> = new Map();
    public static createColorBadge(color: string): vscode.Uri {
        const cacheKey = `badge-${color}`;
        if (this.iconCache.has(cacheKey)) {
            return this.iconCache.get(cacheKey)!;
        }

        const svg = `
        <svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">
            <rect x="14" width="2" height="16" fill="${color}" />
        </svg>`;

        const iconUri = vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
        this.iconCache.set(cacheKey, iconUri);
        return iconUri;
    }
}