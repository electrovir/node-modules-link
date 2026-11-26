import {ensureArray} from '@augment-vir/common';

/**
 * Runs `callback`, resolving to `fallbackValue` instead of rejecting when it fails with one of the
 * given Node.js error codes (like `'ENOENT'`). Every other error is rethrown.
 *
 * @category Util
 */
export async function catchErrorCode<const Value, const Fallback>(
    {
        errorCodes,
        fallbackValue,
    }: Readonly<{
        errorCodes: string | ReadonlyArray<string>;
        fallbackValue: Fallback;
    }>,
    callback: () => Promise<Value>,
) {
    try {
        return await callback();
    } catch (error) {
        if (hasErrorCode(error, errorCodes)) {
            return fallbackValue;
        }
        throw error;
    }
}

/**
 * Runs `callback`, resolving to `undefined` instead of rejecting when a path it touches is missing
 * (`'ENOENT'`). Every other error is rethrown.
 *
 * @category Util
 */
export async function catchMissingPath<const Value>(callback: () => Promise<Value>) {
    return await catchErrorCode(
        {
            errorCodes: 'ENOENT',
            fallbackValue: undefined,
        },
        callback,
    );
}

/**
 * Checks if `error` is a Node.js error with one of the given error codes (like `'ENOENT'`).
 *
 * @category Util
 */
export function hasErrorCode(error: unknown, errorCodes: string | ReadonlyArray<string>) {
    return (
        error instanceof Error &&
        'code' in error &&
        ensureArray(errorCodes).some((code) => code === error.code)
    );
}
