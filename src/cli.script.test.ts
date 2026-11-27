import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {runShellCommand} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {notCommittedDirPath} from './file-paths.mock.js';

const scriptFilePath = join(import.meta.dirname, 'cli.script.ts');

async function runCli(
    args: ReadonlyArray<string>,
    /** Extra files to write into the test directory first, keyed by relative path. */
    files: Readonly<Record<string, string>> = {},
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
                    await writeFile(join(testDirPath, relativePath), contents);
                },
            ),
        );

        const output = await runShellCommand(
            [
                'npx tsx',
                scriptFilePath,
                ...args,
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
    it('defaults to ./node_modules', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli([]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('stored: 1 packages', stdout);
        assert.deepEquals(testDirEntries, [
            '.node-modules-link-store',
            'node_modules',
        ]);
    });

    it('accepts an explicit directory and store', async () => {
        const {exitCode, stdout, stderr, testDirEntries} = await runCli([
            '--node-modules-dir-path',
            'node_modules',
            '--store-dir-path',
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
            '--node-modules-dir-path',
            'does-not-exist',
        ]);

        assert.strictEquals(exitCode, 1);
        assert.isIn('ENOENT', stderr);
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
                    nodeModulesDirPath: 'node_modules',
                    storeDirPath: 'config-store',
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

    it('unlinks packages', async () => {
        const {exitCode, stdout, stderr} = await runCli([
            'unlink',
            'package',
        ]);

        assert.strictEquals(exitCode, 0, stderr);
        assert.isIn('Unlinked package.', stdout);
    });

    it('fails to unlink without a package name', async () => {
        const {exitCode, stderr} = await runCli([
            'unlink',
        ]);

        assert.strictEquals(exitCode, 1);
        assert.isIn('needs at least one package name', stderr);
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
