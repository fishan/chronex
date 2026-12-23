/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
import * as fs from 'fs';
import * as path from 'path';

function generateThemeList(): void {
    const stylesDir = path.join(process.cwd(), 'media', 'styles');

    try {
        if (!fs.existsSync(stylesDir)) {
            console.error(`Directory not found: ${stylesDir}`);
            return;
        }
        const files = fs.readdirSync(stylesDir);
        const themes = files
            .filter(file => file.endsWith('.css'))
            .map(file => file.replace('.css', ''));

        const themesString = themes.map(theme => `'${theme}'`).join(', ');
        const output = `const availableThemes = [${themesString}];`;
        // console.log(output);

    } catch (error) {
        console.error('Error reading files:', error);
    }
}

generateThemeList();