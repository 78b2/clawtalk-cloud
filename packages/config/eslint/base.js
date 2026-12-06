// Shared flat-config preset. Usage in a package's eslint.config.js:
//   import { base } from '@azidtalk/config/eslint/base';
//   export default base({ tsconfigRootDir: import.meta.dirname });
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Raw SQL with string interpolation is SQL injection (spec 19 §5.5 bug 2).
 * Use the tagged-template `$executeRaw` / `$queryRaw` forms, which send parameters separately.
 */
export const rawUnsafeBan = {
  'no-restricted-properties': [
    'error',
    {
      property: '$executeRawUnsafe',
      message: 'Banned: use the tagged template $executeRaw`...`, which parameterises values.',
    },
    {
      property: '$queryRawUnsafe',
      message: 'Banned: use the tagged template $queryRaw`...`, which parameterises values.',
    },
  ],
};

export const ignores = [
  '**/dist/**',
  '**/.next/**',
  '**/.turbo/**',
  '**/coverage/**',
  '**/node_modules/**',
  '**/src/generated/**',
  '**/next-env.d.ts',
];

/**
 * @param {{ tsconfigRootDir: string }} options  the directory of the consuming package (`import.meta.dirname`)
 * @returns {import('eslint').Linter.Config[]}
 */
export function base({ tsconfigRootDir }) {
  return [
    { ignores },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
      languageOptions: {
        parserOptions: { projectService: true, tsconfigRootDir },
      },
      rules: {
        '@typescript-eslint/no-floating-promises': 'error',
        '@typescript-eslint/no-misused-promises': 'error',
        ...rawUnsafeBan,
      },
    },
    {
      files: ['**/*.{js,mjs,cjs}'],
      ...tseslint.configs.disableTypeChecked,
    },
  ];
}

export default base;
