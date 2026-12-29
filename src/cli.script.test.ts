import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {notCommittedDirPath} from './file-paths.mock.js';
import {hashPackage} from './util/package-snapshot.js';

const scriptFilePath = join(import.meta.dirname, 'cli.script.ts');

async function runCli(
    args: ReadonlyArray<string>,
    /** Extra files to write into the test directory first, keyed by relative path. */
    files: Readonly<Record<string, string>> = {},
    /** Args for an earlier CLI run in the same test directory, whose output is ignored. */
    setupArgs?: ReadonlyArray<string> | undefined,
) {
    await mkdir(notCommittedDirPath, {
        recursive: true,
    });
    const testDirPath = await mkdtemp(join(notCommittedDirPath, 'node-modules-link-cli-test-'));

    try {
        await mkdir(join(testDirPath, 'node_modules', 'package'), {
            recursive: true,
        });
        await writeFile(join(testDirPath, 'node_modules', 'package', 'index.js'), 'export {};');
        await Promise.all(
            getObjectTypedEntries(files).map(
                async ([
                    relativePath,
                    contents,
                ]) => {
                    await mkdir(dirname(join(testDirPath, relativePath)), {
                        recursive: true,
                    });
                    await writeFile(join(testDirPath, relativePath), contents);
                },
            ),
        );

        async function runScript(scriptArgs: ReadonlyArray<string>) {
            return await runShellCommand(
                [
                    'npx tsx',
                    scriptFilePath,
                    ...scriptArgs,
                ].join(' '),
                {
                    cwd: testDirPath,
                    /** Keeps the default store inside the test directory. */
                    env: {
                        ...process.env,
                        HOME: testDirPath,
                        USERPROFILE: testDirPath,
                    },
                },
            );
        }

        if (setupArgs) {
            await runScript(setupArgs);
        }
        const output = await runScript(args);

        return {
            ...output,
            testDirEntries: (await readdir(testDirPath)).toSorted(),
        };
    } finally {
        await rm(testDirPath, {
            force: true,
            recursive: true,
        });
    }
}

describe('cli.script.ts', () => {
    it('defaults to the current directory', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli([]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 1 packages', stdout);
        assert.deepEquals(testDirEntries, [
            '.nmlink-store',
            'node_modules',
        ]);
    });

    it('moves the store from its earlier default location', async () => {
        await mkdir(notCommittedDirPath, {
            recursive: true,
        });
        const packageDirPath = await mkdtemp(join(notCommittedDirPath, 'node-modules-link-hash-'));
        await writeFile(join(packageDirPath, 'index.js'), 'export {};');
        const {hash} = await hashPackage(packageDirPath);
        await rm(packageDirPath, {
            force: true,
            recursive: true,
        });

        const {exitCode, stdout, stderr, testDirEntries} = await runCli([], {
            [`.node-modules-link-store/${hash}/index.js`]: 'export {};',
            '.node-modules-link-store/lockfile-snapshots/unused.json': '[]',
        });

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('cloned: 1 packages', stdout);
        assert.deepEquals(testDirEntries, [
            '.nmlink-store',
            'node_modules',
        ]);
    });

    it('accepts an explicit directory and store', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli([
            '--root',
            '.',
            '--store',
            'store',
        ]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 1 packages', stdout);
        assert.deepEquals(testDirEntries, [
            'node_modules',
            'store',
        ]);
    });

    it('fails on a missing directory', async () => {
        const {exitCode, stderr} = await runCli([
            '--root',
            'does-not-exist',
        ]);

        assert.strictEquals(exitCode, 1);
        assert.isIn('Install its dependencies first.', stderr);
    });

    it('excludes packages', async () => {
        const {exitCode, stdout, stderr} = await runCli([
            '--exclude',
            'package',
        ]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 0 packages', stdout);
    });

    it('reads options from a config file', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli(
            [
                '--config',
                'node-modules-link.json',
            ],
            {
                'node-modules-link.json': JSON.stringify({
                    root: '.',
                    store: 'config-store',
                    exclude: [
                        'package',
                    ],
                }),
            },
        );

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 0 packages', stdout);
        assert.isIn('config-store', testDirEntries);
    });

    it('resolves a config root from the config file directory', async () => {
        const {exitCode, stdout, stderr} = await runCli(
            [
                '--config',
                join('config', 'node-modules-link.json'),
            ],
            {
                [join('config', 'node-modules-link.json')]: JSON.stringify({
                    root: '..',
                }),
            },
        );

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 1 packages', stdout);
    });

    it('prefers --root over the config root', async () => {
        const {exitCode, stdout, stderr} = await runCli(
            [
                '--config',
                'node-modules-link.json',
                '--root',
                '.',
            ],
            {
                'node-modules-link.json': JSON.stringify({
                    root: 'does-not-exist',
                }),
            },
        );

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 1 packages', stdout);
    });

    it('passes --root to unlink', async () => {
        const {exitCode, stderr} = await runCli([
            'unlink',
            'package',
            '--root',
            'does-not-exist',
        ]);

        assert.strictEquals(exitCode, 1);
        assert.isIn('does-not-exist', stderr);
    });

    it('unlinks packages', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli([
            'unlink',
            'package',
            '--store',
            'store',
        ]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('Unlinked package.', stdout);
        assert.deepEquals(testDirEntries, [
            'node_modules',
            'store',
        ]);
    });

    it('fails to unlink without a package name', async () => {
        const {exitCode, stderr} = await runCli([
            'unlink',
        ]);

        assert.strictEquals(exitCode, 1);
        assert.isIn('needs at least one package name', stderr);
    });

    it('fails to populate without a recorded snapshot', async () => {
        const {exitCode, stderr} = await runCli(
            [
                'populate',
                '--store',
                'store',
            ],
            {
                'package-lock.json': '{}',
            },
        );

        assert.strictEquals(exitCode, 1);
        assert.isIn('no complete node_modules snapshot', stderr);
    });

    it('populates from a recorded snapshot', async () => {
        const {exitCode, stdout, stderr} = await runCli(
            [
                'populate',
                '--store',
                'store',
            ],
            {
                'package-lock.json': '{"packages": {}}',
                'node_modules/.package-lock.json': '{"packages": {}}',
            },
            [
                '--store',
                'store',
            ],
        );

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('Populated 1 node_modules directories.', stdout);
    });

    it('reads a TypeScript config file', async () => {
        const {exitCode, stdout, stderr} = await runCli(
            [
                '--config',
                'node-modules-link.config.ts',
            ],
            {
                'node-modules-link.config.ts': [
                    `import type {NodeModulesLinkConfig} from '${join(import.meta.dirname, 'index.js')}';`,
                    "export default {exclude: ['package']} satisfies NodeModulesLinkConfig;",
                ].join('\n'),
            },
        );

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 0 packages', stdout);
    });
});
