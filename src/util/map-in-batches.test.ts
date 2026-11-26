import {assert} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mapInBatches} from './map-in-batches.js';

describe(mapInBatches.name, () => {
    it('runs at most one batch at once and keeps the item order', async () => {
        const running = new Set<number>();
        const runningCounts: number[] = [];

        const results = await mapInBatches(
            [
                1,
                2,
                3,
                4,
                5,
            ],
            2,
            async (item) => {
                running.add(item);
                runningCounts.push(running.size);
                await wait({
                    milliseconds: 6 - item,
                });
                running.delete(item);
                return item * 10;
            },
        );

        assert.deepEquals(
            {
                results,
                maxRunningCount: Math.max(...runningCounts),
            },
            {
                results: [
                    10,
                    20,
                    30,
                    40,
                    50,
                ],
                maxRunningCount: 2,
            },
        );
    });

    it('waits for the rest of a batch before rejecting', async () => {
        const finishedItems: string[] = [];

        await assert.throws(
            mapInBatches(
                [
                    'fails',
                    'slow',
                ],
                2,
                async (item) => {
                    if (item === 'fails') {
                        throw new Error('failed on purpose');
                    }
                    await wait({
                        milliseconds: 10,
                    });
                    finishedItems.push(item);
                },
            ),
            {
                matchMessage: 'failed on purpose',
            },
        );

        assert.deepEquals(finishedItems, [
            'slow',
        ]);
    });
});
