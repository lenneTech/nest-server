/**
 * `betterAuth.twoFactor.otp` and `.totp` (12.20.1): sign-in codes by e-mail as a second factor, off unless configured,
 * and the authenticator app, on unless switched off.
 *
 * The plugin cases drive the REAL `createBetterAuthInstance()` and read the two-factor plugin's options back off the
 * constructed instance, so a hand copy of the wiring cannot keep passing when production changes. The mail cases
 * construct `CoreBetterAuthEmailVerificationService` with stubs, as `better-auth-mail-app-name.spec.ts` does. The flow
 * over HTTP (enable, sign-in, send, verify, the stored code) is `tests/better-auth-two-factor-otp.e2e-spec.ts`.
 */
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterAuthInstance } from '../../src/core/modules/better-auth/better-auth.config';
import { CoreBetterAuthEmailVerificationService } from '../../src/core/modules/better-auth/core-better-auth-email-verification.service';
import { CoreBetterAuthRateLimiter } from '../../src/core/modules/better-auth/core-better-auth-rate-limiter.service';
import {
  offeredTwoFactorMethods,
  presentTwoFactorMethods,
  resolveTwoFactorMethods,
} from '../../src/core/modules/better-auth/core-better-auth-two-factor.helper';

/** Minimal MongoDB `Db` stand-in — `mongodbAdapter(db)` only stores the reference. */
const fakeDb: any = {
  collection: () => ({
    createIndex: async () => undefined,
    findOne: async () => null,
    insertOne: async () => ({ insertedId: 'x' }),
  }),
};

const VALID_SECRET = 'a-very-long-secret-that-is-at-least-32-characters-long-for-testing';
const USER = { email: 'otp.user@test.com', id: 'u1', name: 'Otp User' };

/** The two-factor plugin's options as Better-Auth was constructed with them */
function twoFactorPluginOptions(twoFactor: unknown, options: { sender?: (o: any) => Promise<void> } = {}): any {
  const result = createBetterAuthInstance({
    config: { enabled: true, secret: VALID_SECRET, twoFactor } as any,
    db: fakeDb,
    ...(options.sender ? { sendTwoFactorOtpEmail: options.sender } : {}),
  } as any);
  expect(result).not.toBeNull();
  const plugin = ((result!.instance as any).options.plugins as any[]).find((entry) => entry?.id === 'two-factor');
  expect(plugin, 'the two-factor plugin is registered').toBeDefined();
  return plugin.options ?? {};
}

/** A Better-Auth endpoint context whose adapter answers the `twoFactor` lookup with `row` */
function contextWith(row: null | Record<string, unknown>) {
  const findOne = vi.fn(async () => row);
  const create = vi.fn(async (_query: { data: Record<string, any>; model: string }) => ({}));
  // Better-Auth's own secret shape for symmetricEncrypt: a plain string works as well
  return { create, ctx: { context: { adapter: { create, findOne }, secretConfig: VALID_SECRET } }, findOne };
}

let warnings: string[];
let errors: string[];

beforeEach(() => {
  warnings = [];
  errors = [];
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(((message: unknown) => {
    warnings.push(String(message));
  }) as never);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(((message: unknown) => {
    errors.push(String(message));
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveTwoFactorMethods()', () => {
  /**
   * @regression   12.20.1 — e-mail codes are opt-in: a project that configures nothing must keep exactly the
   *   two-factor plugin it had, authenticator app only.
   * @seen-failing Treat an absent `otp` like `true` in `resolveOtp()`
   *   (src/core/modules/better-auth/core-better-auth-two-factor.helper.ts) — registered as mutation
   *   `two-factor-otp-default-on` in tests/regression-mutations.json.
   */
  it('leaves e-mail codes off and the authenticator app on without configuration', () => {
    const unconfigured = {
      accountLockout: { durationSeconds: 900, enabled: true, maxFailedAttempts: 10 },
      backupCodes: { amount: 10, length: 10 },
      otp: null,
      problems: [],
      totp: true,
    };
    expect(resolveTwoFactorMethods(undefined)).toEqual(unconfigured);
    expect(resolveTwoFactorMethods({ appName: 'Acme' })).toEqual(unconfigured);
    expect(resolveTwoFactorMethods(true)).toEqual(unconfigured);
  });

  it('switches e-mail codes on with true or an object, off with false or enabled: false', () => {
    const defaults = {
      allowedAttempts: 5,
      brevoTemplateId: undefined,
      digits: 6,
      offerToTotpUsers: false,
      periodMinutes: 3,
    };
    expect(resolveTwoFactorMethods({ otp: true }).otp).toEqual(defaults);
    expect(resolveTwoFactorMethods({ otp: {} }).otp).toEqual(defaults);
    expect(resolveTwoFactorMethods({ otp: { enabled: true } }).otp).toEqual(defaults);
    expect(resolveTwoFactorMethods({ otp: false }).otp).toBeNull();
    expect(resolveTwoFactorMethods({ otp: { enabled: false, period: 5 } }).otp).toBeNull();
  });

  it('keeps e-mail codes off for an enabled that is not a boolean, and says so', () => {
    const resolved = resolveTwoFactorMethods({ otp: { enabled: 'false' } });

    expect(resolved.otp).toBeNull();
    expect(resolved.problems.join('\n')).toContain('otp.enabled must be true or false');
  });

  it('takes the configured digits, period, Brevo template and offerToTotpUsers', () => {
    expect(
      resolveTwoFactorMethods({
        otp: { allowedAttempts: 3, brevoTemplateId: 42, digits: 8, offerToTotpUsers: true, period: 10 },
      }).otp,
    ).toEqual({ allowedAttempts: 3, brevoTemplateId: 42, digits: 8, offerToTotpUsers: true, periodMinutes: 10 });
  });

  /**
   * @regression   12.20.1 — a code shorter than six digits is a weaker second factor than the default; an unreadable
   *   length must take the default, never a shorter code.
   * @seen-failing Drop the lower bound from `resolveDigits()`
   *   (src/core/modules/better-auth/core-better-auth-two-factor.helper.ts) — registered as mutation
   *   `two-factor-otp-short-code-accepted` in tests/regression-mutations.json.
   */
  it('takes the defaults for unreadable values and names each one', () => {
    for (const digits of [4, 5, 11, 6.5, '8', Number.NaN]) {
      const resolved = resolveTwoFactorMethods({ otp: { digits } });
      expect(resolved.otp?.digits, `digits ${String(digits)}`).toBe(6);
      expect(resolved.problems).toHaveLength(1);
    }
    for (const period of [0, -1, 61, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      const resolved = resolveTwoFactorMethods({ otp: { period } });
      expect(resolved.otp?.periodMinutes, `period ${String(period)}`).toBe(3);
      expect(resolved.problems).toHaveLength(1);
    }
    const others = resolveTwoFactorMethods({ otp: { brevoTemplateId: 'x', offerToTotpUsers: 'yes' } });
    expect(others.otp).toMatchObject({ brevoTemplateId: undefined, offerToTotpUsers: false });
    expect(others.problems).toHaveLength(2);
  });

  it('never quotes a string value in a problem — it could be a secret in the wrong key', () => {
    const resolved = resolveTwoFactorMethods({ otp: { brevoTemplateId: 'sk-live-secret-value' } });

    expect(resolved.problems.join('\n')).not.toContain('sk-live-secret-value');
  });

  it('switches the authenticator app off with false or enabled: false, and keeps it on for anything unreadable', () => {
    expect(resolveTwoFactorMethods({ totp: false }).totp).toBe(false);
    expect(resolveTwoFactorMethods({ totp: { enabled: false } }).totp).toBe(false);
    expect(resolveTwoFactorMethods({ totp: {} }).totp).toBe(true);
    const unreadable = resolveTwoFactorMethods({ totp: { enabled: 'no' } });
    expect(unreadable.totp).toBe(true);
    expect(unreadable.problems).toHaveLength(1);
  });

  /**
   * @regression   12.20.1 — backup codes fewer or shorter than Better-Auth's defaults are easier to guess; an unreadable
   *   or smaller value must take the default.
   * @seen-failing Drop the lower bound of the backup code length in `BACKUP_CODE_RANGES`
   *   (src/core/modules/better-auth/core-better-auth-two-factor.helper.ts) — registered as mutation
   *   `two-factor-backup-codes-shorter-accepted` in tests/regression-mutations.json.
   */
  it('takes the configured backup codes, never fewer or shorter than the defaults', () => {
    expect(resolveTwoFactorMethods({ backupCodes: { amount: 12, length: 16 } }).backupCodes).toEqual({
      amount: 12,
      length: 16,
    });
    for (const backupCodes of [{ length: 6 }, { amount: 5 }, { length: 40 }, { amount: '12' }]) {
      const resolved = resolveTwoFactorMethods({ backupCodes });
      expect(resolved.backupCodes, JSON.stringify(backupCodes)).toEqual({ amount: 10, length: 10 });
      expect(resolved.problems).toHaveLength(1);
    }
  });

  /**
   * @regression   12.20.1 — the account lockout stays on unless switched off with false; an unreadable value must not
   *   read as "no lockout".
   * @seen-failing Read any `enabled` other than true as off in `resolveAccountLockout()`
   *   (src/core/modules/better-auth/core-better-auth-two-factor.helper.ts) — registered as mutation
   *   `two-factor-lockout-off-for-unreadable-enabled` in tests/regression-mutations.json.
   */
  it('keeps the account lockout on unless switched off, and takes configured limits', () => {
    expect(resolveTwoFactorMethods({ accountLockout: false }).accountLockout.enabled).toBe(false);
    expect(resolveTwoFactorMethods({ accountLockout: { enabled: false } }).accountLockout.enabled).toBe(false);
    expect(
      resolveTwoFactorMethods({ accountLockout: { durationSeconds: 3600, maxFailedAttempts: 5 } }).accountLockout,
    ).toEqual({ durationSeconds: 3600, enabled: true, maxFailedAttempts: 5 });
    const unreadable = resolveTwoFactorMethods({
      accountLockout: { durationSeconds: 10, enabled: 'no', maxFailedAttempts: 0 },
    });
    expect(unreadable.accountLockout).toEqual({ durationSeconds: 900, enabled: true, maxFailedAttempts: 10 });
    expect(unreadable.problems).toHaveLength(3);
  });

  it('offers the methods the configuration switches on', () => {
    expect(offeredTwoFactorMethods(resolveTwoFactorMethods(undefined))).toEqual(['totp']);
    expect(offeredTwoFactorMethods(resolveTwoFactorMethods({ otp: true }))).toEqual(['otp', 'totp']);
    expect(offeredTwoFactorMethods(resolveTwoFactorMethods({ otp: true, totp: false }))).toEqual(['otp']);
  });
});

describe('presentTwoFactorMethods()', () => {
  /**
   * @regression   12.20.1 — Better-Auth offers the e-mail code to every user with 2FA once it is configured. For a user
   *   who set up an authenticator app that replaces the app by the mailbox, which also receives the password reset:
   *   the sign-in must name `totp` alone for them unless `offerToTotpUsers`.
   * @seen-failing Make the filter in `presentTwoFactorMethods()` never apply
   *   (src/core/modules/better-auth/core-better-auth-two-factor.helper.ts) — registered as mutation
   *   `two-factor-methods-name-otp-for-totp-users` in tests/regression-mutations.json.
   */
  it('leaves out the e-mail code for a user with an authenticator app', () => {
    expect(presentTwoFactorMethods(['totp', 'otp'], resolveTwoFactorMethods({ otp: true }))).toEqual(['totp']);
  });

  it('keeps it with offerToTotpUsers, for a user without an app, and while the app is switched off', () => {
    expect(
      presentTwoFactorMethods(['totp', 'otp'], resolveTwoFactorMethods({ otp: { offerToTotpUsers: true } })),
    ).toEqual(['totp', 'otp']);
    expect(presentTwoFactorMethods(['otp'], resolveTwoFactorMethods({ otp: true }))).toEqual(['otp']);
    expect(presentTwoFactorMethods(['otp'], resolveTwoFactorMethods({ otp: true, totp: false }))).toEqual(['otp']);
  });

  it('names only methods it knows', () => {
    expect(presentTwoFactorMethods(undefined, resolveTwoFactorMethods(undefined))).toEqual([]);
    expect(presentTwoFactorMethods(['totp', 'sms', 7], resolveTwoFactorMethods(undefined))).toEqual(['totp']);
  });
});

describe('the two-factor plugin as Better-Auth is constructed with it', () => {
  it("stays as it was without otp and totp — no otpOptions, no totpOptions, Better-Auth's lockout and codes", () => {
    const options = twoFactorPluginOptions(undefined, { sender: async () => undefined });

    expect(options.otpOptions).toBeUndefined();
    expect(options.totpOptions).toBeUndefined();
    // Better-Auth's own defaults, handed over explicitly
    expect(options.accountLockout).toEqual({ durationSeconds: 900, enabled: true, maxFailedAttempts: 10 });
    expect(options.backupCodeOptions).toEqual({ amount: 10, length: 10 });
  });

  it('hands over the configured lockout, backup codes and attempts per code', () => {
    const options = twoFactorPluginOptions(
      { accountLockout: { maxFailedAttempts: 5 }, backupCodes: { length: 16 }, otp: { allowedAttempts: 3 } },
      { sender: async () => undefined },
    );

    expect(options.accountLockout).toEqual({ durationSeconds: 900, enabled: true, maxFailedAttempts: 5 });
    expect(options.backupCodeOptions).toEqual({ amount: 10, length: 16 });
    expect(options.otpOptions.allowedAttempts).toBe(3);
  });

  it('reports a switched-off lockout at boot', () => {
    twoFactorPluginOptions({ accountLockout: false }, { sender: async () => undefined });

    expect(warnings.join('\n')).toContain('accountLockout is switched off');
  });

  it('registers the record plugin only with e-mail codes on', () => {
    const pluginIds = (twoFactor: unknown) =>
      (
        (
          createBetterAuthInstance({
            config: { enabled: true, secret: VALID_SECRET, twoFactor } as any,
            db: fakeDb,
            sendTwoFactorOtpEmail: async () => undefined,
          } as any)!.instance as any
        ).options.plugins as any[]
      ).map((plugin) => plugin?.id);

    expect(pluginIds(undefined)).not.toContain('lt-two-factor-otp-record');
    expect(pluginIds({ otp: true })).toContain('lt-two-factor-otp-record');
  });

  /**
   * @regression   12.20.1 — Better-Auth stores the code in plain text unless told otherwise, and a hash of six digits is
   *   reversed by trying all million. The framework stores it encrypted with the Better-Auth secret.
   * @seen-failing Set `storeOTP: 'plain'` in `buildTwoFactorMethodOptions()`
   *   (src/core/modules/better-auth/better-auth.config.ts) — registered as mutation `two-factor-otp-store-option-plain`
   *   in tests/regression-mutations.json. The stored value itself is pinned by the e2e spec.
   */
  it('wires e-mail codes with the configured digits and period, stored encrypted', () => {
    const options = twoFactorPluginOptions({ otp: { digits: 8, period: 10 } }, { sender: async () => undefined });

    expect(options.otpOptions).toMatchObject({ digits: 8, period: 10, storeOTP: 'encrypted' });
    expect(typeof options.otpOptions.sendOTP).toBe('function');
  });

  it('wires no e-mail codes without a mail sender, and says so', () => {
    const options = twoFactorPluginOptions({ otp: true });

    expect(options.otpOptions).toBeUndefined();
    expect(warnings.join('\n')).toContain('no mail sender is wired');
  });

  /**
   * @regression   12.20.1 — `totp: false` must reach Better-Auth as `totpOptions.disable`, or the authenticator app
   *   stays available while the configuration says it is off.
   * @seen-failing Drop the `totpOptions` assignment from `buildTwoFactorMethodOptions()`
   *   (src/core/modules/better-auth/better-auth.config.ts) — registered as mutation `two-factor-totp-switch-ignored`
   *   in tests/regression-mutations.json.
   */
  it('switches the authenticator app off with totp: false', () => {
    const options = twoFactorPluginOptions({ otp: true, totp: false }, { sender: async () => undefined });

    expect(options.totpOptions).toEqual({ disable: true });
  });

  /**
   * @regression   12.20.1 — the authenticator app off and no e-mail codes leaves every user with 2FA with backup codes
   *   alone; the boot must stop rather than lock them out.
   * @seen-failing Make the check in `buildTwoFactorMethodOptions()` never throw
   *   (src/core/modules/better-auth/better-auth.config.ts) — registered as mutation `two-factor-no-method-boots` in
   *   tests/regression-mutations.json.
   */
  it('refuses to start with neither method', () => {
    expect(() => twoFactorPluginOptions({ totp: false }, { sender: async () => undefined })).toThrow(
      /authenticator app is switched off/,
    );
    expect(() => twoFactorPluginOptions({ otp: true, totp: false })).toThrow(/authenticator app is switched off/);
  });

  it('logs unreadable values once at boot', () => {
    twoFactorPluginOptions({ otp: { digits: 3 } }, { sender: async () => undefined });

    expect(warnings.filter((line) => line.includes('otp.digits'))).toHaveLength(1);
  });
});

describe('sendOTP: who gets a code mailed', () => {
  function sendOtpOf(twoFactor: unknown) {
    const sender = vi.fn(async (_options: any) => undefined);
    const options = twoFactorPluginOptions(twoFactor, { sender });
    return { send: options.otpOptions.sendOTP as (data: any, ctx?: any) => Promise<void>, sender };
  }

  /**
   * @regression   12.20.1 — a user with a verified authenticator app must not get the e-mail code mailed unless
   *   `offerToTotpUsers`: the mailbox also receives the password reset, so the code would replace the app by it.
   * @seen-failing Make the check in `sendOTP` never withhold (src/core/modules/better-auth/better-auth.config.ts) —
   *   registered as mutation `two-factor-otp-sent-to-totp-users` in tests/regression-mutations.json.
   */
  it('withholds the code from a user with a verified authenticator app', async () => {
    const { send, sender } = sendOtpOf({ otp: true });
    const { ctx, findOne } = contextWith({ userId: USER.id, verified: true });

    await send({ otp: '123456', user: USER }, ctx);

    expect(sender).not.toHaveBeenCalled();
    expect(findOne).toHaveBeenCalledWith({ model: 'twoFactor', where: [{ field: 'userId', value: USER.id }] });
    expect(warnings.join('\n')).toContain('the account uses an authenticator app');
    expect(warnings.join('\n'), 'the code never reaches a log line').not.toContain('123456');
  });

  it('mails it to a user without an app, or whose app was never verified', async () => {
    for (const row of [null, { userId: USER.id, verified: false }]) {
      const { send, sender } = sendOtpOf({ otp: { period: 5 } });

      await send({ otp: '654321', user: USER }, contextWith(row).ctx);

      expect(sender).toHaveBeenCalledWith({ expiresInMinutes: 5, otp: '654321', user: USER });
    }
  });

  it('mails it to a user with an app with offerToTotpUsers, or while the app is switched off', async () => {
    for (const twoFactor of [{ otp: { offerToTotpUsers: true } }, { otp: true, totp: false }]) {
      const { send, sender } = sendOtpOf(twoFactor);

      await send({ otp: '111111', user: USER }, contextWith({ userId: USER.id, verified: true }).ctx);

      expect(sender).toHaveBeenCalledTimes(1);
    }
  });

  /**
   * @regression   12.20.1 — a locked account must not keep receiving codes: send-otp itself checks no lockout, so every
   *   request during the lock mailed the user.
   * @seen-failing Make `isTwoFactorRecordLocked()` never report a lock (src/core/modules/better-auth/better-auth.config.ts)
   *   — registered as mutation `two-factor-otp-mailed-while-locked` in tests/regression-mutations.json.
   */
  it('withholds the code from a locked account, and mails it once the lock is over', async () => {
    const { send, sender } = sendOtpOf({ otp: true });

    await send(
      { otp: '444444', user: USER },
      contextWith({ lockedUntil: new Date(Date.now() + 60_000), userId: USER.id, verified: false }).ctx,
    );
    expect(sender).not.toHaveBeenCalled();
    expect(warnings.join('\n')).toContain('temporarily locked');

    await send(
      { otp: '555555', user: USER },
      contextWith({ lockedUntil: new Date(Date.now() - 1000), userId: USER.id, verified: false }).ctx,
    );
    expect(sender).toHaveBeenCalledTimes(1);
  });

  /**
   * @regression   12.20.1 — a user who has 2FA by e-mail code but no two-factor record (enabled before 12.20.1, or through
   *   a project's own plugin) had no account lockout; the record is created before the code is mailed.
   * @seen-failing Drop the record creation from `sendOTP` (src/core/modules/better-auth/better-auth.config.ts) —
   *   registered as mutation `two-factor-otp-record-not-repaired` in tests/regression-mutations.json.
   */
  it('creates the missing record of a user with 2FA before mailing, unverified and encrypted', async () => {
    const { send, sender } = sendOtpOf({ otp: true });
    const { create, ctx } = contextWith(null);

    await send({ otp: '666666', user: { ...USER, twoFactorEnabled: true } }, ctx);

    expect(create).toHaveBeenCalledTimes(1);
    const { data, model } = create.mock.calls[0][0];
    expect(model).toBe('twoFactor');
    expect(data).toMatchObject({ userId: USER.id, verified: false });
    expect(typeof data.secret).toBe('string');
    expect(data.backupCodes).not.toBe('[]');
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('keys the record by the user id and reads the state a parallel request left behind', async () => {
    const { send, sender } = sendOtpOf({ otp: true });
    const { create, ctx, findOne } = contextWith(null);
    // The parallel request created the record between this one's read and its insert, and it is locked by now
    create.mockRejectedValueOnce(new Error('duplicate key'));
    findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ lockedUntil: new Date(Date.now() + 60_000), userId: USER.id, verified: false });

    await send({ otp: '888888', user: { ...USER, twoFactorEnabled: true } }, ctx);

    expect(create.mock.calls[0][0]).toMatchObject({ data: { id: USER.id }, forceAllowId: true });
    expect(sender, 'the lock of the record that won applies').not.toHaveBeenCalled();
  });

  it('mails no code when the record can neither be created nor found', async () => {
    const { send, sender } = sendOtpOf({ otp: true });
    const { create, ctx } = contextWith(null);
    create.mockRejectedValueOnce(new Error('database down'));

    await expect(send({ otp: '999999', user: { ...USER, twoFactorEnabled: true } }, ctx)).rejects.toThrow(
      'database down',
    );
    expect(sender).not.toHaveBeenCalled();
  });

  it('creates no record for a user who has not enabled 2FA yet', async () => {
    const { send, sender } = sendOtpOf({ otp: true });
    const { create, ctx } = contextWith(null);

    await send({ otp: '777777', user: { ...USER, twoFactorEnabled: false } }, ctx);

    expect(create).not.toHaveBeenCalled();
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('withholds it when it cannot tell, and never throws on a failed send', async () => {
    const withoutAdapter = sendOtpOf({ otp: true });
    await withoutAdapter.send({ otp: '222222', user: USER }, undefined);
    expect(withoutAdapter.sender).not.toHaveBeenCalled();

    const options = twoFactorPluginOptions(
      { otp: true },
      {
        sender: async () => {
          throw new Error('SMTP down');
        },
      },
    );
    await expect(options.otpOptions.sendOTP({ otp: '333333', user: USER }, contextWith(null).ctx)).resolves.toBe(
      undefined,
    );
    expect(errors.join('\n')).toContain('SMTP down');
    expect(errors.join('\n')).not.toContain('333333');
  });
});

describe('the strict rate limit', () => {
  /**
   * @regression   12.20.1 — `send-otp` mails a code and `verify-otp` checks one; both belong on the halved limit of
   *   `betterAuth.rateLimit` like sign-in.
   * @seen-failing Remove the two routes from the default `strictEndpoints`
   *   (src/core/modules/better-auth/core-better-auth-rate-limiter.service.ts) — registered as mutation
   *   `two-factor-otp-rate-limit-not-strict` in tests/regression-mutations.json.
   */
  it('halves the limit on send-otp and verify-otp', async () => {
    const limiter = new CoreBetterAuthRateLimiter();
    limiter.configure({ max: 10 });

    expect((await limiter.check('203.0.113.7', '/two-factor/send-otp')).limit).toBe(5);
    expect((await limiter.check('203.0.113.7', '/two-factor/verify-otp')).limit).toBe(5);
    expect((await limiter.check('203.0.113.7', '/two-factor/get-totp-uri')).limit).toBe(10);
  });
});

describe('CoreBetterAuthEmailVerificationService.sendTwoFactorOtpEmail()', () => {
  function createService(opts: { brevoResult?: null | object; locale?: string; otp?: unknown } = {}) {
    const sendMailSmtp = vi.fn(async (_to: string, _subject: string, _payload: Record<string, any>) => ({
      messageId: 'smtp',
    }));
    const sendMailBrevo = vi.fn(async () =>
      opts.brevoResult === undefined ? { messageId: 'brevo' } : opts.brevoResult,
    );
    const configService = {
      getFastButReadOnly: (key: string) => {
        if (key === 'betterAuth.emailVerification') return { appName: 'Acme', locale: opts.locale ?? 'en' };
        if (key === 'betterAuth.twoFactor') return { otp: opts.otp ?? true };
        if (key === 'env') return 'local';
        return undefined;
      },
    } as any;
    const service = new CoreBetterAuthEmailVerificationService(
      configService,
      { sendMail: sendMailSmtp } as any,
      undefined,
      { sendMail: sendMailBrevo } as any,
      undefined,
    );
    return { sendMailBrevo, sendMailSmtp, service };
  }

  it('mails the code through SMTP with the framework template', async () => {
    const { sendMailBrevo, sendMailSmtp, service } = createService();

    await service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });

    expect(sendMailBrevo).not.toHaveBeenCalled();
    expect(sendMailSmtp).toHaveBeenCalledTimes(1);
    const [to, subject, payload] = sendMailSmtp.mock.calls[0];
    expect(to).toBe(USER.email);
    expect(subject).toBe('Acme - Your sign-in code');
    expect(payload.html).toContain('482913');
    expect(payload.html).toContain('3 minutes');
  });

  it('writes the German subject and template for locale de', async () => {
    const { sendMailSmtp, service } = createService({ locale: 'de' });

    await service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });

    const [, subject, payload] = sendMailSmtp.mock.calls[0];
    expect(subject).toBe('Acme - Dein Anmeldecode');
    expect(payload.html).toContain('3 Minuten');
  });

  it('uses the Brevo template when configured, and falls back to SMTP when Brevo fails', async () => {
    const brevo = createService({ otp: { brevoTemplateId: 77 } });
    await brevo.service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });
    expect(brevo.sendMailBrevo).toHaveBeenCalledWith(USER.email, 77, {
      appName: 'Acme',
      code: '482913',
      expiresInMinutes: 3,
      name: USER.name,
    });
    expect(brevo.sendMailSmtp).not.toHaveBeenCalled();

    const failing = createService({ brevoResult: null, otp: { brevoTemplateId: 77 } });
    await failing.service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });
    expect(failing.sendMailSmtp).toHaveBeenCalledTimes(1);
  });

  it('prints the code locally on its own development line only', async () => {
    // The unit runner's NODE_ENV is `test`, which the development line does not count as local
    vi.stubEnv('NODE_ENV', 'local');
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { service } = createService();

      await service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });

      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.startsWith('[TWO-FACTOR CODE]') && line.endsWith('Code: 482913'))).toBe(true);
      expect([...warnings, ...errors].join('\n')).not.toContain('482913');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prints no code outside a local environment', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { service } = createService();

      await service.sendTwoFactorOtpEmail({ expiresInMinutes: 3, otp: '482913', user: USER });

      expect(log.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain('482913');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
