// cspell:words apfs
import {check} from '@augment-vir/assert';
import {
    arrayToObject,
    awaitedBlockingMap,
    awaitedFilter,
    getObjectTypedEntries,
    getObjectTypedKeys,
    getObjectTypedValues,
    log,
    type PartialWithUndefined,
} from '@augment-vir/common';
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {
    cp,
    lstat,
    mkdir,
    readdir,
    readFile,
    realpath,
    rename,
    rm,
    writeFile,
} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {promisify} from 'node:util';
import {
    defineShape,
    optionalShape,
    parseJsonWithShape,
    readJsonWithShape,
    recordShape,
} from 'object-shape-tester';
import {catchMissingPath, hasErrorCode} from './util/error-code.js';
import {detectLinkMethod, linkFolder, LinkMethod} from './util/link-folder.js';
import {mapInBatches} from './util/map-in-batches.js';
import {
    hashPackage,
    isUnchangedSince,
    packageHashPattern,
    type PackageSnapshot,
} from './util/package-snapshot.js';

/**
 * The default store location. Clones only work within one volume, so this must be on the same
 * volume as the deduplicated directories.
 *
 * @category Internal
 */
export const defaultStoreDirPath = join(homedir(), '.nmlink-store');
/** The default store location of earlier versions, moved into {@link defaultStoreDirPath}. */
const legacyDefaultStoreDirPath = join(homedir(), '.node-modules-link-store');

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
    /**
     * The folder was left alone because its package is excluded. The store holds an independent
     * copy of it, so {@link populateNodeModules} can restore it.
     */
    Excluded = 'excluded',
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
     * already linked. They're still stored (as independent copies on a volume that can't clone) for
     * {@link populateNodeModules}.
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
/**
 * Each run that skips nothing, on `node_modules` directories that match `package-lock.json`,
 * records every `node_modules` directory's store entries here, in a file named after the hash of
 * the root `package-lock.json`, for {@link populateNodeModules}.
 */
const lockfileSnapshotsDirName = 'lockfile-snapshots';
/** Holds the store entries, so the store's other folders never share a directory with them. */
const storeEntriesDirName = 'store';
/**
 * Holds folders still being written, on the store's volume so they can be renamed into place.
 * Keeping them out of each checkout keeps git and file watchers from seeing them.
 */
const tempDirName = 'tmp';
const lockfileSnapshotShape = defineShape([
    {
        /** Relative to the root, like `node_modules` or `packages/my-package/node_modules`. */
        nodeModulesPath: '',
        /** The store entry for everything in the directory besides its package folders. */
        skeletonHash: '',
        /** Keyed by each package folder's path, relative to its `node_modules` directory. */
        packages: recordShape({
            keys: '',
            values: {
                hash: '',
                isExcluded: false,
            },
        }),
    },
]);
/**
 * The parts of `package-lock.json`, and of npm's record of what it installed
 * (`node_modules/.package-lock.json`), that are compared.
 */
const lockfilePackagesShape = defineShape({
    /** Keyed by each package folder's path, relative to the root. */
    packages: recordShape({
        keys: '',
        values: {
            version: optionalShape(''),
            resolved: optionalShape(''),
            optional: optionalShape(false),
        },
    }),
});
/**
 * The only dot entries npm itself writes into a `node_modules` directory. Others (like `.cache`)
 * belong to other tools.
 */
const npmDotEntryNames = [
    '.bin',
    '.package-lock.json',
];
/** Copies that are safe to edit in place without changing the store or other checkouts. */
const editableLinkMethods: Record<LinkMethod, LinkMethod> = {
    [LinkMethod.Clone]: LinkMethod.Clone,
    [LinkMethod.Hardlink]: LinkMethod.Copy,
    [LinkMethod.Copy]: LinkMethod.Copy,
};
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
 * Also records which store entries make up each `node_modules` directory, for
 * {@link populateNodeModules}.
 *
 * @category Main
 */
export async function nodeModulesLink({
    rootDirPath,
    storeDirPath = defaultStoreDirPath,
    linkMethod,
    excludedPackageNames = [],
}: Readonly<NodeModulesLinkParams>) {
    const {absoluteStoreDirPath, storeEntriesDirPath, tempDirPath} =
        await prepareStore(storeDirPath);
    const resolvedLinkMethod = linkMethod ?? (await detectLinkMethod(storeEntriesDirPath));
    const nodeModulesDirPaths = await findNodeModulesDirPaths(rootDirPath);
    /** Npm can report workspace paths with or without the symlinks in `rootDirPath` resolved. */
    const realRootDirPath = await realpath(rootDirPath);
    const lockfileHash = await hashInstalledLockfile(rootDirPath);

    const dirResults = await awaitedBlockingMap(nodeModulesDirPaths, async (nodeModulesDirPath) => {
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
            return {
                packageResults: [],
                lockfileSnapshotEntry: undefined,
            };
        }
        /* c8 ignore stop */

        const excludedPackageDirPaths = excludedPackageNames.map((packageName) => {
            return join(nodeModulesDirPath, packageName);
        });

        const packageResults = await mapInBatches(
            packageDirPaths,
            packageBatchSize,
            async (packageDirPath) => {
                const relativePath = relative(nodeModulesDirPath, packageDirPath);
                try {
                    return {
                        relativePath,
                        ...(await dedupePackage({
                            packageDirPath,
                            storeDirPath: storeEntriesDirPath,
                            tempDirPath,
                            linkMethod: resolvedLinkMethod,
                            previousState: previousStates[relativePath],
                            isExcluded: excludedPackageDirPaths.includes(packageDirPath),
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
                        /** ENOENT means something else (like an npm install) removed files mid-run. */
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
            await writeState(
                nodeModulesDirPath,
                arrayToObject(
                    packageResults,
                    ({relativePath, state, outcome}) => {
                        return state && outcome !== PackageOutcome.Excluded
                            ? {
                                  key: relativePath,
                                  value: state,
                              }
                            : undefined;
                    },
                    {
                        useRequired: true,
                    },
                ),
            );
        });

        const storedPackages = arrayToObject(
            packageResults,
            ({relativePath, outcome, state}) => {
                return state
                    ? {
                          key: relativePath,
                          value: {
                              hash: state.hash,
                              isExcluded: outcome === PackageOutcome.Excluded,
                          },
                      }
                    : undefined;
            },
            {
                useRequired: true,
            },
        );
        const skeletonHash =
            lockfileHash &&
            getObjectTypedKeys(storedPackages).length === packageResults.length &&
            (await catchMissingPath(async () => {
                return await storeSkeleton({
                    nodeModulesDirPath,
                    packageDirPaths,
                    storeDirPath: storeEntriesDirPath,
                    tempDirPath,
                });
            }));

        return {
            packageResults,
            lockfileSnapshotEntry: skeletonHash
                ? {
                      nodeModulesPath: relative(
                          realRootDirPath,
                          await realpath(nodeModulesDirPath),
                      ),
                      skeletonHash,
                      packages: storedPackages,
                  }
                : undefined,
        };
    });

    const lockfileSnapshot = dirResults
        .map(({lockfileSnapshotEntry}) => lockfileSnapshotEntry)
        .filter(check.isDefined) satisfies typeof lockfileSnapshotShape.runtimeType;
    if (
        lockfileHash &&
        lockfileSnapshot.length === dirResults.length &&
        /** A changed lockfile means an install ran mid-run, so the folders may not match it. */
        lockfileHash === (await hashInstalledLockfile(rootDirPath))
    ) {
        const lockfileSnapshotPath = getLockfileSnapshotPath({
            storeDirPath: absoluteStoreDirPath,
            lockfileHash,
        });
        await mkdir(dirname(lockfileSnapshotPath), {
            recursive: true,
        });
        /** Written aside first so a crash never leaves a partial snapshot. */
        const tempSnapshotPath = `${lockfileSnapshotPath}.${randomUUID()}.tmp`;
        await writeFile(tempSnapshotPath, JSON.stringify(lockfileSnapshot));
        await rename(tempSnapshotPath, lockfileSnapshotPath);
    }

    return dirResults
        .flatMap(({packageResults}) => packageResults)
        .reduce(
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
                [PackageOutcome.Excluded]: 0,
            } satisfies NodeModulesLinkResult,
        );
}

/** Resolves to `undefined` when the root has no `package-lock.json`. */
async function hashLockfile(rootDirPath: string) {
    const lockfile = await readLockfile(rootDirPath);
    return lockfile && hashLockfileContents(lockfile);
}

/**
 * Same as {@link hashLockfile}, but resolves to `undefined`, with a warning, when npm's record of
 * what it installed (`node_modules/.package-lock.json`) doesn't match the lockfile, like after a
 * pull that changed the lockfile but before the next install.
 */
async function hashInstalledLockfile(rootDirPath: string) {
    const [
        lockfile,
        installedPackages,
    ] = await Promise.all([
        readLockfile(rootDirPath),
        catchMissingPath(async () => {
            return await readFile(join(rootDirPath, 'node_modules', '.package-lock.json'));
        }).then(parseLockfilePackages),
    ]);
    if (!lockfile) {
        return undefined;
    }
    const packages = parseLockfilePackages(lockfile);
    if (!packages || !installedPackages) {
        warnOfMismatchedLockfile(rootDirPath);
        return undefined;
    }
    const isInstalled =
        getObjectTypedEntries(packages).every(
            ([
                packagePath,
                {version, resolved, optional},
            ]) => {
                const installedPackage = installedPackages[packagePath];
                /** Npm leaves out the root project and optional packages it didn't install. */
                return installedPackage
                    ? installedPackage.version === version && installedPackage.resolved === resolved
                    : !packagePath || !!optional;
            },
        ) && getObjectTypedKeys(installedPackages).every((packagePath) => packagePath in packages);

    if (!isInstalled) {
        warnOfMismatchedLockfile(rootDirPath);
        return undefined;
    }
    return hashLockfileContents(lockfile);
}

async function readLockfile(rootDirPath: string) {
    return await catchMissingPath(async () => {
        return await readFile(join(rootDirPath, 'package-lock.json'));
    });
}

function hashLockfileContents(lockfile: Readonly<Buffer>) {
    return createHash('sha256').update(lockfile).digest('hex');
}

function parseLockfilePackages(lockfile: Readonly<Buffer> | undefined) {
    try {
        return lockfile && parseJsonWithShape(lockfile.toString(), lockfilePackagesShape).packages;
    } catch {
        /** A corrupt or pre-npm-7 lockfile can't be compared, so nothing is recorded. */
        return undefined;
    }
}

function warnOfMismatchedLockfile(rootDirPath: string) {
    log.warning(
        `Recorded nothing for populate because '${join(rootDirPath, 'node_modules')}' doesn't match package-lock.json. Run npm install first.`,
    );
}

/**
 * Creates the store's folders and moves in store entries left in the flat layout of earlier
 * versions: at the top of the store, or in {@link legacyDefaultStoreDirPath}.
 */
async function prepareStore(storeDirPath: string) {
    const absoluteStoreDirPath = resolve(storeDirPath);
    const storeEntriesDirPath = join(absoluteStoreDirPath, storeEntriesDirName);
    const tempDirPath = join(absoluteStoreDirPath, tempDirName);
    await Promise.all(
        [
            storeEntriesDirPath,
            tempDirPath,
        ].map(async (dirPath) => {
            await mkdir(dirPath, {
                recursive: true,
            });
        }),
    );
    await moveStoreEntries({
        sourceDirPath: absoluteStoreDirPath,
        storeEntriesDirPath,
    });
    if (absoluteStoreDirPath === defaultStoreDirPath) {
        await moveStoreEntries({
            sourceDirPath: legacyDefaultStoreDirPath,
            storeEntriesDirPath,
        });
        await removeFolder(legacyDefaultStoreDirPath);
    }
    return {
        absoluteStoreDirPath,
        storeEntriesDirPath,
        tempDirPath,
    };
}

async function moveStoreEntries({
    sourceDirPath,
    storeEntriesDirPath,
}: Readonly<{sourceDirPath: string; storeEntriesDirPath: string}>) {
    const entryNames = (await catchMissingPath(async () => await readdir(sourceDirPath))) ?? [];
    await mapInBatches(
        entryNames.filter((entryName) => packageHashPattern.test(entryName)),
        packageBatchSize,
        async (entryName) => {
            const sourcePath = join(sourceDirPath, entryName);
            /** Another run can move or remove the same entry first. */
            await catchMissingPath(async () => {
                const isMoved = await renameUnlessPresent({
                    sourcePath,
                    destinationPath: join(storeEntriesDirPath, entryName),
                });
                if (!isMoved) {
                    await removeFolder(sourcePath);
                }
            });
        },
    );
}

function getLockfileSnapshotPath({
    storeDirPath,
    lockfileHash,
}: Readonly<{storeDirPath: string; lockfileHash: string}>) {
    return join(storeDirPath, lockfileSnapshotsDirName, `${lockfileHash}.json`);
}

/**
 * Stores everything in a `node_modules` directory besides its package folders and the dot entries
 * npm doesn't write, like the `.bin` links and workspace links npm makes. Resolves to the store
 * entry's name.
 */
async function storeSkeleton({
    nodeModulesDirPath,
    packageDirPaths,
    storeDirPath,
    tempDirPath,
}: Readonly<{
    nodeModulesDirPath: string;
    packageDirPaths: ReadonlyArray<string>;
    storeDirPath: string;
    tempDirPath: string;
}>) {
    return await withTempStorePath(tempDirPath, async (tempStorePath) => {
        await cp(nodeModulesDirPath, tempStorePath, {
            recursive: true,
            verbatimSymlinks: true,
            filter(sourcePath) {
                const name = basename(sourcePath);
                return (
                    !packageDirPaths.includes(sourcePath) &&
                    (!name.startsWith('.') || npmDotEntryNames.includes(name))
                );
            },
        });
        const {hash} = await hashPackage(tempStorePath);
        await renameUnlessPresent({
            sourcePath: tempStorePath,
            destinationPath: join(storeDirPath, hash),
        });
        return hash;
    });
}

/**
 * Replaces every `node_modules` directory (the root's and each workspace's) with clones from the
 * store, as recorded by the last {@link nodeModulesLink} run on a checkout with the same
 * `package-lock.json` contents. Use it instead of `npm ci` in a new checkout.
 *
 * Only `node_modules` is restored: install scripts that write elsewhere (like a root `prepare`
 * script) don't run.
 *
 * Rejects without changing anything when the root has no `package-lock.json` or the store has no
 * complete snapshot for it. Resolves to the populated `node_modules` directory paths.
 *
 * @category Main
 */
export async function populateNodeModules({
    rootDirPath,
    storeDirPath = defaultStoreDirPath,
    linkMethod,
}: Readonly<Pick<NodeModulesLinkParams, 'rootDirPath' | 'storeDirPath' | 'linkMethod'>>) {
    const absoluteRootDirPath = resolve(rootDirPath);
    const {absoluteStoreDirPath, storeEntriesDirPath, tempDirPath} =
        await prepareStore(storeDirPath);
    const lockfileHash = await hashLockfile(absoluteRootDirPath);
    if (!lockfileHash) {
        throw new Error(`No package-lock.json in '${absoluteRootDirPath}'.`);
    }
    const lockfileSnapshotPath = getLockfileSnapshotPath({
        storeDirPath: absoluteStoreDirPath,
        lockfileHash,
    });
    const lockfileSnapshot = await catchMissingPath(async () => {
        return await readJsonWithShape(lockfileSnapshotPath, lockfileSnapshotShape);
    });
    const missingSnapshotError = new Error(
        `The store in '${absoluteStoreDirPath}' has no complete node_modules snapshot for this package-lock.json. Install it with npm and run nmlink once to record one.`,
    );
    if (!lockfileSnapshot) {
        throw missingSnapshotError;
    }
    const realRootDirPath = await realpath(absoluteRootDirPath);
    /**
     * Every path is checked before anything is replaced, since replacing deletes the old folder.
     * Real paths keep a symlink in the checkout (like a workspace folder) from leading outside it.
     */
    const confinements = await Promise.all(
        lockfileSnapshot.map(async ({nodeModulesPath, skeletonHash, packages}) => {
            const nodeModulesDirPath = join(absoluteRootDirPath, nodeModulesPath);
            return (
                basename(nodeModulesDirPath) === 'node_modules' &&
                isInside({
                    parentPath: realRootDirPath,
                    path: await realpathOfExisting(nodeModulesDirPath),
                }) &&
                getObjectTypedEntries(packages).every(
                    ([
                        relativePath,
                        {hash},
                    ]) => {
                        return (
                            packageHashPattern.test(hash) &&
                            isInside({
                                parentPath: nodeModulesDirPath,
                                path: join(nodeModulesDirPath, relativePath),
                            })
                        );
                    },
                ) &&
                packageHashPattern.test(skeletonHash)
            );
        }),
    );
    if (!confinements.every((isConfined) => isConfined)) {
        throw new Error(
            `The node_modules snapshot '${lockfileSnapshotPath}' points outside its checkout or store.`,
        );
    }
    const missingStoreHashes = await awaitedFilter(
        lockfileSnapshot.flatMap(({skeletonHash, packages}) => {
            return [
                skeletonHash,
                ...getObjectTypedValues(packages).map(({hash}) => hash),
            ];
        }),
        async (hash) => !(await pathExists(join(storeEntriesDirPath, hash))),
    );
    if (missingStoreHashes.length) {
        throw missingSnapshotError;
    }
    const resolvedLinkMethod = linkMethod ?? (await detectLinkMethod(storeEntriesDirPath));

    return await awaitedBlockingMap(
        lockfileSnapshot,
        async ({nodeModulesPath, skeletonHash, packages}) => {
            const nodeModulesDirPath = join(absoluteRootDirPath, nodeModulesPath);
            /** Gives {@link replaceFolder} a folder to replace in a fresh checkout. */
            await mkdir(nodeModulesDirPath, {
                recursive: true,
            });
            await replaceFolder({
                folderPath: nodeModulesDirPath,
                tempDirPath,
                async writeReplacement(tempPath) {
                    await cp(join(storeEntriesDirPath, skeletonHash), tempPath, {
                        recursive: true,
                        verbatimSymlinks: true,
                    });
                    const states = await mapInBatches(
                        getObjectTypedEntries(packages),
                        packageBatchSize,
                        async ([
                            relativePath,
                            {hash, isExcluded},
                        ]) => {
                            const packageDirPath = join(tempPath, relativePath);
                            await cloneFolder({
                                sourcePath: join(storeEntriesDirPath, hash),
                                destinationPath: packageDirPath,
                                linkMethod: getPackageLinkMethod({
                                    linkMethod: resolvedLinkMethod,
                                    isExcluded,
                                }),
                            });
                            if (isExcluded) {
                                return undefined;
                            }
                            const {ino, birthtimeMs} = await lstat(packageDirPath);
                            return {
                                key: relativePath,
                                value: {
                                    inode: ino,
                                    birthtimeMs,
                                    hash,
                                },
                            };
                        },
                    );
                    await writeState(
                        tempPath,
                        arrayToObject(states, (state) => state, {
                            useRequired: true,
                        }),
                    );
                },
            });
            return nodeModulesDirPath;
        },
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

async function writeState(
    nodeModulesDirPath: string,
    states: Readonly<typeof stateShape.runtimeType>,
) {
    await writeFile(join(nodeModulesDirPath, stateFileName), JSON.stringify(states));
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
    tempDirPath,
    previousState,
    linkMethod,
    isExcluded,
}: Readonly<{
    packageDirPath: string;
    storeDirPath: string;
    tempDirPath: string;
    linkMethod: LinkMethod;
    previousState: Readonly<PackageState> | undefined;
    /** Stores the folder as an editable copy and leaves the folder itself alone. */
    isExcluded: boolean;
}>) {
    const {ino, birthtimeMs} = await lstat(packageDirPath);
    /**
     * The store entry is checked too, so a deleted store gets rebuilt by the next run. An excluded
     * package may have been edited in place since.
     */
    if (
        !isExcluded &&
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
              tempDirPath,
              snapshot,
              hashedFolder: {
                  inode: ino,
                  birthtimeMs,
              },
              linkMethod: getPackageLinkMethod({
                  linkMethod,
                  isExcluded,
              }),
          });

    if (isExcluded) {
        /* c8 ignore next 2: only reachable when another process writes to the package mid-run */
        return storeResult?.outcome === PackageOutcome.Skipped
            ? skippedResult
            : {
                  outcome: PackageOutcome.Excluded,
                  state: {
                      inode: ino,
                      birthtimeMs,
                      hash: snapshot.hash,
                  },
              };
    }

    return (
        storeResult ??
        (await replaceWithClone({
            packageDirPath,
            storePackagePath,
            tempDirPath,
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
    tempDirPath,
    snapshot,
    hashedFolder,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    storeDirPath: string;
    tempDirPath: string;
    snapshot: Readonly<PackageSnapshot>;
    /** The folder that was hashed. */
    hashedFolder: Readonly<Omit<PackageState, 'hash'>>;
    linkMethod: LinkMethod;
}>) {
    return await withTempStorePath(tempDirPath, async (tempStorePath) => {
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
    });
}

/** Calls `callback` with an unused path in the store, then removes whatever it left there. */
async function withTempStorePath<Result>(
    tempDirPath: string,
    callback: (tempStorePath: string) => Promise<Result>,
) {
    const tempStorePath = join(tempDirPath, randomUUID());
    try {
        return await callback(tempStorePath);
    } finally {
        await removeFolder(tempStorePath);
    }
}

function getPackageLinkMethod({
    linkMethod,
    isExcluded,
}: Readonly<{linkMethod: LinkMethod; isExcluded: boolean}>) {
    return isExcluded ? editableLinkMethods[linkMethod] : linkMethod;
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
    tempDirPath,
    hashedInode,
    hash,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    storePackagePath: string;
    tempDirPath: string;
    /** The inode of the folder that was hashed. */
    hashedInode: number;
    hash: string;
    linkMethod: LinkMethod;
}>) {
    const clonedFolder = await replaceFolder({
        folderPath: packageDirPath,
        tempDirPath,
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
    tempDirPath,
    expectedInode,
    writeReplacement,
}: Readonly<
    {
        folderPath: string;
        /** The store's folder for folders still being written. */
        tempDirPath: string;
        writeReplacement: (tempPath: string) => Promise<Result>;
    } & PartialWithUndefined<{
        expectedInode: number;
    }>
>) {
    return await withTempStorePath(tempDirPath, async (workDirPath) => {
        const newPath = join(workDirPath, 'new');
        const oldPath = join(workDirPath, 'old');
        await mkdir(workDirPath);
        const result = await writeReplacement(newPath);
        try {
            /**
             * A folder can't be renamed over a non-empty folder, so the original is moved aside
             * first.
             */
            await rename(folderPath, oldPath);
            /* c8 ignore start: tests can't reach a second volume */
        } catch (error) {
            if (hasErrorCode(error, 'EXDEV')) {
                throw new Error(
                    `Failed to move '${folderPath}' into the store. The store must be on the same volume as every node_modules directory: pass the same --store or --config as your runs.`,
                    {
                        cause: error,
                    },
                );
            }
            throw error;
        }
        /* c8 ignore stop */
        /* c8 ignore start: only reachable when another process replaces the folder mid-run */
        if (expectedInode != undefined && (await lstat(oldPath)).ino !== expectedInode) {
            /** Npm installs replace whole package folders, so this keeps a newer install's folder. */
            await rename(oldPath, folderPath);
            return undefined;
        }
        /* c8 ignore stop */
        try {
            await rename(newPath, folderPath);
            /* c8 ignore start: only reachable when another process recreates the folder between renames */
        } catch (error) {
            await rename(oldPath, folderPath);
            throw error;
        }
        /* c8 ignore stop */

        return result;
    });
}

/**
 * Replaces each package folder with its own copy of its files, undoing {@link nodeModulesLink} so
 * the folder can be edited in place (like by `patch-package`) without changing the store or other
 * checkouts. Each package is unlinked in every `node_modules` directory (the root's and each
 * workspace's) that has it, and rejects if none do. The next {@link nodeModulesLink} run links it
 * again unless it's excluded with `excludedPackageNames`.
 *
 * The new copies are written in the store first, so the store must be on the same volume, like for
 * {@link nodeModulesLink}.
 *
 * @category Main
 */
export async function unlinkPackages({
    rootDirPath,
    storeDirPath = defaultStoreDirPath,
    packageNames,
}: Readonly<
    Pick<NodeModulesLinkParams, 'storeDirPath'> & {
        /** The same directory passed to {@link nodeModulesLink}. */
        rootDirPath: string;
        /**
         * Package names (like `lodash` or `@types/node`), or paths within a `node_modules`
         * directory for nested packages (like `eslint/node_modules/ajv`).
         */
        packageNames: ReadonlyArray<string>;
    }
>) {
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
    const {tempDirPath} = await prepareStore(storeDirPath);

    await Promise.all(
        packageDirPaths.map(async (packageDirPath) => {
            await replaceFolder({
                folderPath: packageDirPath,
                tempDirPath,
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

/** Whether `path` is within `parentPath`, and not `parentPath` itself. */
function isInside({parentPath, path}: Readonly<{parentPath: string; path: string}>) {
    const relativePath = relative(parentPath, path);
    return !!relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath);
}

/**
 * Same as `realpath`, but resolves a path that doesn't exist yet through its deepest existing
 * ancestor.
 */
// The explicit return type is required because this function is recursive.
async function realpathOfExisting(path: string): Promise<string> {
    return (
        (await catchMissingPath(async () => await realpath(path))) ??
        join(await realpathOfExisting(dirname(path)), basename(path))
    );
}

async function removeFolder(path: string) {
    await rm(path, {
        force: true,
        recursive: true,
        maxRetries: 3,
    });
}

async function pathExists(path: string) {
    return !!(await catchMissingPath(async () => await lstat(path)));
}
