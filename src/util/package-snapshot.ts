import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, readdir, readlink} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {catchMissingPath} from './error-code.js';
import {LinkMethod} from './link-folder.js';
import {entryBatchSize, mapInBatches} from './map-in-batches.js';

/**
 * The kind of each entry {@link hashPackage} records.
 *
 * @category Internal
 */
export enum EntryKind {
    File = 'file',
    Symlink = 'symlink',
    Other = 'other',
}

/** Making a hardlink changes the ctime of the file it links to, unlike cloning or copying it. */
const keepsCtime: Record<LinkMethod, boolean> = {
    [LinkMethod.Clone]: true,
    [LinkMethod.Hardlink]: false,
    [LinkMethod.Copy]: true,
};

/**
 * The result of {@link hashPackage}.
 *
 * @category Internal
 */
export type PackageSnapshot = Awaited<ReturnType<typeof hashPackage>>;

/**
 * Matches every hash from {@link hashPackage}.
 *
 * @category Internal
 */
export const packageHashPattern = /^[\da-f]{64}$/;

/**
 * Hashes every path, type, permission, symlink target, and file content in the folder, so two
 * folders share a hash only when cloning one over the other changes nothing. Also stamps each file
 * and symlink with its inode and ctime so {@link isUnchangedSince} can later prove nothing was
 * written without reading the contents again.
 *
 * @category Internal
 */
export async function hashPackage(packageDirPath: string) {
    const entries = await readdir(packageDirPath, {
        recursive: true,
        withFileTypes: true,
    });

    const hashedEntries = (
        await mapInBatches(entries, entryBatchSize, async (entry) => {
            const entryPath = join(entry.parentPath, entry.name);
            const relativePath = relative(packageDirPath, entryPath);
            /**
             * Stamped before reading: a write that lands after the read but before the stamp would
             * otherwise go unnoticed.
             */
            const stats =
                entry.isFile() || entry.isSymbolicLink()
                    ? await lstat(entryPath, {
                          bigint: true,
                      })
                    : undefined;
            const stamp = stats && {
                ino: stats.ino,
                ctimeNs: stats.ctimeNs,
            };

            if (stats && entry.isFile()) {
                const contentsHash = createHash('sha256');
                await pipeline(createReadStream(entryPath), contentsHash);
                return {
                    relativePath,
                    record: [
                        relativePath,
                        EntryKind.File,
                        (stats.mode & 0o777n).toString(8),
                        contentsHash.digest('hex'),
                    ],
                    stamp,
                };
            } else if (entry.isSymbolicLink()) {
                return {
                    relativePath,
                    record: [
                        relativePath,
                        EntryKind.Symlink,
                        await readlink(entryPath),
                    ],
                    stamp,
                };
            } else {
                return {
                    relativePath,
                    record: [
                        relativePath,
                        EntryKind.Other,
                    ],
                    stamp,
                };
            }
        })
    ).toSorted((first, second) => {
        /**
         * Ordered by UTF-16 code units, like the default `toSorted()` in {@link isUnchangedSince}.
         * `localeCompare` would make the hash depend on the locale and tie canonically equivalent
         * names (like composed and decomposed `é`).
         */
        return (
            Number(first.relativePath > second.relativePath) -
            Number(first.relativePath < second.relativePath)
        );
    });

    return {
        hash: createHash('sha256')
            .update(JSON.stringify(hashedEntries.map(({record}) => record)))
            .digest('hex'),
        hashedEntries,
    };
}

/**
 * Whether the clone holds exactly what {@link hashPackage} read: the clone has the same paths, and
 * no original file or symlink was written, replaced, or removed since it was stamped. Any write
 * updates a ctime and any replacement brings a new inode, so this needs no file reads.
 *
 * With {@link LinkMethod.Hardlink}, only replacements and removals are caught: the copy is the same
 * file as the original, so a write to its contents can't be told apart from making the link.
 *
 * @category Internal
 */
export async function isUnchangedSince({
    packageDirPath,
    clonePath,
    snapshot,
    linkMethod,
}: Readonly<{
    packageDirPath: string;
    clonePath: string;
    snapshot: Readonly<PackageSnapshot>;
    linkMethod: LinkMethod;
}>) {
    const clonePaths = (
        await readdir(clonePath, {
            recursive: true,
        })
    ).toSorted();
    if (
        clonePaths.length !== snapshot.hashedEntries.length ||
        clonePaths.some((path, index) => path !== snapshot.hashedEntries[index]?.relativePath)
    ) {
        return false;
    }

    const matches = await mapInBatches(
        snapshot.hashedEntries,
        entryBatchSize,
        async ({relativePath, stamp}) => {
            if (!stamp) {
                return true;
            }
            const current = await catchMissingPath(async () => {
                return await lstat(join(packageDirPath, relativePath), {
                    bigint: true,
                });
            });
            return (
                current?.ino === stamp.ino &&
                (!keepsCtime[linkMethod] || current.ctimeNs === stamp.ctimeNs)
            );
        },
    );
    return matches.every((match) => match);
}
