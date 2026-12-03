import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {cp, mkdir, mkdtemp, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {notCommittedDirPath} from '../file-paths.mock.js';
import {LinkMethod, linkFolder} from './link-folder.js';
import {hashPackage, isUnchangedSince} from './package-snapshot.js';

const copyFolderByMethod: Record<
    LinkMethod,
    (paths: Readonly<{sourcePath: string; destinationPath: string}>) => Promise<void>
> = {
    /**
     * {@link isUnchangedSince} only reads a clone's paths, so a plain copy stands in for a clone on
     * volumes that can't clone.
     */
    async [LinkMethod.Clone]({sourcePath, destinationPath}) {
        await cp(sourcePath, destinationPath, {
            recursive: true,
            verbatimSymlinks: true,
        });
    },
    async [LinkMethod.Hardlink](paths) {
        await linkFolder({
            ...paths,
            linkMethod: LinkMethod.Hardlink,
        });
    },
    async [LinkMethod.Copy](paths) {
        await linkFolder({
            ...paths,
            linkMethod: LinkMethod.Copy,
        });
    },
};

async function withPackageClone(
    linkMethod: LinkMethod,
    callback: (
        paths: Readonly<{
            packageDirPath: string;
            clonePath: string;
            linkMethod: LinkMethod;
        }>,
        snapshot: Awaited<ReturnType<typeof hashPackage>>,
    ) => Promise<void>,
) {
    await mkdir(notCommittedDirPath, {
        recursive: true,
    });
    const testDirPath = await mkdtemp(join(notCommittedDirPath, 'package-snapshot-test-'));
    const packageDirPath = join(testDirPath, 'package');
    const clonePath = join(testDirPath, 'clone');

    try {
        await mkdir(join(packageDirPath, 'lib'), {
            recursive: true,
        });
        await writeFile(join(packageDirPath, 'index.js'), 'index');
        await writeFile(join(packageDirPath, 'lib', 'util.js'), 'util');
        await symlink('index.js', join(packageDirPath, 'alias.js'));

        const snapshot = await hashPackage(packageDirPath);
        await copyFolderByMethod[linkMethod]({
            sourcePath: packageDirPath,
            destinationPath: clonePath,
        });
        await callback(
            {
                packageDirPath,
                clonePath,
                linkMethod,
            },
            snapshot,
        );
    } finally {
        await rm(testDirPath, {
            force: true,
            recursive: true,
        });
    }
}

describe(hashPackage.name, () => {
    it('gives a clone the same hash as its original', async () => {
        await withPackageClone(LinkMethod.Clone, async ({clonePath}, snapshot) => {
            assert.strictEquals((await hashPackage(clonePath)).hash, snapshot.hash);
        });
    });
});

describe(isUnchangedSince.name, () => {
    it('accepts a clone of an untouched folder', async () => {
        await withPackageClone(LinkMethod.Clone, async (paths, snapshot) => {
            assert.isTrue(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('rejects a folder with a file written after hashing', async () => {
        await withPackageClone(LinkMethod.Clone, async (paths, snapshot) => {
            await writeFile(join(paths.packageDirPath, 'lib', 'util.js'), 'util');

            assert.isFalse(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('rejects a folder with a file replaced after hashing', async () => {
        await withPackageClone(LinkMethod.Clone, async (paths, snapshot) => {
            const replacementPath = join(paths.packageDirPath, 'replacement.tmp');
            await writeFile(replacementPath, 'index');
            await rename(replacementPath, join(paths.packageDirPath, 'index.js'));

            assert.isFalse(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('rejects a folder with a file removed after hashing', async () => {
        await withPackageClone(LinkMethod.Clone, async (paths, snapshot) => {
            await rm(join(paths.packageDirPath, 'alias.js'));

            assert.isFalse(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('rejects a clone with a file the hash never saw', async () => {
        await withPackageClone(LinkMethod.Clone, async (paths, snapshot) => {
            await writeFile(join(paths.clonePath, 'lib', 'extra.js'), 'extra');

            assert.isFalse(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('accepts a hardlinked copy of an untouched folder', async () => {
        await withPackageClone(LinkMethod.Hardlink, async (paths, snapshot) => {
            assert.isTrue(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });

    it('rejects a hardlinked copy of a folder with a file replaced after hashing', async () => {
        await withPackageClone(LinkMethod.Hardlink, async (paths, snapshot) => {
            const replacementPath = join(paths.packageDirPath, 'replacement.tmp');
            await writeFile(replacementPath, 'index');
            await rename(replacementPath, join(paths.packageDirPath, 'index.js'));

            assert.isFalse(
                await isUnchangedSince({
                    ...paths,
                    snapshot,
                }),
            );
        });
    });
});
