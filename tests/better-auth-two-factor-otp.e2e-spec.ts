/**
 * Two-factor sign-in codes by e-mail (`betterAuth.twoFactor.otp`, 12.20.1), over HTTP against the assembled stack.
 *
 * A user enables 2FA with `method: 'otp'`, signs in, asks for a code, gets it by mail and finishes the sign-in with it.
 * The code is stored encrypted, never as itself. Enabling it gives the user the two-factor record Better-Auth keeps its
 * account lockout and backup codes on, so both apply to e-mail-only users too. A user who set up an authenticator app is
 * asked for the app alone and gets no code mailed. The configuration cases live in
 * `tests/unit/better-auth-two-factor-otp.spec.ts`.
 */
import { Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreBetterAuthModule, CoreBetterAuthService, CorePersistenceModule, EmailService } from '../src';
import { ConfigService } from '../src/core/common/services/config.service';
import { User, UserSchema } from '../src/server/modules/user/user.model';
import { apiTokenIamConfig, bootApiTokenIamApp } from './helpers/api-token-e2e.helpers';
import { captureExpectedLogs } from './helpers/expected-log-output';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

describe('Two-factor codes by e-mail (e2e)', () => {
  let app: NestExpressApplication;
  let iamDb: IamTestDb;
  let previousConfig: any;
  /** Every mail the stack handed to EmailService, by recipient */
  const mails: { code?: string; subject: string; to: string }[] = [];
  const stamp = Date.now();
  const password = 'TwoFactorOtp123!';
  const otpEmail = `two-factor-otp-${stamp}@test.com`;
  const totpEmail = `two-factor-totp-${stamp}@test.com`;
  const lockEmail = `two-factor-lock-${stamp}@test.com`;
  const repairEmail = `two-factor-repair-${stamp}@test.com`;
  const parallelEmail = `two-factor-parallel-${stamp}@test.com`;
  const allEmails = [otpEmail, totpEmail, lockEmail, repairEmail, parallelEmail];

  /** Better-Auth's own context: its adapter reads the stored state on every database */
  const betterAuthContext = async (): Promise<any> => (app.get(CoreBetterAuthService).getInstance() as any).$context;

  async function betterAuthUserId(email: string): Promise<string> {
    const user = await (
      await betterAuthContext()
    ).adapter.findOne({
      model: 'user',
      where: [{ field: 'email', value: email }],
    });
    expect(user?.id, `the Better-Auth user of ${email}`).toBeTruthy();
    return user.id;
  }

  async function twoFactorRecord(email: string): Promise<any> {
    return (await betterAuthContext()).adapter.findOne({
      model: 'twoFactor',
      where: [{ field: 'userId', value: await betterAuthUserId(email) }],
    });
  }

  /** Enable 2FA by e-mail code for `email`; the answer of two-factor/enable */
  async function enableOtp(email: string): Promise<any> {
    const token = await signInToken(email);
    const enable = await http()
      .post('/iam/two-factor/enable')
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'otp', password })
      .expect(200);
    expect(enable.body.method).toBe('otp');
    return enable.body;
  }

  /** A pending sign-in with a fresh code mailed; the cookies and the code */
  async function pendingWithCode(email: string): Promise<{ code: string; cookies: string }> {
    const pending = await signInPending(email);
    await http().post('/iam/two-factor/send-otp').set('Cookie', pending.cookies).send({}).expect(200);
    return { code: lastCodeFor(email), cookies: pending.cookies };
  }

  const verifyOtp = (cookies: string, code: string) =>
    http().post('/iam/two-factor/verify-otp').set('Cookie', cookies).send({ code });

  const http = () => request(app.getHttpServer());

  const cookiesOf = (response: request.Response): string =>
    ([] as string[])
      .concat(response.headers['set-cookie'] ?? [])
      .map((cookie) => cookie.split(';')[0])
      .join('; ');

  async function signUp(email: string): Promise<void> {
    await http()
      .post('/iam/sign-up/email')
      .send({ email, name: 'Two Factor', password, termsAndPrivacyAccepted: true })
      .expect(201);
  }

  /** A sign-in without a pending second factor: the bearer token of the session */
  async function signInToken(email: string): Promise<string> {
    const response = await http().post('/iam/sign-in/email').send({ email, password }).expect(200);
    expect(response.body.requiresTwoFactor, 'no second factor yet').toBeFalsy();
    return response.body.token;
  }

  /** A sign-in that asks for the second factor: the body and the pending two-factor cookie */
  async function signInPending(email: string): Promise<{ body: any; cookies: string }> {
    const response = await http().post('/iam/sign-in/email').send({ email, password }).expect(200);
    expect(response.body.requiresTwoFactor, 'the sign-in asks for the second factor').toBe(true);
    const cookies = cookiesOf(response);
    expect(cookies, 'the pending two-factor cookie').toContain('two_factor');
    return { body: response.body, cookies };
  }

  /** The code of the last mail to `email` */
  function lastCodeFor(email: string): string {
    const mail = mails.filter((entry) => entry.to === email).at(-1);
    expect(mail, `a code mail to ${email}`).toBeDefined();
    expect(mail!.code, 'the mail carries a six-digit code').toMatch(/^\d{6}$/);
    return mail!.code!;
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const base = apiTokenIamConfig('two-factor-otp', {});
    const config = {
      ...base,
      betterAuth: { ...base.betterAuth, twoFactor: { ...base.betterAuth?.twoFactor, otp: true } },
    };
    app = await bootApiTokenIamApp(config, {
      imports: [CorePersistenceModule.forFeature([{ model: User, name: User.name, schema: UserSchema }])],
    });
    iamDb = await openIamTestDb(config.mongoose.uri);
    for (const email of allEmails) {
      await signUp(email);
    }
  });

  // In beforeEach, not beforeAll: the runner restores every mock before each test (`restoreMocks: true`)
  beforeEach(() => {
    // The code from the template data (a project template, as here) or from the rendered framework template
    vi.spyOn(app.get(EmailService), 'sendMail').mockImplementation((async (
      to: string,
      subject: string,
      options: { html?: string; templateData?: { code?: string } },
    ) => {
      const code = options?.templateData?.code ?? String(options?.html ?? '').match(/>\s*(\d{6})\s*</)?.[1];
      mails.push({ code, subject, to });
      return { messageId: 'two-factor-otp-test' };
    }) as never);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    for (const email of allEmails) {
      await iamDb?.deleteUsers({ email });
    }
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('names both methods in GET /iam/features', async () => {
    const response = await http().get('/iam/features').expect(200);

    expect(response.body.twoFactorMethods).toEqual(['otp', 'totp']);
  });

  /**
   * @regression   12.20.1 — Better-Auth stores the code in plain text unless told otherwise; a database read would hand
   *   out every pending code. The stored value must not contain the code the mail carried.
   * @seen-failing Set `storeOTP: 'plain'` in `buildTwoFactorMethodOptions()`
   *   (src/core/modules/better-auth/better-auth.config.ts) — registered as mutation `two-factor-otp-stored-plain` in
   *   tests/regression-mutations.json.
   */
  it('enables 2FA by e-mail code and completes a sign-in with the mailed code, stored encrypted', async () => {
    await enableOtp(otpEmail);

    const pending = await signInPending(otpEmail);
    expect(pending.body.twoFactorMethods).toEqual(['otp']);

    const sent = await http().post('/iam/two-factor/send-otp').set('Cookie', pending.cookies).send({}).expect(200);
    expect(sent.body.status).toBe(true);
    const code = lastCodeFor(otpEmail);

    // The stored value, read through Better-Auth's own adapter so it holds on every database
    const context: any = await (app.get(CoreBetterAuthService).getInstance() as any).$context;
    const stored: { identifier: string; value: string }[] = await context.adapter.findMany({
      model: 'verification',
      where: [{ field: 'identifier', operator: 'starts_with', value: '2fa-otp-' }],
    });
    expect(stored.length, 'a pending code is stored').toBeGreaterThan(0);
    for (const row of stored) {
      expect(row.value.split(':')[0], 'the stored value is not the code').not.toBe(code);
      expect(row.value).not.toContain(code);
    }

    const wrongCode = code === '000000' ? '111111' : '000000';
    // Better-Auth may report the refused attempt as an error
    captureExpectedLogs();
    const wrong = await http()
      .post('/iam/two-factor/verify-otp')
      .set('Cookie', pending.cookies)
      .send({ code: wrongCode });
    expect(wrong.status, 'a wrong code is refused').toBeGreaterThanOrEqual(400);
    expect(wrong.status).toBeLessThan(500);
    expect(cookiesOf(wrong)).not.toContain('session_token=');

    const verified = await http()
      .post('/iam/two-factor/verify-otp')
      .set('Cookie', pending.cookies)
      .send({ code })
      .expect(200);
    expect(verified.body.user?.email ?? verified.body.user?.id, 'the code completes the sign-in').toBeTruthy();
    expect(cookiesOf(verified), 'the sign-in sets the session cookie').toContain('session_token=');
  });

  /**
   * @regression   12.20.1 — Better-Auth keeps no two-factor record for a user who enables `method: 'otp'`, and its account
   *   lockout and backup codes live on that record: an e-mail-only user had neither. Enabling now creates it (unverified,
   *   so no authenticator app is offered) and answers with backup codes that sign in.
   * @seen-failing Make the record plugin's hook return early (`twoFactorOtpRecordPlugin()` in
   *   src/core/modules/better-auth/better-auth.config.ts) — registered as mutation
   *   `two-factor-otp-enable-without-record` in tests/regression-mutations.json.
   */
  it('gives an e-mail-only user an unverified record and backup codes that sign in', async () => {
    const enabled = await enableOtp(repairEmail);
    expect(enabled.backupCodes, 'two-factor/enable answers with backup codes').toHaveLength(10);
    for (const code of enabled.backupCodes) {
      expect(code).toMatch(/^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$/);
    }
    const record = await twoFactorRecord(repairEmail);
    expect(record, 'the record exists').toBeTruthy();
    expect(record.verified, 'unverified: no authenticator app').toBe(false);
    expect(record.backupCodes).not.toContain(enabled.backupCodes[0]);

    const pending = await signInPending(repairEmail);
    expect(pending.body.twoFactorMethods, 'no app offered').toEqual(['otp']);
    const viaBackupCode = await http()
      .post('/iam/two-factor/verify-backup-code')
      .set('Cookie', pending.cookies)
      .send({ code: enabled.backupCodes[0] })
      .expect(200);
    expect(cookiesOf(viaBackupCode), 'a backup code completes the sign-in').toContain('session_token=');
  });

  /**
   * @regression   12.20.1 — the account lockout must count an e-mail-only user's failed codes: ten in a row lock the
   *   account, and a locked account gets no further code mailed.
   * @seen-failing Hand the plugin a switched-off lockout in `buildTwoFactorMethodOptions()`
   *   (src/core/modules/better-auth/better-auth.config.ts) — registered as mutation `two-factor-lockout-not-enforced` in
   *   tests/regression-mutations.json.
   */
  it('locks an e-mail-only account after ten failed codes and mails it no code while locked', async () => {
    await enableOtp(lockEmail);
    captureExpectedLogs();

    const first = await pendingWithCode(lockEmail);
    const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect((await verifyOtp(first.cookies, wrongFor(first.code))).status, `attempt ${attempt}`).toBe(401);
    }
    // Five attempts per code: the sixth asks for a new code and is not counted
    expect((await verifyOtp(first.cookies, wrongFor(first.code))).status).toBe(400);

    await http().post('/iam/two-factor/send-otp').set('Cookie', first.cookies).send({}).expect(200);
    const second = lastCodeFor(lockEmail);
    for (let attempt = 6; attempt <= 10; attempt++) {
      expect((await verifyOtp(first.cookies, wrongFor(second))).status, `attempt ${attempt}`).toBe(401);
    }

    const locked = await verifyOtp(first.cookies, second);
    expect(locked.status, 'the right code is refused while locked').toBe(429);
    expect(locked.body.code ?? locked.body.message).toMatch(/LOCKED/i);

    const before = mails.filter((mail) => mail.to === lockEmail).length;
    await http().post('/iam/two-factor/send-otp').set('Cookie', first.cookies).send({}).expect(200);
    expect(mails.filter((mail) => mail.to === lockEmail).length, 'no code mailed while locked').toBe(before);
  });

  /**
   * @regression   12.20.1 — a user with 2FA by e-mail code but no record (enabled before 12.20.1) gets one at the next
   *   send-otp, before the code is mailed; a later authenticator app updates that record.
   * @seen-failing Drop the record creation from `sendOTP` (src/core/modules/better-auth/better-auth.config.ts) —
   *   registered as mutation `two-factor-otp-missing-record-kept` in tests/regression-mutations.json.
   */
  it('creates the missing record at the next code, and keeps working when the user adds an app later', async () => {
    // The state of a user who enabled the e-mail code before 12.20.1: 2FA on, no record
    const context = await betterAuthContext();
    await context.adapter.deleteMany({
      model: 'twoFactor',
      where: [{ field: 'userId', value: await betterAuthUserId(repairEmail) }],
    });
    expect(await twoFactorRecord(repairEmail)).toBeNull();

    const { code, cookies } = await pendingWithCode(repairEmail);
    const repaired = await twoFactorRecord(repairEmail);
    expect(repaired, 'the record is back').toBeTruthy();
    expect(repaired.verified).toBe(false);
    await verifyOtp(cookies, code).expect(200);

    // The authenticator app on top: two-factor/enable without method updates the unverified record
    // 2FA is on, so the session for the app setup comes from a sign-in finished with a code
    const again = await pendingWithCode(repairEmail);
    const token: string = (await verifyOtp(again.cookies, again.code).expect(200)).body.token;
    const enableApp = await http()
      .post('/iam/two-factor/enable')
      .set('Authorization', `Bearer ${token}`)
      .send({ password })
      .expect(200);
    const secret = String(enableApp.body.totpURI).match(/secret=([A-Z2-7]+)/i)?.[1] as string;
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    });
    await http()
      .post('/iam/two-factor/verify-totp')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: totp.generate() })
      .expect(200);
    expect((await twoFactorRecord(repairEmail)).verified).toBe(true);
    expect((await signInPending(repairEmail)).body.twoFactorMethods).toEqual(['totp']);
  });

  /**
   * @regression   12.20.1 review — parallel send-otp requests of a user without a record each created one. Better-Auth's
   *   lockout counts per record, so an attacker with the password got ten attempts per record instead of ten.
   * @seen-failing Drop the fixed id from `createTwoFactorRecord()` (src/core/modules/better-auth/better-auth.config.ts)
   *   — registered as mutation `two-factor-record-not-unique` in tests/regression-mutations.json.
   */
  it('keeps one record per user when many codes are requested in parallel', async () => {
    await enableOtp(parallelEmail);
    const context = await betterAuthContext();
    const where = [{ field: 'userId', value: await betterAuthUserId(parallelEmail) }];
    await context.adapter.deleteMany({ model: 'twoFactor', where });
    const pending = await signInPending(parallelEmail);

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => http().post('/iam/two-factor/send-otp').set('Cookie', pending.cookies).send({})),
    );

    expect(answers.map((answer) => answer.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(await context.adapter.findMany({ model: 'twoFactor', where })).toHaveLength(1);
  });

  /**
   * @regression   12.20.1 — for a user with an authenticator app the e-mail code would replace the app by the mailbox,
   *   which also receives the password reset. The sign-in names the app alone, and send-otp mails no code.
   * @seen-failing Hand Better-Auth's `twoFactorMethods` through unfiltered in `CoreBetterAuthController.signIn()`
   *   (src/core/modules/better-auth/core-better-auth.controller.ts) — registered as mutation
   *   `two-factor-sign-in-methods-unfiltered` in tests/regression-mutations.json;
   *   or drop the existing-record check from `twoFactorOtpRecordPlugin()` — mutation `two-factor-otp-replaces-app-record`.
   */
  it('asks a user with an authenticator app for the app alone and mails them no code', async () => {
    const token = await signInToken(totpEmail);
    const enable = await http()
      .post('/iam/two-factor/enable')
      .set('Authorization', `Bearer ${token}`)
      .send({ password })
      .expect(200);
    const secret = String(enable.body.totpURI).match(/secret=([A-Z2-7]+)/i)?.[1] as string;
    expect(secret, 'enable returns a TOTP secret').toBeTruthy();
    const totp = new OTPAuth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    });
    await http()
      .post('/iam/two-factor/verify-totp')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: totp.generate() })
      .expect(200);

    const pending = await signInPending(totpEmail);
    expect(pending.body.twoFactorMethods).toEqual(['totp']);

    const before = mails.filter((mail) => mail.to === totpEmail).length;
    const withheld: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(((message: unknown) => {
      withheld.push(String(message));
    }) as never);
    await http().post('/iam/two-factor/send-otp').set('Cookie', pending.cookies).send({}).expect(200);
    expect(mails.filter((mail) => mail.to === totpEmail).length, 'no code mailed to an app user').toBe(before);
    expect(withheld.join('\n')).toContain('the account uses an authenticator app');

    // The app still finishes the sign-in
    const signedIn = await http()
      .post('/iam/two-factor/verify-totp')
      .set('Cookie', pending.cookies)
      .send({ code: totp.generate() })
      .expect(200);

    // Enabling the e-mail code on top must not replace the app: a second, unverified record next to the app's would make
    // the sign-in offer the mailbox instead. The fixed id does not prevent it — Better-Auth's app record has its own
    const enableOnTop = await http()
      .post('/iam/two-factor/enable')
      .set('Authorization', `Bearer ${signedIn.body.token}`)
      .send({ method: 'otp', password })
      .expect(200);
    expect(enableOnTop.body.method).toBe('otp');
    expect(enableOnTop.body, 'the existing backup codes stay').not.toHaveProperty('backupCodes');
    const records: { verified: boolean }[] = await (
      await betterAuthContext()
    ).adapter.findMany({
      model: 'twoFactor',
      where: [{ field: 'userId', value: await betterAuthUserId(totpEmail) }],
    });
    expect(records.map((record) => record.verified)).toEqual([true]);
    expect((await signInPending(totpEmail)).body.twoFactorMethods).toEqual(['totp']);
  });
});
