// NestJS preset. Usage in apps/api/eslint.config.js:
//   import { nest } from '@azidtalk/config/eslint/nest';
//   export default nest({ tsconfigRootDir: import.meta.dirname });
import { base } from './base.js';

/**
 * @param {{ tsconfigRootDir: string }} options
 * @returns {import('eslint').Linter.Config[]}
 */
export function nest({ tsconfigRootDir }) {
  return [
    ...base({ tsconfigRootDir }),
    {
      files: ['**/*.ts'],
      rules: {
        // Nest modules are decorated empty classes by design.
        '@typescript-eslint/no-extraneous-class': 'off',
        // Value imports are required for DI: with `import type`, decorator metadata becomes `Object`.
        '@typescript-eslint/consistent-type-imports': 'off',
      },
    },
  ];
}

export default nest;
