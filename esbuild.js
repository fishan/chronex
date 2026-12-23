/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

const esbuild = require('esbuild');

const isWatch = process.argv.includes('--watch');
const isProd = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const commonOptions = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    sourcemap: !isProd,
    minifyWhitespace: isProd,
    minifySyntax: isProd,
    minifyIdentifiers: false,
    logLevel: 'info'
};

async function main() {
    const extCtx = await esbuild.context({
        ...commonOptions,
        entryPoints: ['src/extension.ts'],
        outfile: 'out/extension.js',
        external: ['vscode']
    });

    const mcpCtx = await esbuild.context({
        ...commonOptions,
        entryPoints: ['src/mcp/server.ts'],
        outfile: 'out/mcp/server.js'
    });

    if (isWatch) {
        await Promise.all([extCtx.watch(), mcpCtx.watch()]);
        console.log('[esbuild] Watching extension & MCP server...');
    } else {
        await Promise.all([extCtx.rebuild(), mcpCtx.rebuild()]);
        await Promise.all([extCtx.dispose(), mcpCtx.dispose()]);
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
