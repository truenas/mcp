/**
 * Executor-level argument names; tools may not declare properties with these
 * names. A module of its own, importing nothing, so a tool module can read it
 * without importing the catalog, which imports the tools it admits.
 */
export const RESERVED_ARGS = ['systems', 'confirmation_token'] as const;
