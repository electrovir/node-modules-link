// cspell:words apfs
import {
    awaitedBlockingMap,
    awaitedFilter,
    log,
    type PartialWithUndefined,
    typedObjectFromEntries,
} from '@augment-vir/common';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cp, lstat, mkdir, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {promisify} from 'node:util';
import {defineShape, parseJsonWithShape, readJsonWithShape, recordShape} from 'object-shape-tester';
import {catchMissingPath, hasErrorCode} from './util/error-code.js';
import {detectLinkMethod, linkFolder, type LinkMethod} from './util/link-folder.js';
import {mapInBatches} from './util/map-in-batches.js';
import {hashPackage, isUnchangedSince, type PackageSnapshot} from './util/package-snapshot.js';

/**
 * The default store location. Clones only work within one volume, so this must be on the same
 * volume as the deduplicated directories.
 *
 * @category Internal
 */
export const defaultStoreDirPath = join(homedir(), '.node-modules-link-store');

/**
 * What happened to each package folder during {@link nodeModulesLink}.
 *
 * @category Internal
 */
export enum PackageOutcome {
    /** This content wasn't in the store yet. The store now holds a clone of the folder. */
    Stored = 'stored',
    /** The folder was replaced with a clone of the store's copy of the same content. */
    Cloned = 'cloned',
    /** The folder is the same one an earlier run stored or cloned, so it was not read again. */
    Unchanged = 'unchanged',
    /**
     * The folder was left alone because it changed or went missing while it was being read (like
     * during an npm install), or because part of it can't be read or moved.
     */
    Skipped = 'skipped',
}

/**
 * Params for {@link nodeModulesLink}.
 *
 * @category Internal
 */
export type NodeModulesLinkParams = {
    /**
     * The directory with the root `package.json`. Its `node_modules` directory and those of all its
     * workspaces are deduplicated. Workspaces are found by running the installed `npm` (`npm query
     * .workspace`), so `npm` must be on `PATH` and the project must already be installed.
     */
    rootDirPath: string;
} & PartialWithUndefined<{
    /** @default defaultStoreDirPath */
    storeDirPath: string;
    /** Defaults to {@link LinkMethod.Clone} when the store's volume can clone. */
    linkMethod: LinkMethod;
    /**
     * Package names (like `lodash` or `@types/node`) whose top-level package folders are left
     * alone, like ones that `patch-package` edits. Use {@link unlinkPackages} first if they were
     * already linked.
     */
    excludedPackageNames: ReadonlyArray<string>;
}>;

/**
 * Package folder counts per {@link PackageOutcome}, from {@link nodeModulesLink}.
 *
 * @category Internal
 */
export type NodeModulesLinkResult = Record<PackageOutcome, number>;

const stateFileName = '.node-modules-link.json';
/**
 * Each `node_modules` directory remembers which folder and store entry each package had after the
 * last run, so a rerun skips folders it already handled.
 */
const packageStateShape = defineShape({
    inode: 0,
    /** Some filesystems (like ext4) give a reinstalled folder the inode of the one it replaced. */
    birthtimeMs: 0,
    /** The name of the folder's store entry. */
    hash: '',
});
type PackageState = typeof packageStateShape.runtimeType;
/** Keyed by each package folder's path, relative to its `node_modules` directory. */
const stateShape = defineShape(
    recordShape({
        keys: '',
        values: packageStateShape,
        partial: true,
    }),
);
const execFileAsync = promisify(execFile);
/** The parts of `npm query .workspace --json` output that are used. */
const workspacesShape = defineShape([
    {
        path: '',
    },
]);
/** How many package folders are processed at once. */
const packageBatchSize = 8;
const skippedResult = {
    outcome: PackageOutcome.Skipped,
    state: undefined,
};

/**
 * Deduplicates the package folders in a project's `node_modules` directories against a shared
 * content-addressed store, like pnpm's store but applied to a tree installed by npm. Each package
 * folder (like `node_modules/lodash` or `node_modules/@types/node`, including its own nested
 * `node_modules`) is replaced with a copy-on-write clone of the store's copy of the same content.
 * Run it again after each install, since installing writes full copies again.
 *
 * The store and every directory must be on the same volume. On a volume that can't clone (like ext4
 * or NTFS), package folders are made of hardlinks to the store's files instead (see
 * {@link LinkMethod.Hardlink}).
 *
 * Disk usage tools like `du` count each clone at full size; use `df` to see the space reclaimed.
 *
 * @category Main
 */
export async function nodeModulesLink({
    rootDirPath,
    storeDirPath = defaultStoreDirPath,
    linkMethod,
    excludedPackageNames = [],
}: Readonly<NodeModulesLinkParams>) {
    const absoluteStoreDirPath = resolve(storeDirPath);
    await mkdir(absoluteStoreDirPath, {
        recursive: true,
    });
    const resolvedLinkMethod = linkMethod ?? (await detectLinkMethod(absoluteStoreDirPath));
    const nodeModulesDirPaths = await findNodeModulesDirPaths(rootDirPath);

    const packageResults = (
        await awaitedBlockingMap(nodeModulesDirPaths, async (nodeModulesDirPath) => {
            const [
                previousStates,
                packageDirPaths,
            ] = await Promise.all([
                readState(nodeModulesDirPath),
                /** The directory was removed (like by deleting its checkout) mid-run. */
                catchMissingPath(async () => await listPackageDirPaths(nodeModulesDirPath)),
            ]);
            /* c8 ignore start: only reachable when another process deletes the directory mid-run */
            if (!packageDirPaths) {
                return [];
            }
            /* c8 ignore stop */

            const excludedPackageDirPaths = excludedPackageNames.map((packageName) => {
                return join(nodeModulesDirPath, packageName);
            });

            const dirResults = await mapInBatches(
                packageDirPaths.filter((packageDirPath) => {
                    return !excludedPackageDirPaths.includes(packageDirPath);
                }),
                packageBatchSize,
                async (packageDirPath) => {
                    const relativePath = relative(nodeModulesDirPath, packageDirPath);
                    try {
                        return {
                            relativePath,
                            ...(await dedupePackage({
                                packageDirPath,
                                storeDirPath: absoluteStoreDirPath,
                                linkMethod: resolvedLinkMethod,
                                previousState: previousStates[relativePath],
                            })),
                        };
                    } catch (error) {
                        if (
                            hasErrorCode(error, [
                                'EACCES',
                                'EBUSY',
                                'EPERM',
                            ])
                        ) {
                            log.warning(
                                `Skipped '${packageDirPath}' because part of it can't be read or moved.`,
                            );
                        } else if (
                            /**
                             * ENOENT means something else (like an npm install) removed files
                             * mid-run.
                             */
                            !hasErrorCode(error, 'ENOENT')
                        ) {
                            throw error;
                        }
                        return {
                            relativePath,
                            ...skippedResult,
                        };
                    }
                },
            );

            /** The directory was removed (like by deleting its checkout) mid-run. */
            await catchMissingPath(async () => {
                await writeFile(
                    join(nodeModulesDirPath, stateFileName),
                    JSON.stringify(
                        typedObjectFromEntries(
                            dirResults.flatMap(({relativePath, state}) => {
                                return state
                                    ? [
                                          [
                                              relativePath,
                                              state,
                                          ] satisfies [
                                              string,
                                              PackageState,
                                          ],
                                      ]
                                    : [];
                            }),
                        ) satisfies typeof stateShape.runtimeType,
                    ),
                );
            });

            return dirResults;
        })
    ).flat();

    return packageResults.reduce(
        (result, {outcome}) => {
            return {
                ...result,
                [outcome]: result[outcome] + 1,
            };
        },
        {
            [PackageOutcome.Stored]: 0,
            [PackageOutcome.Cloned]: 0,
            [PackageOutcome.Unchanged]: 0,
            [PackageOutcome.Skipped]: 0,
        } satisfies NodeModulesLinkResult,
    );
}

/**
 * The root's `node_modules` directory followed by every workspace's own `node_modules` directory.
 * Rejects when the root has no `node_modules` directory.
 */
async function findNodeModulesDirPaths(rootDirPath: string) {
    const absoluteRootDirPath = resolve(rootDirPath);
    const rootNodeModulesDirPath = join(absoluteRootDirPath, 'node_modules');
    if (!(await pathExists(rootNodeModulesDirPath))) {
        throw new Error(
            `No node_modules directory in '${absoluteRootDirPath}'. Install its dependencies first.`,
        );
    }

    const workspaces = await listNpmWorkspaces(absoluteRootDirPath);
    /** Npm hoists every dependency it can, so most workspaces have no `node_modules` of their own. */
    const workspaceNodeModulesDirPaths = await awaitedFilter(
        workspaces.map((workspace) => join(workspace.path, 'node_modules')),
        pathExists,
    );

    return [
        rootNodeModulesDirPath,
        ...workspaceNodeModulesDirPaths,
    ];
}

/**
 * Asks the installed npm, so every workspace pattern npm supports is matched the same way. Npm
 * finds workspaces through their links in the installed tree, so it finds none until after an
 * install.
 */
async function listNpmWorkspaces(rootDirPath: string) {
    try {
        const {stdout} = await execFileAsync(
            'npm',
            [
                'query',
                '.workspace',
                '--json',
            ],
            {
                cwd: rootDirPath,
                /** Windows can only run `npm.cmd` through a shell. */
                shell: true,
                maxBuffer: Infinity,
            },
        );
        return parseJsonWithShape(stdout, workspacesShape);
    } catch (error) {
        throw new Error(`Failed to list the npm workspaces in '${rootDirPath}'.`, {
            cause: error,
        });
    }
}

async function readState(dirPath: string) {
    try {
        return await readJsonWithShape(join(dirPath, stateFileName), stateShape);
    } catch {
        /** A missing or corrupt state file only costs a full rerun. */
        return {};
    }
}

/**
 * Lists `node_modules/<name>` and `node_modules/@scope/<name>` folders. Symlinked packages (like
 * npm workspace links) and dot entries (like `.bin` and `.cache`) are left alone.
 */
async function listPackageDirPaths(nodeModulesDirPath: string) {
    const entries = await readdir(nodeModulesDirPath, {
        withFileTypes: true,
    });

    const packageDirPaths = await Promise.all(
        entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(async (entry) => {
                const entryPath = join(nodeModulesDirPath, entry.name);
                if (!entry.name.startsWith('@')) {
                    return [
                        entryPath,
                    ];
                }

                return (
                    await readdir(entryPath, {
                        withFileTypes: true,
                    })
                )
                    .filter((scopedEntry) => {
                        return scopedEntry.isDirectory() && !scopedEntry.name.startsWith('.');
                    })
                    .map((scopedEntry) => join(entryPath, scopedEntry.name));
            }),
    );

    return packageDirPaths.flat();
}

async function dedupePackage({
    packageDirPath,
    storeDirPath,
    previousState,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    storeDirPath: string;
    linkMethod: LinkMethod;
    previousState: Readonly<PackageState> | undefined;
}>) {
    const {ino, birthtimeMs} = await lstat(packageDirPath);
    /** The store entry is checked too, so a deleted store gets rebuilt by the next run. */
    if (
        previousState?.inode === ino &&
        previousState.birthtimeMs === birthtimeMs &&
        (await pathExists(join(storeDirPath, previousState.hash)))
    ) {
        return {
            outcome: PackageOutcome.Unchanged,
            state: previousState,
        };
    }

    const snapshot = await hashPackage(packageDirPath);
    const storePackagePath = join(storeDirPath, snapshot.hash);
    const storeResult = (await pathExists(storePackagePath))
        ? undefined
        : await storePackage({
              packageDirPath,
              storeDirPath,
              snapshot,
              hashedFolder: {
                  inode: ino,
                  birthtimeMs,
              },
              linkMethod,
          });

    return (
        storeResult ??
        (await replaceWithClone({
            packageDirPath,
            storePackagePath,
            hashedInode: ino,
            hash: snapshot.hash,
            linkMethod,
        }))
    );
}

/**
 * Clones the folder into the store. The entry is named after the content the clone actually holds,
 * even if the original changed between hashing and cloning, in which case the folder itself is
 * skipped because it no longer matches. Resolves to `undefined` if another folder stored the same
 * content first, so the caller clones from that entry instead.
 */
async function storePackage({
    packageDirPath,
    storeDirPath,
    snapshot,
    hashedFolder,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    storeDirPath: string;
    snapshot: Readonly<PackageSnapshot>;
    /** The folder that was hashed. */
    hashedFolder: Readonly<Omit<PackageState, 'hash'>>;
    linkMethod: LinkMethod;
}>) {
    const tempStorePath = join(storeDirPath, `.node-modules-link-${randomUUID()}.tmp`);
    try {
        await cloneFolder({
            sourcePath: packageDirPath,
            destinationPath: tempStorePath,
            linkMethod,
        });
        const isUnchanged = await isUnchangedSince({
            packageDirPath,
            clonePath: tempStorePath,
            snapshot,
            linkMethod,
        });
        /* c8 ignore start: rehashing is only reachable when another process writes to the package mid-run */
        const storePackagePath = join(
            storeDirPath,
            isUnchanged ? snapshot.hash : (await hashPackage(tempStorePath)).hash,
        );
        /* c8 ignore stop */
        const isStored = await renameUnlessPresent({
            sourcePath: tempStorePath,
            destinationPath: storePackagePath,
        });

        /* c8 ignore start: only reachable when another process writes to the package mid-run */
        if (!isUnchanged) {
            return skippedResult;
        }
        /* c8 ignore stop */

        return isStored
            ? {
                  outcome: PackageOutcome.Stored,
                  state: {
                      ...hashedFolder,
                      hash: snapshot.hash,
                  },
              }
            : undefined;
    } finally {
        await rm(tempStorePath, {
            force: true,
            recursive: true,
            maxRetries: 3,
        });
    }
}

/** Resolves to `false`, leaving `sourcePath` in place, when `destinationPath` already exists. */
async function renameUnlessPresent({
    sourcePath,
    destinationPath,
}: Readonly<{sourcePath: string; destinationPath: string}>) {
    try {
        await rename(sourcePath, destinationPath);
        return true;
    } catch (error) {
        /**
         * Renaming onto an existing non-empty folder fails instead of replacing it, and the error
         * code differs between platforms.
         */
        if (await pathExists(destinationPath)) {
            return false;
        }
        /* c8 ignore next 2: only reachable when the store can be written to but not renamed within */
        throw error;
    }
}

async function replaceWithClone({
    packageDirPath,
    storePackagePath,
    hashedInode,
    hash,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    storePackagePath: string;
    /** The inode of the folder that was hashed. */
    hashedInode: number;
    hash: string;
    linkMethod: LinkMethod;
}>) {
    const clonedFolder = await replaceFolder({
        folderPath: packageDirPath,
        expectedInode: hashedInode,
        async writeReplacement(tempPath) {
            await cloneFolder({
                sourcePath: storePackagePath,
                destinationPath: tempPath,
                linkMethod,
            });
            /**
             * Read before the swap: a folder keeps its inode when renamed, and reading it afterward
             * could record a folder that a concurrent install put there.
             */
            const {ino, birthtimeMs} = await lstat(tempPath);
            return {
                inode: ino,
                birthtimeMs,
            };
        },
    });

    /* c8 ignore start: only reachable when another process replaces the folder mid-run */
    if (!clonedFolder) {
        return skippedResult;
    }
    /* c8 ignore stop */

    return {
        outcome: PackageOutcome.Cloned,
        state: {
            ...clonedFolder,
            hash,
        },
    };
}

/**
 * Swaps `folderPath` for the folder `writeReplacement` writes, restoring the original if the swap
 * fails. Resolves to `undefined` and leaves the folder alone when it no longer has
 * `expectedInode`.
 */
async function replaceFolder<const Result>({
    folderPath,
    expectedInode,
    writeReplacement,
}: Readonly<
    {
        folderPath: string;
        writeReplacement: (tempPath: string) => Promise<Result>;
    } & PartialWithUndefined<{
        expectedInode: number;
    }>
>) {
    const tempPath = createTempSiblingPath({
        path: folderPath,
        suffix: 'tmp',
    });
    const oldPath = createTempSiblingPath({
        path: folderPath,
        suffix: 'old',
    });

    try {
        const result = await writeReplacement(tempPath);
        /** A folder can't be renamed over a non-empty folder, so the original is moved aside first. */
        await rename(folderPath, oldPath);
        /* c8 ignore start: only reachable when another process replaces the folder mid-run */
        if (expectedInode != undefined && (await lstat(oldPath)).ino !== expectedInode) {
            /** Npm installs replace whole package folders, so this keeps a newer install's folder. */
            await rename(oldPath, folderPath);
            return undefined;
        }
        /* c8 ignore stop */
        try {
            await rename(tempPath, folderPath);
            /* c8 ignore start: only reachable when another process recreates the folder between renames */
        } catch (error) {
            await rename(oldPath, folderPath);
            throw error;
        }
        /* c8 ignore stop */

        return result;
    } finally {
        await Promise.all(
            [
                tempPath,
                oldPath,
            ].map(async (path) => {
                await rm(path, {
                    force: true,
                    recursive: true,
                    maxRetries: 3,
                });
            }),
        );
    }
}

/**
 * Replaces each package folder with its own copy of its files, undoing {@link nodeModulesLink} so
 * the folder can be edited in place (like by `patch-package`) without changing the store or other
 * checkouts. Each package is unlinked in every `node_modules` directory (the root's and each
 * workspace's) that has it, and rejects if none do. The next {@link nodeModulesLink} run links it
 * again unless it's excluded with `excludedPackageNames`.
 *
 * @category Main
 */
export async function unlinkPackages({
    rootDirPath,
    packageNames,
}: Readonly<{
    /** The same directory passed to {@link nodeModulesLink}. */
    rootDirPath: string;
    /**
     * Package names (like `lodash` or `@types/node`), or paths within a `node_modules` directory
     * for nested packages (like `eslint/node_modules/ajv`).
     */
    packageNames: ReadonlyArray<string>;
}>) {
    const nodeModulesDirPaths = await findNodeModulesDirPaths(rootDirPath);
    const packageDirPaths = (
        await Promise.all(
            packageNames.map(async (packageName) => {
                const existingDirPaths = await awaitedFilter(
                    nodeModulesDirPaths.map((nodeModulesDirPath) => {
                        return join(nodeModulesDirPath, packageName);
                    }),
                    pathExists,
                );
                if (!existingDirPaths.length) {
                    throw new Error(
                        `Package '${packageName}' is not in any node_modules directory under '${rootDirPath}'.`,
                    );
                }
                return existingDirPaths;
            }),
        )
    ).flat();

    await Promise.all(
        packageDirPaths.map(async (packageDirPath) => {
            await replaceFolder({
                folderPath: packageDirPath,
                async writeReplacement(tempPath) {
                    /** New files, unlike hardlinks, so writes to them stay in this folder. */
                    await cp(packageDirPath, tempPath, {
                        recursive: true,
                        verbatimSymlinks: true,
                    });
                },
            });
        }),
    );
}

/**
 * Dot-prefixed so {@link listPackageDirPaths} never treats a leftover from a crashed run as a
 * package.
 */
function createTempSiblingPath({path, suffix}: Readonly<{path: string; suffix: string}>) {
    return join(dirname(path), `.${basename(path)}.node-modules-link-${randomUUID()}.${suffix}`);
}

async function cloneFolder({
    sourcePath,
    destinationPath,
    linkMethod,
}: Readonly<{sourcePath: string; destinationPath: string; linkMethod: LinkMethod}>) {
    try {
        await linkFolder({
            sourcePath,
            destinationPath,
            linkMethod,
        });
    } catch (error) {
        /**
         * `@reflink/reflink` reports every failure as ENOENT, so only a missing source keeps that
         * code (which skips the package).
         */
        /* c8 ignore next 3: only reachable when another process deletes the package mid-clone */
        if (!(await pathExists(sourcePath))) {
            throw error;
        }
        throw new Error(
            `Failed to copy '${sourcePath}' to '${destinationPath}' with a ${linkMethod}. The store must be writable and on the same volume as every node_modules directory.`,
            {
                cause: error,
            },
        );
    }
}

async function pathExists(path: string) {
    return !!(await catchMissingPath(async () => await lstat(path)));
}
