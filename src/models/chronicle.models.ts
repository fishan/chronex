// src/models/chronicle.models.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';

export type TChangeTuple =
    | ['CREATE', string]
    | ['RENAME', oldPath: string, newPath: string]
    | ['COPY', oldPath: string, newPath: string]
    | ['MODIFY', string, number, number, number]
    | ['DELETE', string, number, number, number]
    | ['RESTORE', string, number, number, number];

export type TCommitTuple = [
    number, // timestamp
    string, // trackId
    TChangeTuple[],
    {
        adoptedFrom: {
            trackId: string;
            commitId: string;
            path: string;
        }
    }?
];

export interface IOperation {
    type: 'create' | 'delete' | 'rename' | 'copy' | 'modify' | 'restore' | 'patch';
    path: string;
    content?: string;
}

export const ITrackColors = [
    'charts.blue',
    'charts.green',
    'charts.yellow',
    'charts.purple',
    'charts.orange',
    'charts.red',
    'charts.gray'
];


export interface IPinnedTrack {
    trackId: string;
    aliasName?: string;
    createdAt: number;
}

export interface ITrack {
    /** Smart ID in the format `timestamp-random`. */
    id: string;
    /** ID of the parent track from which this track tracked. */
    parentId: string | null;
    /** User-defined name for the track. */
    name: string;
    /** The real timestamp of when the track was created. */
    createdAt: number;
    /** The status of the track. */
    status: 'active' | 'inactive' | 'archived' | 'merged';
    /** The type of the track. */
    type: 'standard' | 'historical';
    /** The commit ID of the track point. */
    trackCommitId?: string;
    /** Color for visualization. */
    color?: string;
    /** Whether this track is the head of the mainstream lineage. */
    isMainstream?: boolean;
    /** Nested child tracks. */
    tracks: ITrack[];
    /** Checkpoints belonging to this track. */
    checkpoints: ICheckpoint[];
    /** Files tracked within this track. */
    files: ITrackFile[];
    /** A new array for discrete historical events. */
    events?: IHistoryEvent[];
    /** Future use for sorting chronicles. */
    chroniclesSortOrder?: 'name' | 'date';
    /** Periods of user activity within this track. */
    activityPeriods: Array<{
        startTime: number;
        endTime?: number; // undefined if the track is still active
    }>;
    /** UI-specific persistent state. */
    ui?: {
        graph?: {
            x?: number;
        }
    };
    /** Pinned tracks for Quick Access section in Explorer. */
    quickAccess?: IPinnedTrack[];
}

export interface IHistoryEvent {
    /** The exact time the event occurred (Unix timestamp). */
    timestamp: number;

    /** The type of the event. */
    type: 'file_add' | 'file_rename' | 'file_delete' | 'file_restore' |
    'track_archive' | 'track_merge' | 'track_restore' | 'track_rename' | 'track_clone';

    /** Optional details specific to the event type. */
    details?: {
        path?: string;         // For all file_* events
        newPath?: string;      // For file_rename
        newName?: string;      // For track_rename
        sourceTrackId?: string; // For track_merge or track_clone
        sourceTrackName?: string; // For display purposes
    };
}

export interface IAttachment {
    originalPath: string;
    storedFile: string;
}

export interface ICheckpoint {
    id: string;
    targetCommitId: string;
    trackId: string;
    name: string;
    comment: string;
    createdAt: number;
    attachments: IAttachment[];
}

export interface ITrackFile {
    path: string;
    status: 'present' | 'deleted' | 'renamed';
    firstCommitTimestamp: number;
    lastCommitTimestamp: number;
    commitCount: number;
}


export interface IChronicleIndex {
    version: number;
    tracks: ITrack[];
    checkpoints: ICheckpoint[];
}

export class ChronicleTreeItem extends vscode.TreeItem {
    constructor(
        label: string,
        collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly itemType:
            | 'placeholder'
            | 'mainstream-info'
            | 'not-initialized'
            | 'quick-access-folder'
            | 'pinned-track'
            | 'pinned-track-active'
            | 'pinned-track-inactive'
            | 'track-main'
            | 'track-active'
            | 'track-inactive'
            | 'track-archived'
            | 'checkpoint'
            | 'placeholder'
            | 'checkpoints-folder'
            | 'files-folder'
            | 'trackfile'
            | 'deleted-files-folder'
            | 'archived-folder'
            | 'trackfile-deleted',
        public readonly entityId: string,
        public readonly relativePath?: string,
        public readonly resourceUri?: vscode.Uri,
        public readonly lastModified?: number
    ) {
        super(label, collapsibleState);
        let stableType: string = itemType;
        if (itemType.startsWith('track-')) {
            stableType = 'track';
        }

        this.id = `${stableType}-${entityId}-${relativePath || ''}`;
        this.contextValue = itemType;

        if (this.resourceUri) {
            this.iconPath = vscode.ThemeIcon.File;
        }
    }
}

export interface IHistoricalVersion {
    commitId: string;
    timestamp: number;
    content: string | null;
    isDeleted?: boolean;
}

export interface IFileHistory {
    trackId: string;
    relativePath: string;
    history: IHistoricalVersion[];
}

export interface IFileHistoryWithTrack {
    track: ITrack;
    relativePath: string;
    history: IHistoricalVersion[];
}

export interface ITimelineItem {
    commitId: string;
    timestamp: number;
    oldPath?: string;
    newPath?: string;
}

export interface IHistoryTimeline {
    commits: ITimelineItem[];
    deletedCommits: ITimelineItem[];
    restoredCommits: ITimelineItem[];
    renamedCommits: ITimelineItem[];
    checkpoints: ICheckpoint[];
    latestCommitTimestamp?: number;
    trackActivityPeriods: Array<{
        trackId: string;
        trackName: string;
        startTime: number;
        endTime?: number;
        color: string;
    }>;
}

export interface IGarlandEvent {
    timestamp: number;
    type: 'checkpoint' | 'track';
    label: string;      // e.g., "Checkpoint: 'Initial Setup'" or "Branch: 'new-feature'"
    name?: string;      // entity name
    entityId: string;   // Checkpoint ID or the child Track ID
}

export interface IElementVersion {
    timestamp: number;
    trackId: string;
    trackName: string;
    changeType: 'added' | 'modified' | 'deleted' | 'renamed';
    content: string;
    signature: string;
}

export interface ICodeEntity {
    id: string;
    label: string;
    type: string;
    signature: string;
    content: string;
    contentBefore?: string;
    startLine: number;
    endLine: number;
    filePath?: string;
    trackId?: string;
    changeType?: 'added' | 'modified' | 'deleted' | 'renamed' | 'restored' | 'unchanged';
    children?: ICodeEntity[];
    lastModified?: number;
}

export interface IEpisodeFile {
    filePath: string;
    trackId: string;
    entities: ICodeEntity[];
    changeType: 'added' | 'modified' | 'deleted' | 'renamed' | 'restored' | 'unchanged';
    contentAfter: string;
    contentBefore?: string;
    previousFilePath?: string;
    lastModified?: number;
    /** Файл в этом эпизоде не менялся: содержимое и сущности не дублируются,
     *  карта берёт их из ближайшего предыдущего эпизода, где файл менялся. */
    slim?: boolean;
}

export interface IWorkEpisode {
    episodeId: number;
    startTime: number;
    endTime: number;
    trackId: string;
    entities: ICodeEntity[];
    files: IEpisodeFile[];
}

export interface IEvolutionMapNode {
    id: string;
    type: 'TRACK_START' | 'CHECKPOINT' | 'EPISODE_START';
    timestamp: number;
    trackId: string;
    label: string;
    parentId?: string | null;
    /** Цвет трека (ключ темы VS Code, напр. "charts.blue") — совпадает с цветом в проводнике Chronex. */
    color?: string;
    data?: any;
    activityPeriods?: Array<{ startTime: number; endTime?: number }>;
}

export interface IEpisodeMetadata {
    episodeId: number;
    startTime: number;
    endTime: number;
    trackId: string;
    type?: 'delta' | 'keyframe' | 'virtual' | 'split';
}

/** Запись файла в манифесте карты: только путь и характер изменения, без текста и разбора. */
export interface IEpisodeManifestFile {
    filePath: string;
    trackId: string;
    changeType: 'added' | 'modified' | 'deleted' | 'renamed' | 'restored' | 'unchanged';
    previousFilePath?: string;
}

/** Эпизод в манифесте: то, что нужно навигации, без содержимого. */
export interface IEpisodeManifest {
    /** Порядковый номер эпизода на карте (по времени начала). */
    index: number;
    /** Номер эпизода в индексе трека — по нему находится файл дельты. */
    sourceEpisodeId: number;
    trackId: string;
    startTime: number;
    endTime: number;
    files: IEpisodeManifestFile[];
}

export interface ITrackEpisodesMetadata {
    trackId: string;
    episodes: IEpisodeMetadata[];
    lastCachedEpisodeId?: number;
}

export interface IEpisodesIndex {
    [trackId: string]: ITrackEpisodesMetadata;
}