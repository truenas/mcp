import type { CallParams } from '@truenas/api-client';
import type { ApiSurface } from '@/catalog/tool';

/*
 * The token a console attach mints, apart from the transport so a plan can
 * show the call without importing it.
 */

/** Long enough to open a socket and attach; the token is also single-use. */
const TOKEN_TTL_SECONDS = 60;

/** The `auth.generate_token` params every attach mints with. */
export const SHELL_TOKEN_PARAMS: CallParams<ApiSurface, 'auth.generate_token'> = [TOKEN_TTL_SECONDS, {}, false, true];
