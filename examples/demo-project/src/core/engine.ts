export interface EngineOptions {
    precision: 'ms' | 'sec';
}

export class TimeEngine {
    private snapshots = new Map<string, unknown>();

    constructor(private readonly options: EngineOptions) {}

    public recordSnapshot(id: string, payload: unknown): void {
        this.snapshots.set(id, payload);
    }

    public getSnapshotCount(): number {
        return this.snapshots.size;
    }
}
