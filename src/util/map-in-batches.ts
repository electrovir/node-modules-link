import {awaitedBlockingMap, chunkArray} from '@augment-vir/common';

/**
 * How many entries within one folder are read or linked at once.
 *
 * @category Internal
 */
export const entryBatchSize = 16;

/**
 * Maps every item, running at most `batchSize` of them at once. Unlike `Promise.all`, a rejection
 * waits for the rest of its batch to settle, so no mapper is still running after this rejects.
 *
 * @category Internal
 */
export async function mapInBatches<const Item, const Result>(
    items: ReadonlyArray<Item>,
    batchSize: number,
    mapper: (item: Item) => Promise<Result>,
) {
    return (
        await awaitedBlockingMap(
            chunkArray(items, {
                chunkSize: batchSize,
            }),
            async (batch) => {
                const settled = await Promise.allSettled(batch.map(mapper));
                return settled.map((result) => {
                    if (result.status === 'rejected') {
                        throw result.reason;
                    }
                    return result.value;
                });
            },
        )
    ).flat();
}
