// test/suite/chronex_workshop_notes.test.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TestHarness } from './harness';
import { WorkshopProvider } from '../../providers/WorkshopProvider';

// Backs the MCP tools chronex_workshop_create_note / chronex_workshop_delete_note.
suite('Chronex Workshop: create and delete notes (MCP)', () => {
    let harness: TestHarness;
    let workshop: WorkshopProvider;

    const allNotes = (): Array<{ id: string; title: string; workbench: string }> => {
        const out: Array<{ id: string; title: string; workbench: string }> = [];
        const walk = (node: any) => {
            if (!node) { return; }
            for (const n of node.notes || []) { out.push({ id: n.id, title: n.title, workbench: node.name }); }
            (node.workbenches || []).forEach(walk);
        };
        walk(workshop.getWorkshopSummary().workshop);
        return out;
    };

    suiteSetup(async function () {
        this.timeout(30000);
        harness = new TestHarness();
        await harness.setup();
        workshop = harness.getService('workshopProvider');
    });

    suiteTeardown(async () => {
        await harness.cleanup();
    });

    test('create_note always creates a new note, even with the same title', () => {
        const a = workshop.createOrUpdateNoteProgrammatic({ title: 'Plan', content: '- [ ] step 1', forceNew: true });
        const b = workshop.createOrUpdateNoteProgrammatic({ title: 'Plan', content: 'second', forceNew: true });
        assert.strictEqual(a.created, true);
        assert.strictEqual(b.created, true);
        assert.notStrictEqual(a.noteId, b.noteId, 'Two separate notes are expected');
        assert.strictEqual(allNotes().filter(n => n.title === 'Plan').length, 2);
        assert.strictEqual(fs.readFileSync(path.join(harness.workspaceRoot, a.filePath), 'utf8'), '- [ ] step 1');
    });

    test('create_note puts the note into the named workbench and rejects an unknown one', () => {
        const wb = workshop.createWorkbenchProgrammatic({ name: 'Bench' });
        const n = workshop.createOrUpdateNoteProgrammatic({ title: 'Inside', workbenchName: 'Bench', forceNew: true });
        assert.strictEqual(n.workbenchId, wb.id);
        assert.throws(() => workshop.createOrUpdateNoteProgrammatic({ title: 'X', workbenchName: 'No such bench', forceNew: true }));
    });

    test('delete_note by an ambiguous title fails and lists the IDs', async () => {
        await assert.rejects(workshop.deleteNoteProgrammatic({ title: 'Plan' }), /Several notes/);
        assert.strictEqual(allNotes().filter(n => n.title === 'Plan').length, 2, 'Nothing may be deleted');
    });

    test('delete_note by noteId removes the entry and the file', async () => {
        const target = allNotes().find(n => n.title === 'Plan')!;
        const res = await workshop.deleteNoteProgrammatic({ noteId: target.id });
        assert.strictEqual(res.deleted, true);
        assert.strictEqual(res.noteId, target.id);
        assert.ok(!allNotes().some(n => n.id === target.id), 'Entry must be gone');
        assert.ok(!fs.existsSync(path.join(harness.workspaceRoot, res.filePath)), 'File must be gone');
    });

    test('delete_note by a unique title works; unknown note gives an error', async () => {
        const res = await workshop.deleteNoteProgrammatic({ title: 'Inside', workbenchId: 'Bench' });
        assert.strictEqual(res.title, 'Inside');
        await assert.rejects(workshop.deleteNoteProgrammatic({ noteId: 'missing-id' }), /not found/);
        await assert.rejects(workshop.deleteNoteProgrammatic({}), /noteId/);
    });
});
