// src/mcp/types.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

/**
 * MCP (Model Context Protocol) and Chronex Bridge Types
 */

export interface IMcpToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export interface IMcpTool {
    name: string;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, {
            type: string;
            description: string;
            enum?: string[];
            items?: any;
            default?: any;
            minimum?: number;
            maximum?: number;
        }>;
        required?: string[];
        additionalProperties?: boolean;
    };
    annotations?: IMcpToolAnnotations;
}

export interface IMcpCallResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}

export interface IBridgeConnectionInfo {
    port: number;
    token: string;
    pid: number;
    workspaceRoot: string;
    chroniclesDir: string;
    updatedAt: number;
}

export interface IBridgeMessage {
    id: string | number;
    action: string;
    params?: any;
    token?: string;
}

export interface IBridgeResponse {
    id: string | number;
    result?: any;
    error?: string;
}

