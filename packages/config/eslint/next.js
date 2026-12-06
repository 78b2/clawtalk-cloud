// Next.js preset. Next 16 has no `next lint`, so ESLint runs directly. Usage in apps/web/eslint.config.js:
//   import { next } from '@azidtalk/config/eslint/next';
//   export default next({ tsconfigRootDir: import.meta.dirname });
import nextVitals from 'eslint-config-next/core-web-vitals';
import { base } from './base.js';

/**
 * @param {{ tsconfigRootDir: string }} options
 * @returns {import('eslint').Linter.Config[]}
 */
export function next({ tsconfigRootDir }) {
  return [...nextVitals, ...base({ tsconfigRootDir })];
}

export default next;
