import { AuthError, AuthErrorCode, type AuthResponse } from '@truenas/api-client';
import { of, throwError } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { answerOf } from '@/password-session';

const answering = (type: string) => of({ response_type: type } as unknown as AuthResponse);

describe('answerOf', () => {
  it.each([
    ['SUCCESS', { kind: 'success' }],
    ['OTP_REQUIRED', { kind: 'otp' }],
    ['AUTH_ERR', { kind: 'refused', retryOtp: false }],
    ['DENIED', { kind: 'denied' }],
    ['EXPIRED', { kind: 'other', responseType: 'EXPIRED' }],
  ])('reads %s', async (type, expected) => {
    await expect(answerOf(answering(type))).resolves.toEqual(expected);
  });

  it('reads a refused code that the login still waits on as a retry', async () => {
    const refused = new AuthError(AuthErrorCode.OtpAuthFailed, 'bad code', undefined, { loginPending: true });
    await expect(answerOf(throwError(() => refused))).resolves.toEqual({ kind: 'refused', retryOtp: true });
  });

  it('reads a refused password as a refusal that starts over', async () => {
    const refused = new AuthError(AuthErrorCode.PasswordAuthFailed, 'bad password');
    await expect(answerOf(throwError(() => refused))).resolves.toEqual({ kind: 'refused', retryOtp: false });
  });

  it('lets any other failure through', async () => {
    const superseded = new AuthError(AuthErrorCode.LoginSuperseded, 'superseded');
    await expect(answerOf(throwError(() => superseded))).rejects.toBe(superseded);
    await expect(answerOf(throwError(() => new Error('socket closed')))).rejects.toThrow('socket closed');
  });
});
