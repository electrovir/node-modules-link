const {baseConfig} = require('@virmator/spellcheck/configs/cspell.config.base.cjs');

module.exports = {
    ...baseConfig,
    ignorePaths: [
        ...baseConfig.ignorePaths,
    ],
    words: [
        ...baseConfig.words,
        'hardlink',
        'hardlinked',
        'hardlinking',
        'hardlinks',
        'nmlink',
        'reflink',
    ],
};
