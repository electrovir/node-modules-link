import {assert} from '@augment-vir/assert';
import {
    awaitedForEach,
    getObjectTypedEntries,
    type PartialWithUndefined,
    removeDuplicates,
} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    chmod,
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {notCommittedDirPath} from './file-paths.mock.js';
import {
    nodeModulesLink,
    PackageOutcome,
    populateNodeModules,
    unlinkPackages,
} from './node-modules-link.js';
import {detectLinkMethod, LinkMethod} from './util/link-folder.js';
import {hashPackage} from './util/package-snapshot.js';

const sharedPackages = {
    shared: 'module.exports = "shared";\n',
    '@scope/shared': 'module.exports = "scoped";\n',
    'with-nested': 'module.exports = "with nested";\n',
};

async function withTestDirs(
    callback: (paths: {
        rootDirPath: string;
        /** The root's `node_modules` directory, then its workspace's. */
        nodeModulesDirPaths: [
            string,
            string,
        ];
        storeDirPath: string;
    }) => Promise<void>,
) {
    await mkdir(notCommittedDirPath, {
        recursive: true,
    });
    const testDirPath = await mkdtemp(join(notCommittedDirPath, 'node-modules-link-test-'));
    const rootDirPath = join(testDirPath, 'root');
    const nodeModulesDirPaths: [
        string,
        string,
    ] = [
        join(rootDirPath, 'node_modules'),
        join(rootDirPath, 'packages', 'second', 'node_modules'),
    ];

    try {
        await mkdir(join(rootDirPath, 'packages', 'without-node-modules'), {
            recursive: true,
        });
        await Promise.all([
            writeFile(
                join(rootDirPath, 'package.json'),
                JSON.stringify({
                    workspaces: [
                        'packages/*',
                    ],
                }),
            ),
            writeFile(
                join(rootDirPath, 'packages', 'without-node-modules', 'package.json'),
                JSON.stringify({
                    name: 'without-node-modules',
                }),
            ),
        ]);
        await Promise.all(
            nodeModulesDirPaths.map(async (dirPath) => {
                await Promise.all(
                    getObjectTypedEntries(sharedPackages).map(
                        async ([
                            packageName,
                            contents,
                        ]) => {
                            await mkdir(join(dirPath, packageName), {
                                recursive: true,
                            });
                            await writeFile(join(dirPath, packageName, 'index.js'), contents);
                        },
                    ),
                );
                await mkdir(join(dirPath, 'with-nested', 'node_modules', 'inner'), {
                    recursive: true,
                });
                await writeFile(
                    join(dirPath, 'with-nested', 'node_modules', 'inner', 'index.js'),
                    'inner',
                );
                await symlink('index.js', join(dirPath, 'shared', 'alias.js'));
                await mkdir(join(dirPath, '.bin'));
            }),
        );
        await writeFile(
            join(rootDirPath, 'packages', 'second', 'package.json'),
            JSON.stringify({
                name: 'second',
            }),
        );
        /** The links an npm install makes, which is how npm finds installed workspaces. */
        await Promise.all(
            [
                'second',
                'without-node-modules',
            ].map(async (workspaceName) => {
                await symlink(
                    join('..', 'packages', workspaceName),
                    join(rootDirPath, 'node_modules', workspaceName),
                );
            }),
        );

        await callback({
            rootDirPath,
            nodeModulesDirPaths,
            storeDirPath: join(testDirPath, 'store'),
        });
    } finally {
        await rm(testDirPath, {
            force: true,
            recursive: true,
        });
    }
}

const lockfilePackages = {
    '': {},
    'node_modules/shared': {
        version: '1.0.0',
    },
};

/**
 * Writes a `package-lock.json` and npm's record of what it installed
 * (`node_modules/.package-lock.json`), which match unless `installedPackages` is given.
 */
async function writeLockAndInstallRecord({
    rootDirPath,
    lockfileVersion = 3,
    installedPackages = {
        'node_modules/shared': lockfilePackages['node_modules/shared'],
    },
}: Readonly<{
    rootDirPath: string;
    lockfileVersion?: number | undefined;
    installedPackages?: Readonly<Record<string, unknown>> | undefined;
}>) {
    await Promise.all([
        writeFile(
            join(rootDirPath, 'package-lock.json'),
            JSON.stringify({
                lockfileVersion,
                packages: {
                    ...lockfilePackages,
                    /** Npm skips optional packages for other platforms. */
                    'node_modules/other-platform': {
                        version: '1.0.0',
                        optional: true,
                    },
                },
            }),
        ),
        writeFile(
            join(rootDirPath, 'node_modules', '.package-lock.json'),
            JSON.stringify({
                packages: installedPackages,
            }),
        ),
    ]);
}

async function readLockfileSnapshotNames(storeDirPath: string) {
    try {
        return await readdir(join(storeDirPath, 'lockfile-snapshots'));
    } catch {
        return [];
    }
}

/** Windows ignores the permissions these tests rely on to make reads and writes fail. */
const itWithPermissions = process.platform === 'win32' ? it.skip : it;

describe(nodeModulesLink.name, () => {
    it('stores the first copy of each package folder and clones the rest', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const [
                firstDirPath,
                secondDirPath,
            ] = nodeModulesDirPaths;
            await mkdir(join(firstDirPath, 'unique'));
            await writeFile(join(firstDirPath, 'unique', 'index.js'), 'unique');
            await symlink(join(secondDirPath, 'shared'), join(firstDirPath, 'linked-package'));

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 4,
                    [PackageOutcome.Cloned]: 3,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            assert.deepEquals(
                await Promise.all([
                    readFile(join(secondDirPath, '@scope', 'shared', 'index.js'), 'utf8'),
                    readFile(
                        join(secondDirPath, 'with-nested', 'node_modules', 'inner', 'index.js'),
                        'utf8',
                    ),
                    readlink(join(secondDirPath, 'shared', 'alias.js')),
                ]),
                [
                    sharedPackages['@scope/shared'],
                    'inner',
                    'index.js',
                ],
            );
            assert.isTrue((await lstat(join(firstDirPath, 'linked-package'))).isSymbolicLink());
            /** No temporary or moved-aside folders are left behind. */
            assert.deepEquals((await readdir(secondDirPath)).toSorted(), [
                '.bin',
                '.node-modules-link.json',
                '@scope',
                'shared',
                'with-nested',
            ]);
        });
    });

    it('falls back to hardlinks', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const [
                firstDirPath,
                secondDirPath,
            ] = nodeModulesDirPaths;
            const runParams = {
                rootDirPath,
                storeDirPath,
                linkMethod: LinkMethod.Hardlink,
            };

            assert.deepEquals(await nodeModulesLink(runParams), {
                [PackageOutcome.Stored]: 3,
                [PackageOutcome.Cloned]: 3,
                [PackageOutcome.Unchanged]: 0,
                [PackageOutcome.Skipped]: 0,
                [PackageOutcome.Excluded]: 0,
            });
            assert.deepEquals(await nodeModulesLink(runParams), {
                [PackageOutcome.Stored]: 0,
                [PackageOutcome.Cloned]: 0,
                [PackageOutcome.Unchanged]: 6,
                [PackageOutcome.Skipped]: 0,
                [PackageOutcome.Excluded]: 0,
            });
            assert.strictEquals(
                (await lstat(join(secondDirPath, 'shared', 'index.js'))).ino,
                (await lstat(join(firstDirPath, 'shared', 'index.js'))).ino,
            );
            assert.strictEquals(
                await readlink(join(secondDirPath, 'shared', 'alias.js')),
                'index.js',
            );
        });
    });

    it('leaves excluded packages alone', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                    excludedPackageNames: [
                        'shared',
                        '@scope/shared',
                    ],
                }),
                {
                    [PackageOutcome.Stored]: 1,
                    [PackageOutcome.Cloned]: 1,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 4,
                },
            );
        });
    });

    it('records packages excluded after an earlier run as excluded', async () => {
        await withTestDirs(async ({rootDirPath, storeDirPath}) => {
            await writeLockAndInstallRecord({
                rootDirPath,
            });
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                    excludedPackageNames: [
                        'shared',
                    ],
                }),
                {
                    [PackageOutcome.Stored]: 0,
                    [PackageOutcome.Cloned]: 0,
                    [PackageOutcome.Unchanged]: 4,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 2,
                },
            );
            const [snapshotName] = await readLockfileSnapshotNames(storeDirPath);
            assert.isDefined(snapshotName);
            const lockfileSnapshot: ReadonlyArray<{
                packages: Record<string, {isExcluded: boolean}>;
            }> = JSON.parse(
                await readFile(join(storeDirPath, 'lockfile-snapshots', snapshotName), 'utf8'),
            );
            assert.deepEquals(
                lockfileSnapshot.map(({packages}) => packages.shared?.isExcluded),
                [
                    true,
                    true,
                ],
            );
        });
    });

    it('unlinks packages back to their own files', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const [
                firstDirPath,
                secondDirPath,
            ] = nodeModulesDirPaths;
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
                linkMethod: LinkMethod.Hardlink,
            });

            const unlinkedFilePaths = [
                join('shared', 'index.js'),
                join('@scope', 'shared', 'index.js'),
                join('with-nested', 'node_modules', 'inner', 'index.js'),
            ];
            const linkedInode = (await lstat(join(firstDirPath, 'shared', 'index.js'))).ino;
            await unlinkPackages({
                rootDirPath,
                storeDirPath,
                packageNames: [
                    'shared',
                    '@scope/shared',
                    'with-nested/node_modules/inner',
                ],
            });
            await Promise.all(
                unlinkedFilePaths.map(async (filePath) => {
                    await writeFile(join(secondDirPath, filePath), 'patched');
                }),
            );

            assert.deepEquals(
                await Promise.all([
                    Promise.all(
                        unlinkedFilePaths.map(async (filePath) => {
                            return await readFile(join(firstDirPath, filePath), 'utf8');
                        }),
                    ),
                    readlink(join(secondDirPath, 'shared', 'alias.js')),
                    readdir(secondDirPath),
                ]),
                [
                    [
                        sharedPackages.shared,
                        sharedPackages['@scope/shared'],
                        'inner',
                    ],
                    'index.js',
                    [
                        '.bin',
                        '.node-modules-link.json',
                        '@scope',
                        'shared',
                        'with-nested',
                    ],
                ],
            );
            /** The root's copy was unlinked too, not only the workspace's. */
            assert.notStrictEquals(
                (await lstat(join(firstDirPath, 'shared', 'index.js'))).ino,
                linkedInode,
            );
        });
    });

    it('rejects unlinking a package that is not installed', async () => {
        await withTestDirs(async ({rootDirPath}) => {
            await assert.throws(
                unlinkPackages({
                    rootDirPath,
                    packageNames: [
                        'not-installed',
                    ],
                }),
                {
                    matchMessage: 'not-installed',
                },
            );
        });
    });

    it('keeps package folders separate when anything in them differs', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const [
                firstDirPath,
                secondDirPath,
            ] = nodeModulesDirPaths;
            await Promise.all(
                nodeModulesDirPaths.map(async (dirPath) => {
                    await mkdir(join(dirPath, 'with-link'));
                    await symlink(
                        dirPath === firstDirPath ? 'first.js' : 'second.js',
                        join(dirPath, 'with-link', 'target.js'),
                    );
                }),
            );
            const originalMode =
                (await lstat(join(firstDirPath, '@scope', 'shared', 'index.js'))).mode & 0o777;
            await writeFile(join(secondDirPath, 'shared', 'index.js'), 'changed');
            /** Read-only is the only permission change Windows supports. */
            await chmod(join(secondDirPath, '@scope', 'shared', 'index.js'), 0o444);
            await writeFile(
                join(secondDirPath, 'with-nested', 'node_modules', 'inner', 'index.js'),
                'changed',
            );

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 8,
                    [PackageOutcome.Cloned]: 0,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            assert.deepEquals(
                await Promise.all(
                    nodeModulesDirPaths.map(async (dirPath) => {
                        return [
                            await readFile(join(dirPath, 'shared', 'index.js'), 'utf8'),
                            (await lstat(join(dirPath, '@scope', 'shared', 'index.js'))).mode &
                                0o777,
                            await readFile(
                                join(dirPath, 'with-nested', 'node_modules', 'inner', 'index.js'),
                                'utf8',
                            ),
                            await readlink(join(dirPath, 'with-link', 'target.js')),
                        ];
                    }),
                ),
                [
                    [
                        sharedPackages.shared,
                        originalMode,
                        'inner',
                        'first.js',
                    ],
                    [
                        'changed',
                        0o444,
                        'changed',
                        'second.js',
                    ],
                ],
            );
        });
    });

    it('stores one copy of identical package folders within one directory', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await Promise.all(
                [
                    'copy-a',
                    'copy-b',
                ].map(async (packageName) => {
                    await mkdir(join(nodeModulesDirPaths[0], packageName));
                    await writeFile(join(nodeModulesDirPaths[0], packageName, 'index.js'), 'copy');
                }),
            );
            await rm(nodeModulesDirPaths[1], {
                recursive: true,
            });

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 4,
                    [PackageOutcome.Cloned]: 1,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            assert.isLengthExactly(await readdir(join(storeDirPath, 'store')), 4);
            assert.strictEquals(
                await readFile(join(nodeModulesDirPaths[0], 'copy-b', 'index.js'), 'utf8'),
                'copy',
            );
        });
    });

    it('skips package folders an earlier run already handled', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            await rm(join(nodeModulesDirPaths[1], 'shared'), {
                recursive: true,
            });
            await mkdir(join(nodeModulesDirPaths[1], 'shared'));
            await writeFile(
                join(nodeModulesDirPaths[1], 'shared', 'index.js'),
                sharedPackages.shared,
            );
            await symlink('index.js', join(nodeModulesDirPaths[1], 'shared', 'alias.js'));

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 0,
                    [PackageOutcome.Cloned]: 1,
                    [PackageOutcome.Unchanged]: 5,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
        });
    });

    it('rereads a package folder that reuses an earlier folder inode', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            const stateFilePath = join(nodeModulesDirPaths[0], '.node-modules-link.json');
            const state = JSON.parse(await readFile(stateFilePath, 'utf8'));
            /** Stands in for a new folder that got the inode of the one it replaced. */
            state.shared.birthtimeMs -= 1000;
            await writeFile(stateFilePath, JSON.stringify(state));

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 0,
                    [PackageOutcome.Cloned]: 1,
                    [PackageOutcome.Unchanged]: 5,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
        });
    });

    it('names each store entry after its contents', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            const storeEntryNames = await readdir(join(storeDirPath, 'store'));

            assert.deepEquals(
                await Promise.all(
                    storeEntryNames.map(async (entryName) => {
                        return (await hashPackage(join(storeDirPath, 'store', entryName))).hash;
                    }),
                ),
                storeEntryNames,
            );
        });
    });

    it('rebuilds a deleted store on the next run', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            await rm(storeDirPath, {
                recursive: true,
            });

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 3,
                    [PackageOutcome.Cloned]: 0,
                    [PackageOutcome.Unchanged]: 3,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            assert.isLengthExactly(await readdir(join(storeDirPath, 'store')), 3);
        });
    });

    it('moves store entries in from the flat store layout of earlier versions', async () => {
        await withTestDirs(async ({rootDirPath, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            const storeEntryNames = await readdir(join(storeDirPath, 'store'));
            await awaitedForEach(storeEntryNames, async (entryName) => {
                await cp(join(storeDirPath, 'store', entryName), join(storeDirPath, entryName), {
                    recursive: true,
                });
            });
            /** One entry exists in both places, like after an interrupted move. */
            await awaitedForEach(storeEntryNames.slice(1), async (entryName) => {
                await rm(join(storeDirPath, 'store', entryName), {
                    recursive: true,
                });
            });

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 0,
                    [PackageOutcome.Cloned]: 0,
                    [PackageOutcome.Unchanged]: 6,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            assert.deepEquals((await readdir(storeDirPath)).toSorted(), [
                'store',
                'tmp',
            ]);
            assert.deepEquals(
                (await readdir(join(storeDirPath, 'store'))).toSorted(),
                storeEntryNames.toSorted(),
            );
        });
    });

    it('rereads every package folder when the state file is unusable', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            await writeFile(join(nodeModulesDirPaths[0], '.node-modules-link.json'), '{');
            await writeFile(join(nodeModulesDirPaths[1], '.node-modules-link.json'), '5');

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 0,
                    [PackageOutcome.Cloned]: 6,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 0,
                    [PackageOutcome.Excluded]: 0,
                },
            );
        });
    });

    itWithPermissions('explains a store that clones cannot be written to', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const storeFolderPaths = [
                join(storeDirPath, 'store'),
                join(storeDirPath, 'tmp'),
            ];
            await awaitedForEach(storeFolderPaths, async (folderPath) => {
                await mkdir(folderPath, {
                    recursive: true,
                });
                await chmod(folderPath, 0o555);
            });
            try {
                await assert.throws(
                    nodeModulesLink({
                        rootDirPath,
                        storeDirPath,
                        linkMethod: LinkMethod.Hardlink,
                    }),
                    {
                        matchMessage: 'on the same volume',
                    },
                );
            } finally {
                await awaitedForEach(storeFolderPaths, async (folderPath) => {
                    await chmod(folderPath, 0o755);
                });
            }
        });
    });

    itWithPermissions('skips package folders that cannot be read', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await writeLockAndInstallRecord({
                rootDirPath,
            });
            await chmod(join(nodeModulesDirPaths[0], 'shared', 'index.js'), 0o000);

            assert.deepEquals(
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    [PackageOutcome.Stored]: 3,
                    [PackageOutcome.Cloned]: 2,
                    [PackageOutcome.Unchanged]: 0,
                    [PackageOutcome.Skipped]: 1,
                    [PackageOutcome.Excluded]: 0,
                },
            );
            /** Populating from it would leave the skipped package out. */
            assert.isLengthExactly(await readLockfileSnapshotNames(storeDirPath), 0);
        });
    });

    (
        [
            {
                description: 'a package version npm did not install',
                installedPackages: {
                    'node_modules/shared': {
                        version: '2.0.0',
                    },
                },
            },
            {
                description: 'a package npm installed that the lockfile lacks',
                installedPackages: {
                    'node_modules/shared': lockfilePackages['node_modules/shared'],
                    'node_modules/extra': {
                        version: '1.0.0',
                    },
                },
            },
            {
                description: 'a package the lockfile has that npm did not install',
                installedPackages: {},
            },
            {
                description: 'a record of the install that cannot be read',
                installedPackages: {
                    'node_modules/shared': 'not a package',
                },
            },
        ] as const
    ).forEach(({description, installedPackages}) => {
        it(`records nothing for populate when node_modules has ${description}`, async () => {
            await withTestDirs(async ({rootDirPath, storeDirPath}) => {
                await writeLockAndInstallRecord({
                    rootDirPath,
                    installedPackages,
                });
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                });

                assert.isLengthExactly(await readLockfileSnapshotNames(storeDirPath), 0);
            });
        });
    });

    it('explains a failed npm workspace lookup', async () => {
        await withTestDirs(async ({rootDirPath, storeDirPath}) => {
            /** Npm fails on a workspace pattern that isn't a string. */
            await writeFile(
                join(rootDirPath, 'package.json'),
                JSON.stringify({
                    workspaces: [
                        5,
                    ],
                }),
            );

            await assert.throws(
                nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    matchMessage: 'Failed to list the npm workspaces',
                },
            );
        });
    });

    it('rejects a root without node_modules', async () => {
        await withTestDirs(async ({storeDirPath}) => {
            await assert.throws(
                nodeModulesLink({
                    rootDirPath: join(storeDirPath, 'does-not-exist'),
                    storeDirPath,
                }),
                {
                    matchMessage: 'Install its dependencies first.',
                },
            );
        });
    });
});

describe(populateNodeModules.name, () => {
    it('restores every node_modules directory from a run with the same lockfile', async () => {
        await mkdir(notCommittedDirPath, {
            recursive: true,
        });
        const linkMethods = removeDuplicates([
            LinkMethod.Hardlink,
            LinkMethod.Copy,
            await detectLinkMethod(notCommittedDirPath),
        ]);

        await awaitedForEach(linkMethods, async (linkMethod) => {
            await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
                const [
                    firstDirPath,
                    secondDirPath,
                ] = nodeModulesDirPaths;
                const runParams = {
                    rootDirPath,
                    storeDirPath,
                    linkMethod,
                    excludedPackageNames: [
                        '@scope/shared',
                    ],
                };
                await writeLockAndInstallRecord({
                    rootDirPath,
                });
                await symlink(
                    join('..', 'shared', 'index.js'),
                    join(firstDirPath, '.bin', 'shared'),
                );
                await mkdir(join(firstDirPath, '.cache'));
                await nodeModulesLink(runParams);
                /** Like `patch-package` does, after an earlier run already stored the package. */
                await writeFile(join(secondDirPath, '@scope', 'shared', 'index.js'), 'patched');
                await nodeModulesLink(runParams);

                /** One directory is replaced, the other is missing like in a fresh checkout. */
                await writeFile(join(firstDirPath, 'stale.js'), 'stale');
                await rm(secondDirPath, {
                    recursive: true,
                });
                assert.deepEquals(await populateNodeModules(runParams), nodeModulesDirPaths);

                assert.deepEquals(
                    await Promise.all([
                        readdir(firstDirPath),
                        readdir(secondDirPath),
                        readlink(join(firstDirPath, '.bin', 'shared')),
                        readFile(
                            join(secondDirPath, 'with-nested', 'node_modules', 'inner', 'index.js'),
                            'utf8',
                        ),
                        readFile(join(secondDirPath, '@scope', 'shared', 'index.js'), 'utf8'),
                    ]),
                    [
                        [
                            '.bin',
                            '.node-modules-link.json',
                            '.package-lock.json',
                            '@scope',
                            'second',
                            'shared',
                            'with-nested',
                            'without-node-modules',
                        ],
                        [
                            '.bin',
                            '.node-modules-link.json',
                            '@scope',
                            'shared',
                            'with-nested',
                        ],
                        join('..', 'shared', 'index.js'),
                        'inner',
                        'patched',
                    ],
                );

                async function readInodes(packageName: string) {
                    const packageDirPath = join(secondDirPath, packageName);
                    const {hash} = await hashPackage(packageDirPath);
                    return await Promise.all(
                        [
                            packageDirPath,
                            join(storeDirPath, 'store', hash),
                        ].map(async (dirPath) => (await lstat(join(dirPath, 'index.js'))).ino),
                    );
                }
                const [
                    linkedInodes,
                    excludedInodes,
                ] = await Promise.all([
                    readInodes('shared'),
                    readInodes(join('@scope', 'shared')),
                ]);
                assert.deepEquals(
                    {
                        isLinkedShared: linkedInodes[0] === linkedInodes[1],
                        isExcludedShared: excludedInodes[0] === excludedInodes[1],
                    },
                    {
                        isLinkedShared: linkMethod === LinkMethod.Hardlink,
                        /** Excluded packages get their own files, so they can be edited in place. */
                        isExcludedShared: false,
                    },
                    linkMethod,
                );

                /** The populated folders are recorded, so the next run doesn't read them again. */
                assert.deepEquals(
                    await nodeModulesLink(runParams),
                    {
                        [PackageOutcome.Stored]: 0,
                        [PackageOutcome.Cloned]: 0,
                        [PackageOutcome.Unchanged]: 4,
                        [PackageOutcome.Skipped]: 0,
                        [PackageOutcome.Excluded]: 2,
                    },
                    linkMethod,
                );
            });
        });
    });

    it('restores workspaces recorded through a symlinked root', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            const linkedRootDirPath = join(dirname(rootDirPath), 'linked-root');
            await symlink(rootDirPath, linkedRootDirPath);
            await writeLockAndInstallRecord({
                rootDirPath,
            });
            await nodeModulesLink({
                rootDirPath: linkedRootDirPath,
                storeDirPath,
            });

            assert.deepEquals(
                await populateNodeModules({
                    rootDirPath,
                    storeDirPath,
                }),
                nodeModulesDirPaths,
            );
        });
    });

    itWithPermissions(
        'keeps the leftovers of an interrupted swap out of the checkout',
        async () => {
            await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
                await writeLockAndInstallRecord({
                    rootDirPath,
                });
                await nodeModulesLink({
                    rootDirPath,
                    storeDirPath,
                });
                /** Deleting the replaced `node_modules` fails, leaving it behind like a crashed run. */
                const readOnlyDirPath = join(nodeModulesDirPaths[0], 'read-only');
                await mkdir(readOnlyDirPath);
                await writeFile(join(readOnlyDirPath, 'index.js'), '');
                await chmod(readOnlyDirPath, 0o555);
                const tempDirPath = join(storeDirPath, 'tmp');

                try {
                    await assert.throws(
                        populateNodeModules({
                            rootDirPath,
                            storeDirPath,
                        }),
                        {
                            matchMessage: 'read-only',
                        },
                    );

                    assert.deepEquals((await readdir(rootDirPath)).toSorted(), [
                        'node_modules',
                        'package-lock.json',
                        'package.json',
                        'packages',
                    ]);
                    assert.isLengthExactly(await readdir(tempDirPath), 1);
                } finally {
                    await Promise.all(
                        (await readdir(tempDirPath)).map(async (leftoverName) => {
                            await chmod(join(tempDirPath, leftoverName, 'old', 'read-only'), 0o755);
                        }),
                    );
                }
            });
        },
    );

    it('rejects a snapshot whose store entries were deleted', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await writeLockAndInstallRecord({
                rootDirPath,
            });
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            await rm(
                join(
                    storeDirPath,
                    'store',
                    (await hashPackage(join(nodeModulesDirPaths[0], 'shared'))).hash,
                ),
                {
                    recursive: true,
                },
            );

            await assert.throws(
                populateNodeModules({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    matchMessage: 'no complete node_modules snapshot',
                },
            );
            assert.isIn('shared', await readdir(nodeModulesDirPaths[0]));
        });
    });

    (
        [
            {
                description: 'a node_modules directory outside the checkout',
                nodeModulesPath: join('..', 'node_modules'),
            },
            {
                description: 'a node_modules directory behind a symlink out of the checkout',
                nodeModulesPath: join('linked', 'node_modules'),
            },
            {
                description: 'a directory not named node_modules',
                nodeModulesPath: 'src',
            },
            {
                description: 'a package outside its node_modules directory',
                packagePath: join('..', 'shared'),
            },
            {
                description: 'a store entry outside the store',
                hash: join('..', 'outside'),
            },
            {
                description: 'a skeleton outside the store',
                skeletonHash: join('..', 'lockfile-snapshots'),
            },
        ] as const
    ).forEach(
        ({
            description,
            nodeModulesPath = 'node_modules',
            packagePath = 'shared',
            hash = 'a'.repeat(64),
            skeletonHash = 'a'.repeat(64),
        }: Readonly<
            {
                description: string;
            } & PartialWithUndefined<{
                nodeModulesPath: string;
                packagePath: string;
                hash: string;
                skeletonHash: string;
            }>
        >) => {
            it(`rejects a snapshot with ${description}`, async () => {
                await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
                    await writeLockAndInstallRecord({
                        rootDirPath,
                    });
                    await nodeModulesLink({
                        rootDirPath,
                        storeDirPath,
                    });
                    const [snapshotName] = await readLockfileSnapshotNames(storeDirPath);
                    assert.isDefined(snapshotName);
                    const outsideFilePath = join(
                        rootDirPath,
                        '..',
                        'outside',
                        'node_modules',
                        'kept',
                    );
                    await mkdir(dirname(outsideFilePath), {
                        recursive: true,
                    });
                    await writeFile(outsideFilePath, '');
                    await symlink(join('..', 'outside'), join(rootDirPath, 'linked'));
                    await writeFile(
                        join(storeDirPath, 'lockfile-snapshots', snapshotName),
                        JSON.stringify([
                            {
                                nodeModulesPath,
                                skeletonHash,
                                packages: {
                                    [packagePath]: {
                                        hash,
                                        isExcluded: false,
                                    },
                                },
                            },
                        ]),
                    );

                    await assert.throws(
                        populateNodeModules({
                            rootDirPath,
                            storeDirPath,
                        }),
                        {
                            matchMessage: 'points outside its checkout or store',
                        },
                    );
                    assert.isIn('shared', await readdir(nodeModulesDirPaths[0]));
                    assert.isIn('kept', await readdir(dirname(outsideFilePath)));
                });
            });
        },
    );

    it('rejects a lockfile no run has recorded', async () => {
        await withTestDirs(async ({rootDirPath, storeDirPath}) => {
            await writeLockAndInstallRecord({
                rootDirPath,
            });
            await nodeModulesLink({
                rootDirPath,
                storeDirPath,
            });
            await writeLockAndInstallRecord({
                rootDirPath,
                lockfileVersion: 2,
            });

            await assert.throws(
                populateNodeModules({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    matchMessage: 'no complete node_modules snapshot',
                },
            );
        });
    });

    it('rejects a root without package-lock.json', async () => {
        await withTestDirs(async ({rootDirPath, storeDirPath}) => {
            await assert.throws(
                populateNodeModules({
                    rootDirPath,
                    storeDirPath,
                }),
                {
                    matchMessage: 'No package-lock.json',
                },
            );
        });
    });
});
