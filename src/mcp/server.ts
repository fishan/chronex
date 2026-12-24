#!/usr/bin/env node
// src/mcp/server.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
import * as readline from 'readline';
import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { ChronexDiskReader } from './disk-reader';
import { IMcpTool, IBridgeConnectionInfo, IBridgeResponse } from './types';
import { resolveSafeWorkspacePath, writeFileAtomic, withChroniclesLock } from '../utils';

const TOOLS: IMcpTool[] = [
    {
        name: 'chronex_status',
        description: 'Get the current Chronex workspace status, active track, mainstream track and lineage path (from root to latest mainstream branch), AI mode state, and summary of tracks and checkpoints. Read-only; safe to call first in any session.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'Get Chronex Workspace Status',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_list_tracks',
        description: 'List all tracks (experiment branches/ideas) in the Chronex workspace with status, mainstream marker, mainstream lineage path, and creation timestamps. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'List Chronex Tracks',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_create_track',
        description: 'Create a new isolated track (branch) from the active track for experimenting or implementing a feature without touching Git.',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Name of the new track, e.g. "ai/refactor-auth" or "exp/vector-search".'
                }
            },
            required: ['name'],
            additionalProperties: false
        },
        annotations: {
            title: 'Create Experiment Track',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_switch_track',
        description: 'Switch the workspace to an existing track by trackId, restoring that track\'s file state onto disk (prior state is automatically preserved in Chronex history).',
        inputSchema: {
            type: 'object',
            properties: {
                trackId: {
                    type: 'string',
                    description: 'The unique ID of the track to switch to (see chronex_list_tracks).'
                }
            },
            required: ['trackId'],
            additionalProperties: false
        },
        annotations: {
            title: 'Switch Active Track',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_set_mainstream',
        description: 'Mark an existing track as the accepted Mainstream (main project direction). Both the UI (Chronicle Explorer, Evolution Map, Structure of History) and AI agents trace this lineage path (main -> ...). Does not modify source files.',
        inputSchema: {
            type: 'object',
            properties: {
                trackId: {
                    type: 'string',
                    description: 'The unique ID or exact name of the track to mark as Mainstream.'
                }
            },
            required: ['trackId'],
            additionalProperties: false
        },
        annotations: {
            title: 'Set Mainstream Track',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_create_checkpoint',
        description: 'Create a named milestone checkpoint with an optional comment in the active track so work can be inspected or rolled back in one click.',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Name of the checkpoint, e.g. "Pre-refactor baseline" or "Step 1 tests passing".'
                },
                comment: {
                    type: 'string',
                    description: 'Optional comment describing what was done or verified.'
                }
            },
            required: ['name'],
            additionalProperties: false
        },
        annotations: {
            title: 'Create Named Checkpoint',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_list_checkpoints',
        description: 'List all named checkpoints created across tracks in Chronex. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'List Checkpoints',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_get_file_history',
        description: 'Get historical Chronex commits and versions for a specific file or recent commits across the workspace. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Optional workspace-relative path of the file to inspect history for.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Get File Commit History',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_find_entity',
        description: 'PREFERRED over reading whole files: fast token-saving AST search for code entities (functions, methods, classes, variables, imports) by name or signature across active, mainstream, a specific track, or all tracks without opening entire files. Returns entity metadata, line numbers, and code body. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Name, partial name, or signature of the function/class/entity to find.'
                },
                type: {
                    type: 'string',
                    enum: ['function', 'class', 'variable', 'import', 'log'],
                    description: 'Optional entity type filter: "function", "class", "variable", "import", or "log".'
                },
                filePath: {
                    type: 'string',
                    description: 'Optional relative file path (or substring) to restrict the search.'
                },
                scope: {
                    type: 'string',
                    enum: ['active', 'mainstream', 'track', 'all'],
                    default: 'active',
                    description: 'Track scope to search in: "active" (default), "mainstream", "track", or "all".'
                },
                trackId: {
                    type: 'string',
                    description: 'Specific track ID when scope is "track".'
                },
                includeContent: {
                    type: 'boolean',
                    default: true,
                    description: 'Whether to include the full code body of each matched entity (default: true).'
                }
            },
            required: ['query'],
            additionalProperties: false
        },
        annotations: {
            title: 'Find Code Entity (AST)',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_find_callers',
        description: 'PREFERRED over broad grep + reading whole files: find all functions, methods, or classes in which a target symbol or function is called or referenced, returning the enclosing caller functions and call lines to save tokens and keep context clean. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: {
                    type: 'string',
                    description: 'The function, method, or identifier name being called or referenced.'
                },
                filePath: {
                    type: 'string',
                    description: 'Optional relative file path filter.'
                },
                scope: {
                    type: 'string',
                    enum: ['active', 'mainstream', 'track', 'all'],
                    default: 'active',
                    description: 'Track scope to search in: "active" (default), "mainstream", "track", or "all".'
                },
                trackId: {
                    type: 'string',
                    description: 'Specific track ID when scope is "track".'
                },
                includeCallerContent: {
                    type: 'boolean',
                    default: true,
                    description: 'Whether to include the full code body of the calling function/entity (default: true).'
                }
            },
            required: ['symbol'],
            additionalProperties: false
        },
        annotations: {
            title: 'Find Symbol Callers (AST)',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_compare_entity_across_tracks',
        description: 'Compare versions of a specific function, class, or code entity across tracks (e.g., comparing an experimental branch against mainstream, or across all tracks where the entity exists), including version history. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                entityName: {
                    type: 'string',
                    description: 'Name or signature of the function, class, or code entity to compare.'
                },
                filePath: {
                    type: 'string',
                    description: 'Optional relative file path containing the entity.'
                },
                baseTrackId: {
                    type: 'string',
                    description: 'Optional base track ID for comparison (defaults to the current mainstream track).'
                },
                targetTrackId: {
                    type: 'string',
                    description: 'Optional target track ID to compare against baseTrackId (if omitted or "all", compares across all tracks).'
                }
            },
            required: ['entityName'],
            additionalProperties: false
        },
        annotations: {
            title: 'Compare Entity Across Tracks',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_get_entity_history',
        description: 'PREFERRED over reading multiple full file commits: get the full chronological version history of a specific code element (function, class, etc.) across episodes and tracks, using the same mechanism as "Collect Versions" in the Evolution Map. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative path of the file containing the code element.'
                },
                entityName: {
                    type: 'string',
                    description: 'Name or signature of the code element.'
                },
                occurrenceIndex: {
                    type: 'number',
                    default: 0,
                    minimum: 0,
                    description: 'Zero-based occurrence index if multiple entities share the same name in the file (default: 0).'
                }
            },
            required: ['filePath', 'entityName'],
            additionalProperties: false
        },
        annotations: {
            title: 'Get Code Entity Version History',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_get_recent_episodes',
        description: 'PREFERRED over reading whole recently edited files: get a structured delta summary of recent work episodes from the Evolution Map, showing which files and which specific functions/classes/entities were added, modified, deleted, or renamed. Supports pagination and path prefix filtering. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: {
                    type: 'number',
                    default: 10,
                    minimum: 1,
                    maximum: 100,
                    description: 'Maximum number of recent episodes to return (default: 10, max: 100).'
                },
                offset: {
                    type: 'number',
                    default: 0,
                    minimum: 0,
                    description: 'Pagination offset (default: 0).'
                },
                pathPrefix: {
                    type: 'string',
                    description: 'Optional file path prefix to filter episodes modifying specific files or directories.'
                },
                scope: {
                    type: 'string',
                    enum: ['active', 'mainstream', 'track', 'all'],
                    default: 'all',
                    description: 'Filter episodes by scope: "all" (default), "mainstream" (along the mainstream lineage), "active", or "track".'
                },
                trackId: {
                    type: 'string',
                    description: 'Specific track ID when scope is "track".'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Get Recent Work Episodes',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_read_track_file_or_entity',
        description: 'Read a file or extract a specific code entity (function, class, etc.) from any track (mainstream, active, or experimental trackId) in memory without switching workspace files on disk. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative path of the file to read.'
                },
                entityName: {
                    type: 'string',
                    description: 'Optional function/class/entity name to extract instead of returning the whole file.'
                },
                scope: {
                    type: 'string',
                    enum: ['active', 'mainstream', 'track'],
                    default: 'mainstream',
                    description: 'Which track to read from: "mainstream" (default), "active", or "track".'
                },
                trackId: {
                    type: 'string',
                    description: 'Specific track ID when scope is "track".'
                }
            },
            required: ['filePath'],
            additionalProperties: false
        },
        annotations: {
            title: 'Read File or Entity From Track',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_list',
        description: 'List all workbenches, attached files, and Markdown notes (with checklist progress) in the user\'s Chronex Workshop. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'List Workshop Workbenches & Notes',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_create_workbench',
        description: 'Create a new Workbench in the Chronex Workshop to group files and notes for a task, feature, or track experiment.',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Name of the workbench, e.g. "Auth Refactor" or "Bug #42 Investigation".'
                },
                parentWorkbenchId: {
                    type: 'string',
                    description: 'Optional parent workbench ID or name if creating a nested sub-workbench.'
                },
                description: {
                    type: 'string',
                    description: 'Optional short description of the workbench purpose.'
                },
                color: {
                    type: 'string',
                    description: 'Optional theme color ID for visual highlighting.'
                },
                trackId: {
                    type: 'string',
                    description: 'Optional track ID associated with this workbench (defaults to active track).'
                },
                filePaths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional initial list of relative project file paths to attach to the workbench.'
                }
            },
            required: ['name'],
            additionalProperties: false
        },
        annotations: {
            title: 'Create Workshop Workbench',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_manage_files',
        description: 'Add, remove, replace, or clear project file links in a Workshop workbench while preserving its Markdown notes. Does not delete files on disk. Use action="clear_files" when task work is finished or before switching tracks.',
        inputSchema: {
            type: 'object',
            properties: {
                workbenchId: {
                    type: 'string',
                    description: 'Target workbench ID (or omit to use workbenchName / Workshop root).'
                },
                workbenchName: {
                    type: 'string',
                    description: 'Target workbench name if workbenchId is not provided.'
                },
                action: {
                    type: 'string',
                    enum: ['add', 'remove', 'set', 'clear_files'],
                    description: 'Action to perform: "add" (append files), "remove" (remove specific files), "set" (replace file list while keeping notes), or "clear_files" (remove all files from workbench while keeping all notes).'
                },
                filePaths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Relative file paths to add, remove, or set (not needed for "clear_files").'
                }
            },
            required: ['action'],
            additionalProperties: false
        },
        annotations: {
            title: 'Manage Workbench Files',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_create_or_update_note',
        description: 'Create or update a Markdown note (with support for - [ ] / - [x] checklists and #tags) inside a Workshop workbench for the user.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: {
                    type: 'string',
                    description: 'Optional existing note ID to update.'
                },
                title: {
                    type: 'string',
                    description: 'Title of the note (used to find an existing note or create a new one).'
                },
                workbenchId: {
                    type: 'string',
                    description: 'Optional workbench ID to place or locate the note in.'
                },
                workbenchName: {
                    type: 'string',
                    description: 'Optional workbench name to place or locate the note in.'
                },
                content: {
                    type: 'string',
                    description: 'Markdown content to write or append (supports - [ ] / - [x] checkboxes, **bold**, *italic*, and #tags).'
                },
                mode: {
                    type: 'string',
                    enum: ['replace', 'append', 'toggle_checklist'],
                    default: 'replace',
                    description: 'Update mode: "replace" (overwrite content), "append" (append to end of note), or "toggle_checklist" (check/uncheck a checklist item).'
                },
                checklistItemText: {
                    type: 'string',
                    description: 'Substring of the checklist item to toggle when mode is "toggle_checklist".'
                },
                checked: {
                    type: 'boolean',
                    description: 'Explicit checked state (true for [x], false for [ ]) when mode is "toggle_checklist".'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Create or Update Workshop Note',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_create_note',
        description: 'Create a NEW Markdown note in the Chronex Workshop (always creates a new note even if one with the same title exists) and returns its noteId. To edit an existing note, use chronex_workshop_create_or_update_note.',
        inputSchema: {
            type: 'object',
            properties: {
                title: {
                    type: 'string',
                    description: 'Title of the new note.'
                },
                content: {
                    type: 'string',
                    description: 'Optional initial Markdown content (supports - [ ] / - [x] checkboxes, **bold**, *italic*, and #tags).'
                },
                workbenchId: {
                    type: 'string',
                    description: 'Optional workbench ID to put the note in (default: Workshop root).'
                },
                workbenchName: {
                    type: 'string',
                    description: 'Optional workbench name to put the note in, if workbenchId is not given.'
                }
            },
            required: ['title'],
            additionalProperties: false
        },
        annotations: {
            title: 'Create New Workshop Note',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_delete_note',
        description: 'Delete a note from the Chronex Workshop: removes it from its workbench and moves its .md file to the system trash. By title it deletes only when exactly one note matches; if several match, the error lists their IDs and you must pass noteId.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: {
                    type: 'string',
                    description: 'ID of the note to delete (preferred, see chronex_workshop_list).'
                },
                title: {
                    type: 'string',
                    description: 'Title of the note to delete, if noteId is not given.'
                },
                workbenchId: {
                    type: 'string',
                    description: 'Optional workbench ID or name to narrow the search by title.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Delete Workshop Note',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_margin_note_add',
        description: 'Attach a private Markdown margin note directly to a specific line of a workspace file (stored locally in .workshop/margin-notes.json without modifying source code or Git). Appears inline in the VS Code editor gutter and tracks line shifts automatically.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Workspace-relative path to the file (e.g. "src/app.ts").'
                },
                line: {
                    type: 'number',
                    minimum: 1,
                    description: '1-based line number in the file to anchor the margin note to.'
                },
                body: {
                    type: 'string',
                    description: 'Markdown text of the margin note.'
                },
                anchorText: {
                    type: 'string',
                    description: 'Optional text of the target line used to preserve anchoring if the file changes externally.'
                }
            },
            required: ['filePath', 'line', 'body'],
            additionalProperties: false
        },
        annotations: {
            title: 'Add Inline Margin Note',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_margin_note_list',
        description: 'List Chronex Margin Notes attached to file lines in the workspace, optionally filtered by filePath. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Optional workspace-relative file path to list notes only for that file.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'List Inline Margin Notes',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_margin_note_delete',
        description: 'Delete a Chronex Margin Note by its noteId (see chronex_margin_note_list). Does not modify source files.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: {
                    type: 'string',
                    description: 'ID of the margin note to delete.'
                }
            },
            required: ['noteId'],
            additionalProperties: false
        },
        annotations: {
            title: 'Delete Inline Margin Note',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_workshop_read_note',
        description: 'Read the Markdown content and parsed checklist status of a note in the Chronex Workshop. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: {
                    type: 'string',
                    description: 'ID of the note to read.'
                },
                title: {
                    type: 'string',
                    description: 'Title of the note to read (if noteId is omitted).'
                },
                workbenchId: {
                    type: 'string',
                    description: 'Optional workbench ID or name to disambiguate notes with the same title.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Read Workshop Note',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_track_files',
        description: 'Take one or more existing project files under Chronex tracking in the active track, recording an initial commit and snapshot. Use this after generating or editing files via console, scripts, or AI write tools so Chronex starts tracking them.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Array of relative (or absolute) project file paths to take under tracking.'
                }
            },
            required: ['paths'],
            additionalProperties: false
        },
        annotations: {
            title: 'Track Existing Workspace Files',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_create_file',
        description: 'Create a new file on disk inside the workspace with the provided content and immediately take it under Chronex tracking in the active track.',
        inputSchema: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description: 'Relative project path of the file to create (e.g. "src/utils/helper.ts").'
                },
                content: {
                    type: 'string',
                    description: 'UTF-8 text content to write to the file.'
                }
            },
            required: ['path', 'content'],
            additionalProperties: false
        },
        annotations: {
            title: 'Create & Track Workspace File',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_untrack',
        description: 'Stop tracking one or more files in the active Chronex track without deleting the files from disk.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Array of relative project file paths to untrack from the active track.'
                }
            },
            required: ['paths'],
            additionalProperties: false
        },
        annotations: {
            title: 'Untrack Workspace Files',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_list_untracked',
        description: 'List workspace files that are not yet tracked by Chronex in the active track (skipping excluded paths like node_modules, .git, and binary files). Supports pagination and path prefix filtering. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: {
                    type: 'number',
                    default: 50,
                    minimum: 1,
                    maximum: 200,
                    description: 'Maximum number of files to return (default: 50, max: 200).'
                },
                offset: {
                    type: 'number',
                    default: 0,
                    minimum: 0,
                    description: 'Pagination offset (default: 0).'
                },
                pathPrefix: {
                    type: 'string',
                    description: 'Optional folder path or prefix to filter untracked files.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'List Untracked Workspace Files',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_commit_changes',
        description: 'Immediately reads modified tracked files from disk and creates an atomic Chronex commit in the active track without debounce delay or editor dialog prompts. Recommended after AI agents finish file edits when AI Mode is off.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Specific tracked file paths to commit. If omitted, all modified tracked files in the active track are committed.'
                },
                message: {
                    type: 'string',
                    description: 'Optional commit description or summary of changes.'
                },
                source: {
                    type: 'string',
                    enum: ['ai', 'human'],
                    default: 'ai',
                    description: 'Origin of change. Default is "ai".'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Commit Modified Tracked Files',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_begin_external_edit',
        description: 'Activates external edit mode to suppress VS Code modal dialogs ("file modified outside VS Code") while an AI agent edits files via console or scripts. Auto-expires after 30 minutes.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional file paths that will be edited. If omitted, dialogs are suppressed for all workspace files.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Begin External Edit Mode',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_end_external_edit',
        description: 'Deactivates external edit mode and automatically creates an atomic Chronex commit for all modified tracked files.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'End External Edit Mode & Commit',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_pin_track',
        description: 'Pin a track to Quick Access (root shortcuts) for immediate one-click visibility and access from the root tree, without restructuring or merging physical track history.',
        inputSchema: {
            type: 'object',
            properties: {
                trackId: {
                    type: 'string',
                    description: 'ID of the track to pin to Quick Access.'
                },
                aliasName: {
                    type: 'string',
                    description: 'Optional custom display alias name for the shortcut.'
                }
            },
            required: ['trackId'],
            additionalProperties: false
        },
        annotations: {
            title: 'Pin Track to Quick Access',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_unpin_track',
        description: 'Remove a pinned track shortcut from Quick Access without deleting the track itself.',
        inputSchema: {
            type: 'object',
            properties: {
                trackId: {
                    type: 'string',
                    description: 'ID of the track to unpin from Quick Access.'
                }
            },
            required: ['trackId'],
            additionalProperties: false
        },
        annotations: {
            title: 'Unpin Track from Quick Access',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_list_pinned_tracks',
        description: 'List all tracks currently pinned in Quick Access (root shortcuts). Read-only.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'List Pinned Quick-Access Tracks',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'chronex_verify_storage',
        description: 'Verify integrity of the local Chronex storage (.chronexed track index, daily JSON logs, and all referenced delta chunk offsets/lengths) and report any corruption or missing references. Read-only.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        },
        annotations: {
            title: 'Verify Chronicle Storage Integrity',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    }
];

const SERVER_INSTRUCTIONS = [
    'Chronex is a 100% local Code Time Machine, token-saving AST search engine, and experiment sandbox (Tracks & Checkpoints) for VS Code, Cursor, Windsurf, and headless AI agents.',
    'Follow these guidelines to save tokens and prevent Context Rot:',
    '1. Before reading large files whole, call chronex_find_entity, chronex_find_callers, or chronex_get_recent_episodes to fetch only the exact function/class bodies you need.',
    '2. To inspect how a function evolved over time or across branches, call chronex_get_entity_history or chronex_compare_entity_across_tracks instead of loading multiple full file snapshots.',
    '3. Before risky refactors or experiments, call chronex_create_checkpoint or chronex_create_track so work can be rolled back in one click without touching Git.',
    '4. Check chronex_status first: if aiModeActive is false, wrap console/script edits with chronex_begin_external_edit / chronex_end_external_edit or call chronex_commit_changes after writing files.',
    '5. Use Workshop notes (chronex_workshop_create_or_update_note) for persistent checklists and Margin Notes (chronex_margin_note_add) for private inline code reviews without polluting Git.'
].join('\n');

const PROMPTS = [
    {
        name: 'structured_feature_delivery',
        description: 'Full Chronex workflow: isolate work on a Track, maintain a Workshop TODO checklist, save milestone Checkpoints, leave private Margin Notes, and promote to Mainstream.',
        arguments: [
            { name: 'task', description: 'Short description of the feature or bugfix to deliver', required: true }
        ]
    },
    {
        name: 'safe_ab_experiment',
        description: 'Test two alternative implementations on isolated Chronex Tracks without touching Git, then compare changed functions across both tracks.',
        arguments: [
            { name: 'goal', description: 'What two approaches you want to compare', required: true }
        ]
    },
    {
        name: 'anti_context_rot',
        description: 'Keep context clean and minimize token burn by querying Chronex AST entity search, callers, and entity history instead of reading full files.',
        arguments: [
            { name: 'symbol', description: 'Target function, class, or area to investigate', required: false }
        ]
    },
    {
        name: 'ai_margin_code_review',
        description: 'Review recent Chronex episodes and attach private inline Margin Notes directly to source lines without modifying source code or Git.',
        arguments: [
            { name: 'scope', description: 'Episode scope: active, mainstream, or all (default: active)', required: false }
        ]
    }
];

const RESOURCES = [
    {
        uri: 'chronex://status',
        name: 'Chronex Workspace Status',
        description: 'Active track, Mainstream lineage path, workspace root, tracking summary, and AI Mode state.',
        mimeType: 'application/json'
    },
    {
        uri: 'chronex://tracks',
        name: 'Chronex Tracks Tree',
        description: 'All isolated experiment tracks with hierarchy, status, and Mainstream lineage markers.',
        mimeType: 'application/json'
    },
    {
        uri: 'chronex://recent-episodes',
        name: 'Recent Editing Episodes',
        description: 'Latest grouped editing episodes with added, modified, and deleted files and code entities.',
        mimeType: 'application/json'
    },
    {
        uri: 'chronex://workshop',
        name: 'Workshop Workbenches & Notes',
        description: 'All Workbenches, attached project files, and Markdown TODO notes with checklist progress.',
        mimeType: 'application/json'
    }
];

class ChronexMcpServer {
    private workspaceRoot: string = process.cwd();
    private chroniclesDir: string | null = null;
    private bridgeInfo: IBridgeConnectionInfo | null = null;

    constructor() {
        const args = process.argv.slice(2);
        let explicitWorkspace: string | null = null;
        for (let i = 0; i < args.length; i++) {
            if (args[i] === '--workspace' && args[i + 1]) {
                explicitWorkspace = path.resolve(args[i + 1]);
                i++;
            }
        }
        if (explicitWorkspace) {
            this.workspaceRoot = explicitWorkspace;
        } else if (process.env.CHRONEX_WORKSPACE && process.env.CHRONEX_WORKSPACE.trim()) {
            this.workspaceRoot = path.resolve(process.env.CHRONEX_WORKSPACE.trim());
        }

        const found = ChronexDiskReader.findChroniclesDir(this.workspaceRoot);
        if (found) {
            this.workspaceRoot = found.workspaceRoot;
            this.chroniclesDir = found.chroniclesDir;
            this.checkBridge();
        }
    }

    private checkBridge(): void {
        const candidates = [
            this.chroniclesDir ? path.join(this.chroniclesDir, 'mcp-bridge.json') : null,
            path.join(this.workspaceRoot, '.chronicles', 'mcp-bridge.json')
        ].filter(Boolean) as string[];

        for (const bridgePath of candidates) {
            if (fs.existsSync(bridgePath)) {
                try {
                    const raw = fs.readFileSync(bridgePath, 'utf8');
                    const parsed = JSON.parse(raw);
                    const port = Number(parsed?.port);
                    if (
                        Number.isInteger(port) &&
                        port >= 1024 &&
                        port <= 65535 &&
                        typeof parsed?.token === 'string' &&
                        parsed.token.length >= 16
                    ) {
                        this.bridgeInfo = parsed;
                        return;
                    }
                } catch {
                    this.bridgeInfo = null;
                }
            }
        }
        this.bridgeInfo = null;
    }

    private async callBridge(action: string, params: any = {}): Promise<any> {
        this.checkBridge();
        if (!this.bridgeInfo) {
            throw new Error('VS Code Chronex bridge is not active. (Will fallback to direct disk mode)');
        }

        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: '127.0.0.1', port: this.bridgeInfo!.port }, () => {
                const payload = {
                    id: Date.now(),
                    token: this.bridgeInfo!.token,
                    action,
                    params
                };
                socket.write(JSON.stringify(payload) + '\n');
            });

            let buffer = '';
            socket.on('data', chunk => {
                buffer += chunk.toString('utf8');
                const idx = buffer.indexOf('\n');
                if (idx !== -1) {
                    const line = buffer.substring(0, idx).trim();
                    socket.end();
                    try {
                        const res: IBridgeResponse = JSON.parse(line);
                        if (res.error) {
                            reject(new Error(res.error));
                        } else {
                            resolve(res.result);
                        }
                    } catch (e) {
                        reject(e);
                    }
                }
            });

            socket.on('error', err => {
                this.bridgeInfo = null;
                reject(err);
            });

            setTimeout(() => {
                socket.destroy();
                reject(new Error('Bridge request timed out'));
            }, 15000);
        });
    }

    public async handleToolCall(name: string, args: any): Promise<any> {
        const toolDef = TOOLS.find(t => t.name === name);
        if (!toolDef) {
            throw new Error(`Unknown tool: ${name}`);
        }

        const safeArgs: any = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};

        // Aliases
        if (name === 'chronex_get_file_history' && safeArgs.path && !safeArgs.filePath) {
            safeArgs.filePath = safeArgs.path;
            delete safeArgs.path;
        }
        if (name === 'chronex_read_track_file_or_entity' && safeArgs.path && !safeArgs.filePath) {
            safeArgs.filePath = safeArgs.path;
            delete safeArgs.path;
        }

        // Strict parameter validation
        const allowedProps = toolDef.inputSchema?.properties ? Object.keys(toolDef.inputSchema.properties) : [];
        const passedProps = Object.keys(safeArgs);
        const unknownProps = passedProps.filter(p => !allowedProps.includes(p));
        if (unknownProps.length > 0) {
            throw new Error(`Unknown parameter(s) for "${name}": ${unknownProps.join(', ')}. Allowed parameters are: ${allowedProps.length > 0 ? allowedProps.join(', ') : '(none)'}`);
        }

        switch (name) {
            case 'chronex_status': {
                try {
                    const bridgeRes = await this.callBridge('status');
                    return { mode: 'live_vscode', ...bridgeRes };
                } catch {
                    if (!this.chroniclesDir) {
                        return { error: 'No .chronicles directory found in workspace.', workspaceRoot: this.workspaceRoot };
                    }
                    const info = ChronexDiskReader.getWorkspaceInfo(this.chroniclesDir);
                    return { mode: 'disk_fallback', ...info };
                }
            }

            case 'chronex_list_tracks': {
                try {
                    return await this.callBridge('list_tracks');
                } catch {
                    if (!this.chroniclesDir) { return { tracks: [] }; }
                    const info = ChronexDiskReader.getWorkspaceInfo(this.chroniclesDir);
                    return {
                        mainstreamTrackId: info?.mainstreamTrackId || null,
                        mainstreamPath: info?.mainstreamPath || [],
                        tracks: info?.tracks || []
                    };
                }
            }

            case 'chronex_create_track': {
                return await this.callBridge('create_track', { name: safeArgs.name });
            }

            case 'chronex_switch_track': {
                return await this.callBridge('switch_track', { trackId: safeArgs.trackId });
            }

            case 'chronex_set_mainstream': {
                if (!safeArgs.trackId) {
                    return { error: 'Parameter "trackId" is required for chronex_set_mainstream.' };
                }
                try {
                    return await this.callBridge('set_mainstream', { trackId: safeArgs.trackId });
                } catch {
                    if (!this.chroniclesDir) {
                        return { error: 'No .chronicles directory found in workspace.', workspaceRoot: this.workspaceRoot };
                    }
                    const res = ChronexDiskReader.setMainstreamTrackOnDisk(this.chroniclesDir, safeArgs.trackId);
                    if (res.error) {
                        return { error: res.error };
                    }
                    return { mode: 'disk_fallback', ...res };
                }
            }

            case 'chronex_create_checkpoint': {
                return await this.callBridge('create_checkpoint', { name: safeArgs.name, comment: safeArgs.comment });
            }

            case 'chronex_list_checkpoints': {
                try {
                    return await this.callBridge('list_checkpoints');
                } catch {
                    if (!this.chroniclesDir) { return { checkpoints: [] }; }
                    const info = ChronexDiskReader.getWorkspaceInfo(this.chroniclesDir);
                    return { checkpoints: info?.checkpoints || [] };
                }
            }

            case 'chronex_get_file_history': {
                try {
                    return await this.callBridge('get_history', { filePath: safeArgs.filePath });
                } catch {
                    if (!this.chroniclesDir) { return { history: [] }; }
                    const commits = ChronexDiskReader.getFileHistory(this.chroniclesDir, safeArgs.filePath);
                    return { commits };
                }
            }

            case 'chronex_find_entity': {
                try {
                    return await this.callBridge('find_entity', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { return { matches: [] }; }
                    const query = (safeArgs.query || '').trim().toLowerCase();
                    const typeFilter = safeArgs.type ? String(safeArgs.type).toLowerCase() : undefined;
                    const includeContent = safeArgs.includeContent !== false;
                    const info = ChronexDiskReader.getWorkspaceInfo(this.chroniclesDir);
                    const matches: any[] = [];
                    if (safeArgs.filePath) {
                        const safe = resolveSafeWorkspacePath(this.workspaceRoot, safeArgs.filePath);
                        if (!safe) {
                            throw new Error(`File path escapes workspace root or traverses an external symlink: "${safeArgs.filePath}"`);
                        }
                        if (fs.existsSync(safe.absPath)) {
                            const content = fs.readFileSync(safe.absPath, 'utf8');
                            const flat = ChronexDiskReader.flattenEntities(
                                ChronexDiskReader.parseEntitiesFromContent(this.chroniclesDir, content, safe.relPath)
                            );
                            for (const ent of flat) {
                                if (typeFilter && ent.type.toLowerCase() !== typeFilter) { continue; }
                                if (ent.label.toLowerCase().includes(query) || ent.signature.toLowerCase().includes(query)) {
                                    matches.push({
                                        trackId: info?.activeTrack?.id || 'workspace',
                                        trackName: info?.activeTrack?.name || 'workspace',
                                        isMainstream: Boolean(info?.activeTrack?.isMainstream),
                                        filePath: safe.relPath,
                                        type: ent.type,
                                        label: ent.label,
                                        parentClass: ent.parentClass,
                                        signature: ent.signature,
                                        startLine: ent.startLine,
                                        endLine: ent.endLine,
                                        ...(includeContent ? { content: ent.content } : {})
                                    });
                                }
                            }
                        }
                    }
                    return { mode: 'disk_fallback', query: safeArgs.query, totalMatches: matches.length, matches };
                }
            }

            case 'chronex_find_callers': {
                try {
                    return await this.callBridge('find_callers', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { return { callers: [] }; }
                    const symbol = (safeArgs.symbol || '').trim();
                    const escapedSymbol = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const symbolRegex = new RegExp(`\\b${escapedSymbol}\\b`);
                    const callers: any[] = [];
                    if (safeArgs.filePath) {
                        const safe = resolveSafeWorkspacePath(this.workspaceRoot, safeArgs.filePath);
                        if (!safe) {
                            throw new Error(`File path escapes workspace root or traverses an external symlink: "${safeArgs.filePath}"`);
                        }
                        if (fs.existsSync(safe.absPath)) {
                            const content = fs.readFileSync(safe.absPath, 'utf8');
                            const flat = ChronexDiskReader.flattenEntities(
                                ChronexDiskReader.parseEntitiesFromContent(this.chroniclesDir, content, safe.relPath)
                            );
                            for (const ent of flat) {
                                if (ent.type === 'class' && ent.children && ent.children.length > 0) { continue; }
                                const lines = ent.content.split('\n');
                                const callSites: any[] = [];
                                for (let idx = 0; idx < lines.length; idx++) {
                                    if (idx === 0 && ent.label === symbol) { continue; }
                                    if (symbolRegex.test(lines[idx])) {
                                        callSites.push({ lineNumber: ent.startLine + idx, lineText: lines[idx].trim() });
                                    }
                                }
                                if (callSites.length > 0) {
                                    callers.push({
                                        filePath: safe.relPath,
                                        callerEntity: {
                                            label: ent.label,
                                            type: ent.type,
                                            parentClass: ent.parentClass,
                                            signature: ent.signature,
                                            startLine: ent.startLine,
                                            endLine: ent.endLine,
                                            ...(safeArgs.includeCallerContent !== false ? { content: ent.content } : {})
                                        },
                                        callSites
                                    });
                                }
                            }
                        }
                    }
                    return { mode: 'disk_fallback', symbol, totalCallers: callers.length, callers };
                }
            }

            case 'chronex_compare_entity_across_tracks': {
                return await this.callBridge('compare_entity_across_tracks', safeArgs);
            }

            case 'chronex_get_entity_history': {
                try {
                    return await this.callBridge('get_entity_history', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { return { versions: [] }; }
                    const versions = ChronexDiskReader.getIndexedEntityHistory(
                        this.chroniclesDir,
                        safeArgs.filePath || '',
                        safeArgs.entityName || ''
                    );
                    return {
                        mode: 'disk_fallback',
                        filePath: safeArgs.filePath,
                        entityName: safeArgs.entityName,
                        totalVersions: versions.length,
                        versions
                    };
                }
            }

            case 'chronex_get_recent_episodes': {
                return await this.callBridge('get_recent_episodes', safeArgs);
            }

            case 'chronex_read_track_file_or_entity': {
                try {
                    return await this.callBridge('read_track_file_or_entity', safeArgs);
                } catch {
                    if (!this.chroniclesDir || !safeArgs.filePath) {
                        throw new Error('VS Code Chronex bridge is required to reconstruct non-active tracks.');
                    }
                    let content: string | null = null;
                    if (safeArgs.trackId) {
                        content = ChronexDiskReader.reconstructFileOnDisk(this.chroniclesDir, safeArgs.trackId, safeArgs.filePath);
                    }
                    if (content === null) {
                        const safe = resolveSafeWorkspacePath(this.workspaceRoot, safeArgs.filePath);
                        if (!safe) {
                            throw new Error(`File path escapes workspace root or traverses an external symlink: "${safeArgs.filePath}"`);
                        }
                        if (!fs.existsSync(safe.absPath)) {
                            throw new Error(`File "${safe.relPath}" not found on disk or in track history.`);
                        }
                        content = fs.readFileSync(safe.absPath, 'utf8');
                    }
                    const flat = ChronexDiskReader.flattenEntities(
                        ChronexDiskReader.parseEntitiesFromContent(this.chroniclesDir, content, safeArgs.filePath)
                    );
                    if (safeArgs.entityName) {
                        const q = String(safeArgs.entityName).toLowerCase();
                        const matched = flat.filter(e => e.label.toLowerCase().includes(q) || e.signature.toLowerCase().includes(q));
                        return {
                            mode: 'disk_fallback',
                            filePath: safeArgs.filePath,
                            entityName: safeArgs.entityName,
                            entities: matched
                        };
                    }
                    return {
                        mode: 'disk_fallback',
                        filePath: safeArgs.filePath,
                        content,
                        entitiesOutline: flat.map(e => ({
                            label: e.label,
                            type: e.type,
                            signature: e.signature,
                            startLine: e.startLine,
                            endLine: e.endLine
                        }))
                    };
                }
            }

            case 'chronex_workshop_list': {
                try {
                    return await this.callBridge('workshop_list');
                } catch {
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.getWorkshopSummary(this.workspaceRoot)
                    };
                }
            }

            case 'chronex_workshop_create_workbench': {
                return await this.callBridge('workshop_create_workbench', safeArgs);
            }

            case 'chronex_workshop_manage_files': {
                return await this.callBridge('workshop_manage_files', safeArgs);
            }

            case 'chronex_workshop_create_or_update_note': {
                return await this.callBridge('workshop_create_or_update_note', safeArgs);
            }

            case 'chronex_workshop_create_note': {
                return await this.callBridge('workshop_create_note', safeArgs);
            }

            case 'chronex_workshop_delete_note': {
                return await this.callBridge('workshop_delete_note', safeArgs);
            }

            case 'chronex_margin_note_add': {
                try {
                    return await this.callBridge('margin_note_add', safeArgs);
                } catch {
                    return { mode: 'disk_fallback', ...this.addMarginNoteOnDisk(safeArgs) };
                }
            }

            case 'chronex_margin_note_list': {
                try {
                    return await this.callBridge('margin_note_list', safeArgs);
                } catch {
                    return { mode: 'disk_fallback', ...this.listMarginNotesOnDisk(safeArgs.filePath) };
                }
            }

            case 'chronex_margin_note_delete': {
                try {
                    return await this.callBridge('margin_note_delete', safeArgs);
                } catch {
                    return { mode: 'disk_fallback', ...this.deleteMarginNoteOnDisk(safeArgs.noteId) };
                }
            }

            case 'chronex_workshop_read_note': {
                try {
                    return await this.callBridge('workshop_read_note', safeArgs);
                } catch {
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.readNoteOnDisk(this.workspaceRoot, safeArgs)
                    };
                }
            }

            case 'chronex_track_files': {
                try {
                    return await this.callBridge('track_files', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.trackFilesOnDisk(this.workspaceRoot, this.chroniclesDir, safeArgs.paths || [])
                    };
                }
            }

            case 'chronex_create_file': {
                try {
                    return await this.callBridge('create_file', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.createFileOnDisk(this.workspaceRoot, this.chroniclesDir, safeArgs.path, safeArgs.content || '')
                    };
                }
            }

            case 'chronex_untrack': {
                try {
                    return await this.callBridge('untrack_files', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.untrackFilesOnDisk(this.workspaceRoot, this.chroniclesDir, safeArgs.paths || [])
                    };
                }
            }

            case 'chronex_list_untracked': {
                try {
                    return await this.callBridge('list_untracked', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.listUntrackedFilesOnDisk(this.workspaceRoot, this.chroniclesDir, safeArgs)
                    };
                }
            }

            case 'chronex_commit_changes': {
                try {
                    return await this.callBridge('commit_changes', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.commitChangesOnDisk(this.workspaceRoot, this.chroniclesDir, safeArgs)
                    };
                }
            }

            case 'chronex_begin_external_edit': {
                try {
                    return await this.callBridge('begin_external_edit', safeArgs);
                } catch {
                    return {
                        mode: 'disk_fallback',
                        active: true,
                        warning: 'VS Code bridge not connected. External edit suppression is only active when VS Code extension is running.'
                    };
                }
            }

            case 'chronex_end_external_edit': {
                try {
                    return await this.callBridge('end_external_edit', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    const commitRes = ChronexDiskReader.commitChangesOnDisk(this.workspaceRoot, this.chroniclesDir, { source: 'ai' });
                    return {
                        mode: 'disk_fallback',
                        active: false,
                        ...commitRes
                    };
                }
            }

            case 'chronex_pin_track': {
                try {
                    return await this.callBridge('pin_track', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.pinTrackOnDisk(this.chroniclesDir, safeArgs.trackId, safeArgs.aliasName)
                    };
                }
            }

            case 'chronex_unpin_track': {
                try {
                    return await this.callBridge('unpin_track', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.unpinTrackOnDisk(this.chroniclesDir, safeArgs.trackId)
                    };
                }
            }

            case 'chronex_list_pinned_tracks': {
                try {
                    return await this.callBridge('list_pinned_tracks', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        pinnedTracks: ChronexDiskReader.getQuickAccessTracksOnDisk(this.chroniclesDir)
                    };
                }
            }

            case 'chronex_verify_storage': {
                try {
                    return await this.callBridge('verify_storage', safeArgs);
                } catch {
                    if (!this.chroniclesDir) { throw new Error('No Chronex repository found.'); }
                    return {
                        mode: 'disk_fallback',
                        ...ChronexDiskReader.verifyStorageOnDisk(this.chroniclesDir)
                    };
                }
            }

            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }

    private getMarginNotesStorePath(): string {
        const safe = resolveSafeWorkspacePath(this.workspaceRoot, '.workshop/margin-notes.json');
        if (!safe) {
            throw new Error('Margin notes store path escapes workspace root or traverses an external symlink.');
        }
        return safe.absPath;
    }

    private readMarginNotesStoreOnDisk(): Array<any> {
        const storePath = this.getMarginNotesStorePath();
        if (!fs.existsSync(storePath)) { return []; }
        try {
            const parsed = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
            return Array.isArray(parsed?.notes) ? parsed.notes : [];
        } catch {
            return [];
        }
    }

    private writeMarginNotesStoreOnDisk(notes: Array<any>): void {
        const storePath = this.getMarginNotesStorePath();
        writeFileAtomic(storePath, JSON.stringify({ version: 1, notes }, null, 2), 'utf8');
    }

    private addMarginNoteOnDisk(args: any): any {
        const rawPath = String(args?.filePath || '').trim();
        const body = String(args?.body || '').trim();
        if (!rawPath) { throw new Error('filePath is required.'); }
        if (!body) { throw new Error('body is required.'); }

        const safeTarget = resolveSafeWorkspacePath(this.workspaceRoot, rawPath);
        if (!safeTarget || !safeTarget.relPath) {
            throw new Error(`File path must be inside the workspace and cannot traverse external symlinks: ${rawPath}`);
        }
        const { absPath, relPath: rel } = safeTarget;

        let line = Math.max(0, Math.floor((Number(args?.line) || 1) - 1));
        let anchorText = String(args?.anchorText || '').trim();
        if (!anchorText && fs.existsSync(absPath)) {
            try {
                const lines = fs.readFileSync(absPath, 'utf-8').split(/\r?\n/);
                if (lines.length > 0) {
                    line = Math.min(line, lines.length - 1);
                    anchorText = (lines[line] || '').trim();
                }
            } catch { /* ignore */ }
        }

        const storePath = this.getMarginNotesStorePath();
        return withChroniclesLock(path.dirname(storePath), () => {
            const now = Date.now();
            const note = {
                id: `mn-${now}-${Math.random().toString(36).slice(2, 7)}`,
                filePath: rel,
                line,
                anchorText,
                body,
                createdAt: now,
                updatedAt: now
            };
            const notes = this.readMarginNotesStoreOnDisk();
            notes.push(note);
            this.writeMarginNotesStoreOnDisk(notes);
            return { success: true, note: { ...note, lineNumber: note.line + 1 } };
        });
    }

    private listMarginNotesOnDisk(filePath?: string): any {
        let filterRel: string | null = null;
        if (filePath && filePath.trim()) {
            const safe = resolveSafeWorkspacePath(this.workspaceRoot, filePath.trim());
            if (!safe) {
                throw new Error(`File path must be inside the workspace and cannot traverse external symlinks: ${filePath}`);
            }
            filterRel = safe.relPath;
        }
        const notes = this.readMarginNotesStoreOnDisk()
            .filter(n => !filterRel || n.filePath === filterRel)
            .sort((a, b) => String(a.filePath).localeCompare(String(b.filePath)) || (a.line - b.line))
            .map(n => ({ ...n, lineNumber: n.line + 1 }));
        return { count: notes.length, notes };
    }

    private deleteMarginNoteOnDisk(noteId: string): any {
        const id = String(noteId || '').trim();
        if (!id) { throw new Error('noteId is required.'); }
        const storePath = this.getMarginNotesStorePath();
        return withChroniclesLock(path.dirname(storePath), () => {
            const notes = this.readMarginNotesStoreOnDisk();
            const next = notes.filter(n => n.id !== id);
            const deleted = next.length !== notes.length;
            if (deleted) {
                this.writeMarginNotesStoreOnDisk(next);
            }
            return { success: true, deleted, noteId: id };
        });
    }

    public start(): void {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: false
        });

        rl.on('line', async line => {
            const trimmed = line.trim();
            if (!trimmed) { return; }

            let request: any;
            try {
                request = JSON.parse(trimmed);
            } catch {
                return;
            }

            const { id, method, params } = request;

            if (method === 'initialize') {
                const supportedVersions = ['2025-03-26', '2024-11-05'];
                const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
                const protocolVersion = supportedVersions.includes(requestedVersion)
                    ? requestedVersion
                    : '2025-03-26';
                const response = {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        protocolVersion,
                        capabilities: {
                            tools: {},
                            prompts: {},
                            resources: {}
                        },
                        serverInfo: {
                            name: 'chronex-mcp',
                            version: '0.0.14'
                        },
                        instructions: SERVER_INSTRUCTIONS
                    }
                };
                this.send(response);
                return;
            }

            if (method === 'ping') {
                this.send({ jsonrpc: '2.0', id, result: {} });
                return;
            }

            if (method === 'notifications/initialized') {
                return;
            }

            if (method === 'prompts/list') {
                this.send({
                    jsonrpc: '2.0',
                    id,
                    result: { prompts: PROMPTS }
                });
                return;
            }

            if (method === 'prompts/get') {
                const promptName = params?.name;
                const promptArgs = params?.arguments || {};
                const promptText = this.buildPromptText(promptName, promptArgs);
                if (!promptText) {
                    this.send({
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32602, message: `Unknown prompt: ${promptName}` }
                    });
                    return;
                }
                const meta = PROMPTS.find(p => p.name === promptName);
                this.send({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        description: meta?.description || '',
                        messages: [
                            {
                                role: 'user',
                                content: { type: 'text', text: promptText }
                            }
                        ]
                    }
                });
                return;
            }

            if (method === 'resources/list') {
                this.send({
                    jsonrpc: '2.0',
                    id,
                    result: { resources: RESOURCES }
                });
                return;
            }

            if (method === 'resources/read') {
                const uri = params?.uri;
                try {
                    const data = await this.readResource(uri);
                    this.send({
                        jsonrpc: '2.0',
                        id,
                        result: {
                            contents: [
                                {
                                    uri,
                                    mimeType: 'application/json',
                                    text: JSON.stringify(data, null, 2)
                                }
                            ]
                        }
                    });
                } catch (error: any) {
                    this.send({
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32602, message: error.message || `Failed to read resource: ${uri}` }
                    });
                }
                return;
            }

            if (method === 'tools/list') {
                const response = {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        tools: TOOLS
                    }
                };
                this.send(response);
                return;
            }

            if (method === 'tools/call') {
                const toolName = params?.name;
                const toolArgs = params?.arguments || {};
                try {
                    const result = await this.handleToolCall(toolName, toolArgs);
                    this.send({
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [
                                {
                                    type: 'text',
                                    text: JSON.stringify(result, null, 2)
                                }
                            ]
                        }
                    });
                } catch (error: any) {
                    this.send({
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [
                                {
                                    type: 'text',
                                    text: `Error executing ${toolName}: ${error.message || String(error)}`
                                }
                            ],
                            isError: true
                        }
                    });
                }
                return;
            }

            if (id !== undefined) {
                this.send({
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32601,
                        message: `Method not found: ${method}`
                    }
                });
            }
        });
    }

    private buildPromptText(name: string, args: Record<string, any>): string | null {
        switch (name) {
            case 'structured_feature_delivery': {
                const task = args.task || '<describe task>';
                return [
                    `Work on "${task}" using Chronex MCP with full traceability:`,
                    '1. Call chronex_status and create a dedicated Track (chronex_create_track) for this task.',
                    '2. Create or update a Workshop Workbench and Markdown TODO checklist (chronex_workshop_create_workbench, chronex_workshop_create_or_update_note).',
                    '3. Use chronex_find_entity and chronex_find_callers to locate target code instead of reading entire large files.',
                    '4. Wrap disk edits with chronex_begin_external_edit / chronex_end_external_edit (or chronex_commit_changes if AI mode is off).',
                    '5. Check off completed items (- [x]) in the Workshop note and save a named Checkpoint (chronex_create_checkpoint) at each milestone.',
                    '6. Leave review notes on tricky lines using chronex_margin_note_add (never pollute source code with temporary AI comments).',
                    '7. Once verified, mark the Track as Mainstream (chronex_set_mainstream).'
                ].join('\n');
            }
            case 'safe_ab_experiment': {
                const goal = args.goal || '<two approaches>';
                return [
                    `Run a safe A/B experiment for "${goal}" without touching Git:`,
                    '1. Pin a safety Checkpoint on the current track (chronex_create_checkpoint: "Before A/B experiment").',
                    '2. Create Track A (exp/approach-a), implement the first approach, and commit via Chronex.',
                    '3. Switch back to the baseline track (chronex_switch_track), create Track B (exp/approach-b), and implement the second approach.',
                    '4. Compare changed functions across both tracks using chronex_compare_entity_across_tracks and summarize pros/cons so I can choose the Mainstream winner.'
                ].join('\n');
            }
            case 'anti_context_rot': {
                const target = args.symbol ? ` focusing on "${args.symbol}"` : '';
                return [
                    `Keep our context window clean and minimize token usage using Chronex MCP${target}:`,
                    '- Never read entire large files when you only need one function or its callers—call chronex_find_entity, chronex_find_callers, and chronex_get_recent_episodes first.',
                    '- To understand why a function changed previously, call chronex_get_entity_history instead of loading multiple full file versions.',
                    '- Summarize our progress into a Workshop note so a fresh session can resume immediately.'
                ].join('\n');
            }
            case 'ai_margin_code_review': {
                const scope = args.scope || 'active';
                return [
                    `Review recent Chronex episodes (chronex_get_recent_episodes with scope="${scope}").`,
                    'For every potential bug, edge case, or architectural trade-off, attach a private inline Margin Note directly on that line using chronex_margin_note_add—do NOT modify source files or pollute Git.',
                    'Then create a concise summary checklist in a Workshop note.'
                ].join('\n');
            }
            default:
                return null;
        }
    }

    private async readResource(uri: string): Promise<any> {
        switch (uri) {
            case 'chronex://status':
                return this.handleToolCall('chronex_status', {});
            case 'chronex://tracks':
                return this.handleToolCall('chronex_list_tracks', {});
            case 'chronex://recent-episodes':
                return this.handleToolCall('chronex_get_recent_episodes', { limit: 15, scope: 'all' });
            case 'chronex://workshop':
                return this.handleToolCall('chronex_workshop_list', {});
            default:
                throw new Error(`Unknown resource URI: ${uri}`);
        }
    }

    private send(obj: any): void {
        process.stdout.write(JSON.stringify(obj) + '\n');
    }
}

const server = new ChronexMcpServer();
server.start();
