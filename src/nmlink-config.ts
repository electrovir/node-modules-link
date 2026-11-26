import {defineShape, optionalShape} from 'object-shape-tester';

/**
 * The shape of a config file passed to the CLI's `--config` flag. Validated when the file loads.
 *
 * @category Internal
 */
export const nmlinkConfigShape = defineShape({
    nodeModulesDirPath: optionalShape(''),
    storeDirPath: optionalShape(''),
    exclude: optionalShape(['']),
});

/**
 * A config file for the CLI's `--config` flag. Each key matches a CLI flag, and relative paths
 * resolve from the config file's directory.
 *
 * @category Internal
 * @example
 *
 * ```ts
 * // nmlink.config.ts
 * import type {NmlinkConfig} from 'node-modules-link';
 *
 * export default {
 *     exclude: [
 *         'lodash',
 *     ],
 * } satisfies NmlinkConfig;
 * ```
 */
export type NmlinkConfig = typeof nmlinkConfigShape.runtimeType;
