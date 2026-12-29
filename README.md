# node-modules-link

<!-- cspell:words apfs clonefile ntfs -->

Deduplicates `node_modules` package folders. Like pnpm's store, but for a tree that vanilla `npm` installed.

## Install

```sh
npm i -D node-modules-link
```

## Usage

### CLI

```sh
npx nmlink
```

This deduplicates the current directory's `node_modules` and each installed workspace's own `node_modules`. Workspaces are found by running the installed `npm` (`npm query .workspace`), so they match exactly what npm itself treats as a workspace.

Pass a different project root and store, and leave packages alone, with:

```sh
npx nmlink --root path/to/project --store path/to/store --exclude lodash --exclude @types/node
```

Or put those options in a config file (JSON, YAML, TOML, JS, or TS) and pass it with `--config`. Relative paths in it resolve from the config file's directory. Flags on the command line win, and excludes from both are combined.

```sh
npx nmlink --config node-modules-link.json
```

```json
{
    "exclude": ["lodash"],
    "root": ".",
    "store": "../nmlink-store"
}
```

For a typed TypeScript config, use the exported `NodeModulesLinkConfig` type:

```TypeScript
// node-modules-link.config.ts
import type {NodeModulesLinkConfig} from 'node-modules-link';

export default {
    store: '../nmlink-store',
    exclude: [
        'lodash',
    ],
} satisfies NodeModulesLinkConfig;
```

### Patching packages

To edit a package in place (like with `patch-package`), first give it its own copy of every file again (in every `node_modules` directory that has it), then exclude it so the next run doesn't link it again:

```sh
npx nmlink unlink lodash @types/node
```

### Populating a new checkout

Each run also records which store entries make up every `node_modules` directory, keyed by the hash of the root `package-lock.json`. In another checkout with the same `package-lock.json`, populate `node_modules` from the store instead of running `npm ci`:

```sh
npx nmlink populate
```

This replaces every `node_modules` directory (the root's and each workspace's) and fails without changing anything if no run has recorded that `package-lock.json` yet. Only `node_modules` is restored: install scripts that write elsewhere (like a root `prepare` script) don't run.

A run records nothing when it skipped any package, or when `node_modules` doesn't match `package-lock.json` (like after a pull that changed it, before `npm install`). Excluded packages are still stored, as independent copies on a volume that can't clone, so populated checkouts can edit them in place too.

### API

```TypeScript
import {nodeModulesLink, populateNodeModules, unlinkPackages} from 'node-modules-link';

await nodeModulesLink({
    rootDirPath: '.',
    excludedPackageNames: [
        'lodash',
    ],
});

await populateNodeModules({
    rootDirPath: '.',
});

await unlinkPackages({
    rootDirPath: '.',
    packageNames: [
        'lodash',
    ],
});
```

See https://electrovir.github.io/node-modules-link for the full API.

## How it works

Every top-level package folder (`node_modules/<name>` or `node_modules/@scope/<name>`, including its nested `node_modules`) is hashed from its file paths, permissions, symlink targets, and file contents. The first folder with a given hash gets cloned into the store. Every later folder with the same hash is swapped for a clone of the store's copy.

A clone shares disk blocks with the store's copy until either one is written to, so editing a file inside `node_modules` never changes another checkout.

On a volume that can't clone (like ext4 or NTFS), node-modules-link builds each package folder from hardlinks to the store's files instead. Deleting or replacing files (like npm installs do) still only affects one checkout, but editing a file's contents in place (like `patch-package` does) changes it in every checkout and in the store. Unlink and exclude any package you patch (see [Patching packages](#patching-packages)).

-   Symlinked packages (like npm workspace links) and dot entries (like `.bin`) are left alone.
-   Each `node_modules` directory gets a `.node-modules-link.json` file so the next run skips folders it already handled.
-   Everything else in a `node_modules` directory (like `.bin` and workspace links, but not other dot entries like `.cache`) is stored as one more store entry, for `populate`.
-   A package folder that changes or goes missing mid-run (like during a concurrent install), or that can't be fully read or moved, is skipped.

## The store

The store is `~/.nmlink-store` unless set with `--store`. Store entries go in its `store` folder, `populate`'s records in its `lockfile-snapshots` folder, and folders still being written in its `tmp` folder. Writing them there keeps them out of your checkouts, where git and file watchers would see them.

The store only grows: nothing removes package versions that no checkout uses anymore. Clones and hardlinks don't depend on the store after they're made, so deleting the whole store is always safe. The next run rebuilds it. Interrupted or failed runs can leave folders in `tmp`, which you can delete when no run is in progress.

Store entries are trusted by name, without rereading their contents, so anything that can write to the store can change the packages of every checkout that links from it. Keep the store writable only by you.
