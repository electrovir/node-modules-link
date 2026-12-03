// cspell:words apfs btrfs ntfs
import {reflinkFile} from '@reflink/reflink';
import {randomUUID} from 'node:crypto';
import {
    chmod,
    copyFile,
    link,
    lstat,
    mkdir,
    readdir,
    readlink,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {entryBatchSize, mapInBatches} from './map-in-batches.js';

/**
 * How {@link linkFolder} copies a folder's files.
 *
 * @category Internal
 */
export enum LinkMethod {
    /**
     * Copy-on-write clones (APFS, Btrfs, XFS, ReFS). Each copy shares disk blocks until something
     * writes to it, so a write never reaches the other copies.
     */
    Clone = 'clone',
    /**
     * Hardlinks, for volumes that can't clone (like ext4 or NTFS). Every copy is the same file, so
     * a write to a file's contents (like from `patch-package`) shows up in every other copy and the
     * store. Deleting or replacing files (like npm installs do) stays separate.
     */
    Hardlink = 'hardlink',
    /**
     * Full copies that share no disk space, for folders that get edited in place (like excluded
     * packages) on a volume that can't clone.
     */
    Copy = 'copy',
}

type SourceDestinationPaths = Readonly<{
    sourcePath: string;
    destinationPath: string;
}>;

const linkFileByMethod: Record<LinkMethod, (paths: SourceDestinationPaths) => Promise<void>> = {
    /* c8 ignore start: only reachable on a volume that can clone */
    async [LinkMethod.Clone]({sourcePath, destinationPath}) {
        await reflinkFile(sourcePath, destinationPath);
        /** Permissions are part of the package hash, so the clone must keep them. */
        await chmod(destinationPath, (await lstat(sourcePath)).mode);
    },
    /* c8 ignore stop */
    async [LinkMethod.Hardlink]({sourcePath, destinationPath}) {
        await link(sourcePath, destinationPath);
    },
    async [LinkMethod.Copy]({sourcePath, destinationPath}) {
        await copyFile(sourcePath, destinationPath);
    },
};

/**
 * Picks {@link LinkMethod.Clone} when the volume holding `dirPath` can clone, otherwise
 * {@link LinkMethod.Hardlink}.
 *
 * @category Internal
 */
export async function detectLinkMethod(dirPath: string) {
    const probePath = join(dirPath, `.node-modules-link-probe-${randomUUID()}`);
    await writeFile(probePath, '');
    /* c8 ignore start: each volume only reaches one side */
    try {
        await reflinkFile(probePath, `${probePath}.clone`);
        return LinkMethod.Clone;
    } catch {
        return LinkMethod.Hardlink;
    } finally {
        await Promise.all(
            [
                probePath,
                `${probePath}.clone`,
            ].map(async (path) => {
                await rm(path, {
                    force: true,
                });
            }),
        );
    }
    /* c8 ignore stop */
}

/**
 * Copies a folder's files into a new folder using the given {@link LinkMethod}.
 *
 * @category Internal
 */
export async function linkFolder({
    sourcePath,
    destinationPath,
    linkMethod,
}: SourceDestinationPaths & Readonly<{linkMethod: LinkMethod}>) {
    /* c8 ignore start: only reachable on a macOS volume that can clone */
    if (linkMethod === LinkMethod.Clone && process.platform === 'darwin') {
        /**
         * Only macOS clones a whole folder in one call. Node's own `COPYFILE_FICLONE` makes a full
         * copy on macOS and can't copy folders.
         */
        await reflinkFile(sourcePath, destinationPath);
        return;
    }
    /* c8 ignore stop */

    const entries = await readdir(sourcePath, {
        recursive: true,
        withFileTypes: true,
    });
    function toDestination(entryPath: string) {
        return join(destinationPath, relative(sourcePath, entryPath));
    }

    await mkdir(destinationPath);
    await Promise.all(
        entries
            .filter((entry) => entry.isDirectory())
            .map(async (entry) => {
                await mkdir(toDestination(join(entry.parentPath, entry.name)), {
                    recursive: true,
                });
            }),
    );
    await mapInBatches(
        entries.filter((entry) => !entry.isDirectory()),
        entryBatchSize,
        async (entry) => {
            const entryPath = join(entry.parentPath, entry.name);
            /** Hardlinking a symlink on macOS links the file it points to instead. */
            if (entry.isSymbolicLink()) {
                await symlink(await readlink(entryPath), toDestination(entryPath));
            } else {
                await linkFileByMethod[linkMethod]({
                    sourcePath: entryPath,
                    destinationPath: toDestination(entryPath),
                });
            }
        },
    );
}
