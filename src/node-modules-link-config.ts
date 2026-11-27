import {defineShape, optionalShape} from 'object-shape-tester';

/**
 * The shape of a config file passed to the CLI's `--config` flag. Validated when the file loads.
 *
 * @category Internal
 */
export const nodeModulesLinkConfigShape = defineShape({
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
 * // node-modules-link.config.ts
 * import type {NodeModulesLinkConfig} from 'node-modules-link';
 *
 * export default {
 *     exclude: [
 *         'lodash',
 *     ],
 * } satisfies NodeModulesLinkConfig;
 * ```
 */
export type NodeModulesLinkConfig = typeof nodeModulesLinkConfigShape.runtimeType;
