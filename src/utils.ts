// src/utils.ts
/*
 * Copyright (c) 2025 Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * * Free for personal, non-commercial use.
 * Commercial use requires a paid subscription.
 * See LICENSE file for details.
 */

import * as micromatch from 'micromatch';

export function normalizePath(p: string): string {
    return p.replace(/\\/g, '/');
}

// Matches a workspace-relative path against exclusion globs.
// dot: true is required: without it a globstar does not cross folders or files whose names start with a dot,
// so `**/node_modules/**` misses `node_modules/.cache/...` and `**/build/**` misses `build/.htaccess`.
export function matchesExclude(relativePath: string, patterns: string[]): boolean {
    if (!patterns || patterns.length === 0) {
        return false;
    }
    return micromatch.isMatch(normalizePath(relativePath), patterns, { dot: true });
}