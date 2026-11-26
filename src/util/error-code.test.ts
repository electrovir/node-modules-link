import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {stat} from 'node:fs/promises';
import {catchErrorCode, catchMissingPath} from './error-code.js';

describe(catchErrorCode.name, () => {
    it('returns the fallback for the matching error code', async () => {
        assert.strictEquals(
            await catchErrorCode(
                {
                    errorCodes: 'ENOENT',
                    fallbackValue: 'missing',
                },
                async () => await stat('/this/path/does/not/exist'),
            ),
            'missing',
        );
    });

    it('rethrows other errors', async () => {
        await assert.throws(
            catchErrorCode(
                {
                    errorCodes: 'EEXIST',
                    fallbackValue: undefined,
                },
                async () => await stat('/this/path/does/not/exist'),
            ),
            {
                matchMessage: 'ENOENT',
            },
        );
    });

    it('matches any code in a list', async () => {
        assert.strictEquals(
            await catchErrorCode(
                {
                    errorCodes: [
                        'EEXIST',
                        'ENOENT',
                    ],
                    fallbackValue: 'missing',
                },
                async () => await stat('/this/path/does/not/exist'),
            ),
            'missing',
        );
    });

    it('rethrows errors without a code', async () => {
        await assert.throws(
            catchErrorCode(
                {
                    errorCodes: 'ENOENT',
                    fallbackValue: undefined,
                },
                () => Promise.reject(new Error('no code')),
            ),
            {
                matchMessage: 'no code',
            },
        );
    });
});

describe(catchMissingPath.name, () => {
    it('resolves undefined for a missing path', async () => {
        assert.isUndefined(
            await catchMissingPath(async () => await stat('/this/path/does/not/exist')),
        );
    });

    it('rethrows other errors', async () => {
        await assert.throws(
            catchMissingPath(() => Promise.reject(new Error('no code'))),
            {
                matchMessage: 'no code',
            },
        );
    });
});
