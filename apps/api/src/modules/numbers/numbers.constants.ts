/** DI token for the carrier port. Tests override it with the in-memory double. */
export const NUMBER_PROVIDER = Symbol('NUMBER_PROVIDER');

/** DI token for the single-use confirmation token store (Redis in production). */
export const ORDER_TOKEN_STORE = Symbol('ORDER_TOKEN_STORE');
