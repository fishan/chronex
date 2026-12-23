// src/models/parsing.models.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

export interface IParserRule {
    id: string;
    regex: string;
    labelCaptureGroup: number;
}

export interface IParserRuleGroup {
    displayName: string;
    rules: IParserRule[]; 
}

export interface IParserConfiguration {
    [entityType: string]: IParserRuleGroup;
}

