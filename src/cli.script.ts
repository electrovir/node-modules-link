#!/usr/bin/env node

import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries, log} from '@augment-vir/common';
import {FlagRequirement, parseArgs} from 'cli-vir';
import {loadConfig} from 'config-vir';
import {dirname, resolve} from 'node:path';
import {
    type NodeModulesLinkConfig,
    nodeModulesLinkConfigShape,
} from './node-modules-link-config.js';
import {
    defaultStoreDirPath,
    nodeModulesLink,
    populateNodeModules,
    unlinkPackages,
} from './node-modules-link.js';

enum CliCommand {
    Run = 'run',
    Unlink = 'unlink',
    Populate = 'populate',
}

const args = parseArgs(
    process.argv,
    {
        command: {
            description: `'${CliCommand.Run}' (the default) deduplicates package folders. '${CliCommand.Unlink}' gives the named packages their own copy of every file again, so they can be edited in place (like by patch-package). Also exclude them, or the next run links them again. '${CliCommand.Populate}' replaces every node_modules directory with clones from the store, as recorded by an earlier run on a checkout with the same package-lock.json. Use it instead of npm ci.`,
            position: 0,
            type: CliCommand,
        },
        packageNames: {
            description: `With '${CliCommand.Unlink}': the package names (like lodash or @types/node) to unlink.`,
            position: {
                rest: true,
            },
        },
        root: {
            description:
                'The directory with the root package.json. Its node_modules directory and those of all its workspaces are deduplicated. Defaults to the current directory.',
            flag: {
                valueRequirement: FlagRequirement.Required,
            },
        },
        store: {
            description: `The shared store. Must be on the same volume as the deduplicated directories. Defaults to ${defaultStoreDirPath}.`,
            flag: {
                valueRequirement: FlagRequirement.Required,
            },
        },
        exclude: {
            description:
                'A package name (like lodash or @types/node) to leave alone. Can be set multiple times.',
            flag: {
                valueRequirement: FlagRequirement.Required,
                allowMultiple: true,
            },
        },
        config: {
            description:
                'A config file (JSON, YAML, TOML, JS, or TS) that sets any of the other flags, with the same names in camelCase. Flags on the command line win, and excludes from both are combined.',
            flag: {
                valueRequirement: FlagRequirement.Required,
            },
        },
    },
    {
        binName: 'nmlink',
        packageJsonPath: resolve(import.meta.dirname, '..', 'package.json'),
        importMeta: import.meta,
        commandDescription:
            'Deduplicate node_modules package folders across checkouts by cloning them from a shared store, or populate node_modules in a new checkout from that store.',
    },
);

/** Fails to compile until every flag (besides `--config`) also has a key in the config file. */
assert
    .tsType<keyof NodeModulesLinkConfig>()
    .equals<Exclude<keyof typeof args, 'command' | 'packageNames' | 'config'>>();

async function readConfig(configPath: string) {
    const config = await loadConfig({
        configPath,
        configShape: nodeModulesLinkConfigShape,
    });
    return {
        ...config,
        root: config.root && resolve(dirname(configPath), config.root),
        store: config.store && resolve(dirname(configPath), config.store),
    };
}

try {
    const config = args.config ? await readConfig(args.config) : undefined;
    const rootDirPath = args.root || config?.root || '.';
    const storeDirPath = args.store || config?.store || undefined;

    const commands: Record<CliCommand, () => Promise<void>> = {
        async [CliCommand.Run]() {
            const result = await nodeModulesLink({
                rootDirPath,
                storeDirPath,
                excludedPackageNames: [
                    ...(config?.exclude ?? []),
                    ...args.exclude,
                ],
            });

            log.success(
                [
                    'nmlink complete:',
                    ...getObjectTypedEntries(result).map(
                        ([
                            outcome,
                            packageCount,
                        ]) => `    ${outcome}: ${packageCount} packages`,
                    ),
                ].join('\n'),
            );
        },
        async [CliCommand.Unlink]() {
            if (!args.packageNames.length) {
                throw new Error(`'${CliCommand.Unlink}' needs at least one package name.`);
            }
            await unlinkPackages({
                rootDirPath,
                storeDirPath,
                packageNames: args.packageNames,
            });
            log.success(`Unlinked ${args.packageNames.join(', ')}.`);
        },
        async [CliCommand.Populate]() {
            const nodeModulesDirPaths = await populateNodeModules({
                rootDirPath,
                storeDirPath,
            });
            log.success(`Populated ${nodeModulesDirPaths.length} node_modules directories.`);
        },
    };

    await commands[args.command ?? CliCommand.Run]();
} catch (error) {
    log.error(error);
    process.exitCode = 1;
}
