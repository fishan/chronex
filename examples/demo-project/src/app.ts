import { TimeEngine } from '@core/engine';
import { formatDuration } from '@utils/format';

export function runSimulation(steps: number): string {
    const engine = new TimeEngine({ precision: 'ms' });
    const start = Date.now();

    for (let i = 0; i < steps; i++) {
        engine.recordSnapshot(`step-${i}`, { value: i * 1.5 });
    }

    const elapsed = Date.now() - start;
    return `Completed ${steps} snapshots in ${formatDuration(elapsed)}`;
}
