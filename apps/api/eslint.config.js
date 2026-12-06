import { nest } from '@azidtalk/config/eslint/nest';

export default [
  ...nest({ tsconfigRootDir: import.meta.dirname }),
  {
    // Tests read untyped supertest bodies and raw `pg` rows (`any` by design). src/ keeps the full rule set.
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },
];
