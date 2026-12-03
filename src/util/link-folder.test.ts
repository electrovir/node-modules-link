import {assert} from '@augment-vir/assert';
import {removeDuplicates} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {notCommittedDirPath} from '../file-paths.mock.js';
import {detectLinkMethod, linkFolder, LinkMethod} from './link-folder.js';
import {hashPackage} from './package-snapshot.js';

describe(linkFolder.name, () => {
    it('copies every path, permission, and symlink', async () => {
        await mkdir(notCommittedDirPath, {
            recursive: true,
        });
        const testDirPath = await mkdtemp(join(notCommittedDirPath, 'link-folder-test-'));
        const sourcePath = join(testDirPath, 'source');

        try {
            await mkdir(join(sourcePath, 'lib', 'nested'), {
                recursive: true,
            });
            await mkdir(join(sourcePath, 'empty'));
            await writeFile(join(sourcePath, 'index.js'), 'index');
            await writeFile(join(sourcePath, 'lib', 'nested', 'util.js'), 'util');
            await writeFile(join(sourcePath, 'cli.js'), 'cli');
            await chmod(join(sourcePath, 'cli.js'), 0o755);
            await symlink('../index.js', join(sourcePath, 'lib', 'alias.js'));
            const sourceHash = (await hashPackage(sourcePath)).hash;

            /** Hardlinks and copies work on any volume, clones only where the volume supports them. */
            const linkMethods = removeDuplicates([
                LinkMethod.Hardlink,
                LinkMethod.Copy,
                await detectLinkMethod(testDirPath),
            ]);
            const copyHashes = await Promise.all(
                linkMethods.map(async (linkMethod) => {
                    const destinationPath = join(testDirPath, linkMethod);
                    await linkFolder({
                        sourcePath,
                        destinationPath,
                        linkMethod,
                    });
                    return (await hashPackage(destinationPath)).hash;
                }),
            );

            assert.deepEquals(
                copyHashes,
                linkMethods.map(() => sourceHash),
            );
            assert.strictEquals(
                (await lstat(join(testDirPath, LinkMethod.Hardlink, 'index.js'))).ino,
                (await lstat(join(sourcePath, 'index.js'))).ino,
            );
            assert.notStrictEquals(
                (await lstat(join(testDirPath, LinkMethod.Copy, 'index.js'))).ino,
                (await lstat(join(sourcePath, 'index.js'))).ino,
            );
        } finally {
            await rm(testDirPath, {
                force: true,
                recursive: true,
            });
        }
    });
});
