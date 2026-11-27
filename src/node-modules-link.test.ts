import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    chmod,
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
import {join} from 'node:path';
import {notCommittedDirPath} from './file-paths.mock.js';
import {nodeModulesLink, PackageOutcome, unlinkPackages} from './node-modules-link.js';
import {LinkMethod} from './util/link-folder.js';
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
            });
            assert.deepEquals(await nodeModulesLink(runParams), {
                [PackageOutcome.Stored]: 0,
                [PackageOutcome.Cloned]: 0,
                [PackageOutcome.Unchanged]: 6,
                [PackageOutcome.Skipped]: 0,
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
                },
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
                },
            );
            assert.isLengthExactly(await readdir(storeDirPath), 4);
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
            const storeEntryNames = await readdir(storeDirPath);

            assert.deepEquals(
                await Promise.all(
                    storeEntryNames.map(async (entryName) => {
                        return (await hashPackage(join(storeDirPath, entryName))).hash;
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
                },
            );
            assert.isLengthExactly(await readdir(storeDirPath), 3);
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
                },
            );
        });
    });

    itWithPermissions('explains a store that clones cannot be written to', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
            await mkdir(storeDirPath, {
                mode: 0o555,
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
                await chmod(storeDirPath, 0o755);
            }
        });
    });

    itWithPermissions('skips package folders that cannot be read', async () => {
        await withTestDirs(async ({rootDirPath, nodeModulesDirPaths, storeDirPath}) => {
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
                },
            );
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
