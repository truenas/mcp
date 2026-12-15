/**
 * The session `init` logs in with a user's password to create that user's API
 * key (`enrollment.ts`). The password is used for the login and never kept:
 * the session does not log itself back in after a reconnect.
 */

import {
  AuthError,
  AuthErrorCode,
  createTrueNasClient,
  type AuthResponse,
  type DefaultApiDirectory,
} from '@truenas/api-client';
import type { SystemTarget } from '@truenas/mcp-base';
import { firstValueFrom, type Observable } from 'rxjs';

/**
 * How a login step ended. `refused` with `retryOtp` means the same login takes
 * another one-time code; without it, the login starts over with the password.
 * `denied` is a right password for a user no privilege gives API access.
 */
export type LoginAnswer =
  | { kind: 'success' }
  | { kind: 'otp' }
  | { kind: 'refused'; retryOtp: boolean }
  | { kind: 'denied' }
  | { kind: 'other'; responseType: string };

/** The calls the password path makes, so a spec can stand in for a system. */
export interface PasswordSession {
  login(username: string, password: string): Promise<LoginAnswer>;
  loginWithOtp(code: string): Promise<LoginAnswer>;
  /** `auth.me`: the logged-in user, with the roles their privileges compose to. */
  me(): Promise<unknown>;
  /** `system.host_id`: the system's own id, the same whichever host reaches it. */
  hostId(): Promise<unknown>;
  /** `api_key.query`, unfiltered: every key the user may see. */
  keys(): Promise<unknown>;
  create(name: string, username: string): Promise<unknown>;
  /** Replaces the key's secret and sets its name; the answer carries the new secret. */
  reset(id: number, name: string): Promise<unknown>;
  remove(id: number): Promise<unknown>;
  close(): void;
}

export type SessionOpener = (target: SystemTarget) => Promise<PasswordSession>;

/** Reads a login's outcome; a refusal is an answer, any other error is not. */
export async function answerOf(login: Observable<AuthResponse>): Promise<LoginAnswer> {
  try {
    const response = await firstValueFrom(login);
    const type = String(response.response_type);
    if (type === 'SUCCESS') {
      return { kind: 'success' };
    }
    if (type === 'OTP_REQUIRED') {
      return { kind: 'otp' };
    }
    if (type === 'AUTH_ERR') {
      return { kind: 'refused', retryOtp: false };
    }
    if (type === 'DENIED') {
      return { kind: 'denied' };
    }
    return { kind: 'other', responseType: type };
  } catch (error) {
    if (
      error instanceof AuthError &&
      [
        AuthErrorCode.PasswordAuthFailed,
        AuthErrorCode.OtpAuthFailed,
        AuthErrorCode.OtpLoginNotPending,
      ].includes(error.code)
    ) {
      return { kind: 'refused', retryOtp: error.loginPending };
    }
    throw error;
  }
}

export const openPasswordSession: SessionOpener = async (target) => {
  const client = await createTrueNasClient<DefaultApiDirectory>({
    uuid: `enroll-${target.name}`,
    hostnames: target.hostnames,
    enabled: true,
    systemName: target.name,
  });
  return {
    login: (username, password) =>
      answerOf(client.authenticator.loginWithUserPass(username, password, { rememberPassword: false })),
    loginWithOtp: (code) => answerOf(client.authenticator.loginWithOtp(code)),
    me: () => firstValueFrom(client.api.call('auth.me', [])),
    hostId: () => firstValueFrom(client.api.call('system.host_id', [])),
    keys: () => firstValueFrom(client.api.call('api_key.query', [])),
    create: (name, username) => firstValueFrom(client.api.call('api_key.create', [{ name, username }])),
    reset: (id, name) => firstValueFrom(client.api.call('api_key.update', [id, { name, reset: true }])),
    remove: (id) => firstValueFrom(client.api.call('api_key.delete', [id])),
    close: () => client.close(),
  };
};
