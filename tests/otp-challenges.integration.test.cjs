'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Pool } = require('pg');
const Redis = require('ioredis');

const databaseUrl = process.env.RENIVET_TEST_DATABASE_URL;
const redisUrl = process.env.RENIVET_TEST_REDIS_URL;
const enabled = Boolean(databaseUrl && redisUrl && process.env.RENIVET_TEST_SERVICES_DISPOSABLE === '1');

function assertLoopback(url, expectedPath, expectedUser) {
  const parsed = new URL(url);
  assert.ok(['localhost', '127.0.0.1', '::1'].includes(parsed.hostname), 'integration tests require loopback services');
  assert.equal(parsed.pathname, expectedPath);
  if (expectedUser) assert.equal(parsed.username, expectedUser);
}

test('REN2-22/23/129 OTP verification, email sign-in, and account recovery HTTP/PostgreSQL/Postman acceptance', { skip: enabled ? false : 'requires explicitly declared disposable PostgreSQL 16 and Redis services', timeout: 120000 }, async () => {
  assertLoopback(databaseUrl, '/renivet_ci', 'renivet_ci');
  assertLoopback(redisUrl, '/15');
  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.AUTH_RATE_LIMIT_HMAC_KEY = 'synthetic-otp-integration-rate-key-not-a-secret-0000';
  process.env.AUTH_CSRF_HMAC_KEY = 'synthetic-otp-integration-csrf-key-not-a-secret-00000000';
  process.env.AUTH_ALLOWED_ORIGINS = 'http://127.0.0.1:3000';
  process.env.AUTH_CHALLENGE_HMAC_KEY = 'synthetic-otp-integration-proof-key-not-a-secret-0000';

  const { NestFactory } = require('@nestjs/core');
  const { FastifyAdapter } = require('@nestjs/platform-fastify');
  const { AppModule } = require('../dist/app.module');
    const { OtpChallengeService, makeOtpProof } = require('../dist/modules/identity/otp-challenge.service');
    const { PasswordHashService } = require('../dist/modules/identity/passwords');
  const pool = new Pool({ connectionString: databaseUrl });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 1_000 });
  const token = randomUUID();
  const emails = ['postman', 'wrong', 'expired', 'changed', 'concurrent', 'provider', 'email-login', 'email-login-postman', 'provider-extra'].map((label) => `${label}-${token}@example.test`);
  // Only seed verification fixtures here. Login and provider-failure users are inserted separately.
  const pendingEmails = emails.slice(0, 6);
  const recoveryEmail = `recovery-${token}@example.test`;
  const sent = [];
  let providerFails = false;
  const fakeDelivery = {
    available: true,
    async send(message) {
      if (providerFails) throw new Error('synthetic provider fault');
      sent.push(message);
    },
  };
  const server = require('node:net').createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  let app;
  let userIds = [];

  try {
    const version = await pool.query('SHOW server_version_num');
    assert.ok(Number(version.rows[0].server_version_num) >= 160000 && Number(version.rows[0].server_version_num) < 170000, 'requires disposable PostgreSQL 16');
    await redis.ping();
    const seeded = await pool.query(
      `INSERT INTO identity.users (email, state) SELECT contact.email, 'pending_verification' FROM unnest($1::text[]) AS contact(email) RETURNING id, email`,
      [pendingEmails],
    );
    // PostgreSQL RETURNING does not promise the input array order.
    const seededIdsByEmail = new Map(seeded.rows.map((row) => [row.email, row.id]));
    userIds = pendingEmails.map((email) => seededIdsByEmail.get(email));
    assert.ok(userIds.every(Boolean), 'each verification fixture must have its own seeded identity');
    const recoverySeed = await pool.query(
      `INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, 'active', now()) RETURNING id`,
      [recoveryEmail],
    );
    const recoveryUserId = recoverySeed.rows[0].id;
    userIds.push(recoveryUserId);
    const emailLoginSeed = await pool.query(
      "INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, 'active', now()) RETURNING id",
      [emails[6]],
    );
    const emailLoginUserId = emailLoginSeed.rows[0].id;
    userIds.push(emailLoginUserId);
    const postmanEmailLoginSeed = await pool.query(
      "INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, 'active', now()) RETURNING id",
      [emails[7]],
    );
    userIds.push(postmanEmailLoginSeed.rows[0].id);
    const oldPassword = 'synthetic old recovery passphrase';
    const newPassword = 'long-reset-password-2026';
    const oldPasswordHash = await new PasswordHashService().hash(oldPassword);
    await pool.query(`INSERT INTO identity.user_credentials (user_id, password_hash, credential_version) VALUES ($1, $2, 1)`, [recoveryUserId, oldPasswordHash]);
    const existingRecoverySession = 'R'.repeat(43);
    const oldSessionHash = require('node:crypto').createHash('sha256').update(existingRecoverySession).digest('hex');
    await pool.query(`INSERT INTO identity.user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`, [recoveryUserId, oldSessionHash]);
    const phone = `+1415${token.replace(/\D/g, '').padEnd(10, '0').slice(0, 10)}`;
    const phoneSeed = await pool.query("INSERT INTO identity.users (phone,state) VALUES ($1,'pending_verification') RETURNING id", [phone]);
    userIds.push(phoneSeed.rows[0].id);
    const inactivePhone = `+1416${token.replace(/\D/g, '').padEnd(10, '0').slice(0, 10)}`;
    assert.notEqual(inactivePhone, phone, 'inactive and active phone-login cases must use separate rate-limit identities');
    const inactivePhoneSeed = await pool.query(
      "INSERT INTO identity.users (phone,state,phone_verified_at) VALUES ($1,'pending_verification',now()) RETURNING id",
      [inactivePhone],
    );
    userIds.push(inactivePhoneSeed.rows[0].id);

    app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: false });
    app.setGlobalPrefix('api/v1');
    await app.listen(port, '127.0.0.1');
    const base = `http://127.0.0.1:${port}/api/v1`;
    const challengeService = app.get(OtpChallengeService);
    challengeService.delivery = fakeDelivery;
    challengeService.options.codeGenerator = () => '123456';

    const identityRepository = app.get(require('../dist/modules/identity/identity.repository').IdentityRepository);
    const replacementIds = [randomUUID(), randomUUID()];
    await Promise.all(replacementIds.map((id) => identityRepository.issue({
      id, userId: userIds[1], kind: 'email:email_verification', codeHash: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 300_000), destination: emails[1],
    })));
    const activeAfterConcurrentIssue = await pool.query(
      `SELECT id FROM identity.auth_challenges WHERE user_id=$1 AND kind='email:email_verification' AND consumed_at IS NULL AND expires_at > now()`,
      [userIds[1]],
    );
    assert.equal(activeAfterConcurrentIssue.rowCount, 1, 'concurrent issue requests leave only one active challenge');
    const priorActiveId = activeAfterConcurrentIssue.rows[0].id;
    await identityRepository.issue({
      id: randomUUID(), userId: userIds[1], kind: 'email:email_verification', codeHash: 'b'.repeat(64),
      expiresAt: new Date(Date.now() + 300_000), destination: emails[1],
    });
    const replaced = await pool.query('SELECT consumed_at FROM identity.auth_challenges WHERE id=$1', [priorActiveId]);
    assert.ok(replaced.rows[0].consumed_at, 'issuing a replacement consumes the previous active challenge');

    const postmanEnvironment = { ...process.env };
    delete postmanEnvironment.POSTMAN_API_KEY;
    for (const key of Object.keys(postmanEnvironment)) if (/^(https?_proxy|all_proxy)$/i.test(key)) delete postmanEnvironment[key];
    postmanEnvironment.NO_PROXY = 'localhost,127.0.0.1,::1';
    postmanEnvironment.no_proxy = postmanEnvironment.NO_PROXY;
    const cliArgs = [
      'run', 'postman/collections/renivet-backend-otp.postman_collection.json',
      '--env-var', `apiBaseUrl=${base}`,
      '--env-var', `otpDestination=${emails[0]}`,
      '--env-var', `emailLogin=${emails[7]}`,
      '--env-var', 'otpCode=123456',
      '--env-var', `recoveryEmail=${recoveryEmail}`,
      '--env-var', `recoveryPassword=${newPassword}`,
      '--env-var', `unknownRecoveryEmail=unknown-recovery-${token}@example.test`,
      '--reporters', 'cli', '--timeout-request', '10000', '--timeout', '45000',
    ];
    const postmanRun = await new Promise((resolve, reject) => {
      const cli = spawn('newman', cliArgs, { env: postmanEnvironment, windowsHide: true, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      cli.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
      cli.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => { cli.kill(); reject(new Error(`Newman timed out.\n${stdout}\n${stderr}`)); }, 45_000);
      cli.once('error', (error) => { clearTimeout(timer); reject(new Error(`Newman could not start: ${error.message}`)); });
      cli.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    assert.equal(postmanRun.code, 0, `OTP Newman collection failed:\n${postmanRun.stdout}\n${postmanRun.stderr}`);
    assert.match(postmanRun.stdout, /assertions/i);
    const postmanUser = await pool.query('SELECT email_verified_at, state FROM identity.users WHERE id=$1', [userIds[0]]);
    assert.ok(postmanUser.rows[0].email_verified_at);
    assert.equal(postmanUser.rows[0].state, 'active');
    const recoveredCredential = await pool.query(`SELECT password_hash FROM identity.user_credentials WHERE user_id=$1 AND disabled_at IS NULL`, [recoveryUserId]);
    assert.equal(await require('argon2').verify(recoveredCredential.rows[0].password_hash, newPassword), true, 'recovery must replace the Argon2id credential');
    assert.equal(await require('argon2').verify(recoveredCredential.rows[0].password_hash, oldPassword), false, 'old password must stop working after recovery');
    const recoveredSession = await pool.query('SELECT revoked_at FROM identity.user_sessions WHERE token_hash=$1', [oldSessionHash]);
    assert.ok(recoveredSession.rows[0].revoked_at, 'recovery must revoke every prior session');
    const storedProof = await pool.query('SELECT code_hash FROM identity.auth_challenges WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userIds[0]]);
    assert.match(storedProof.rows[0].code_hash, /^[a-f0-9]{64}$/);
    assert.notEqual(storedProof.rows[0].code_hash, '123456', 'PostgreSQL must not store the raw OTP');

    const phoneIssued = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'phone', purpose: 'phone_verification', destination: phone }),
    });
    assert.equal(phoneIssued.status, 202);
    const phoneChallenge = await phoneIssued.json();
    assert.equal(sent.at(-1).channel, 'phone');
    const phoneVerified = await fetch(`${base}/auth/challenges/${phoneChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'phone_verification', code: '123456' }),
    });
    assert.equal(phoneVerified.status, 200);
    const phoneState = await pool.query('SELECT phone_verified_at FROM identity.users WHERE id=$1', [phoneSeed.rows[0].id]);
    assert.ok(phoneState.rows[0].phone_verified_at);

    const sendsBeforeInactiveLogin = sent.length;
    const inactiveLoginChallenge = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'phone', purpose: 'phone_login', destination: inactivePhone }),
    });
    assert.equal(inactiveLoginChallenge.status, 202);
    const inactiveLogin = await inactiveLoginChallenge.json();
    assert.equal(sent.length, sendsBeforeInactiveLogin, 'non-active accounts receive no phone-login SMS');
    const inactiveVerification = await fetch(`${base}/auth/challenges/${inactiveLogin.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'phone_login', code: '123456' }),
    });
    assert.equal(inactiveVerification.status, 401, 'a verified number on a non-active account cannot sign in');

    await pool.query("UPDATE identity.users SET state='active' WHERE id=$1", [phoneSeed.rows[0].id]);
    const loginIssueResponse = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'phone', purpose: 'phone_login', destination: phone }),
    });
    const loginChallenge = await loginIssueResponse.json();
    assert.equal(loginIssueResponse.status, 202);
    assert.equal(sent.at(-1).purpose, 'phone_login', 'login sends only a purpose-bound login SMS');
    const loginResponse = await fetch(`${base}/auth/challenges/${loginChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'phone_login', code: '123456' }),
    });
    assert.equal(loginResponse.status, 200);
    assert.deepEqual(await loginResponse.json(), { authenticationState: 'authenticated', user: { id: phoneSeed.rows[0].id } });
    const loginCookie = loginResponse.headers.get('set-cookie');
    assert.match(loginCookie, /^__Host-renivet_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=1800; HttpOnly; Secure; SameSite=Lax$/);
    const rawSession = loginCookie.match(/__Host-renivet_session=([^;]+)/)[1];
    const sessionHash = require('node:crypto').createHash('sha256').update(rawSession).digest('hex');
    const sessionRow = await pool.query('SELECT user_id FROM identity.user_sessions WHERE token_hash=$1', [sessionHash]);
    assert.equal(sessionRow.rows[0].user_id, phoneSeed.rows[0].id, 'only the session digest is persisted for the phone-login account');
    const replayResponse = await fetch(`${base}/auth/challenges/${loginChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'phone_login', code: '123456' }),
    });
    assert.equal(replayResponse.status, 401, 'the login OTP cannot be replayed');

    const emailLoginIssue = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_login', destination: emails[6] }),
    });
    const emailLoginChallenge = await emailLoginIssue.json();
    assert.equal(emailLoginIssue.status, 202);
    assert.equal(sent.at(-1).purpose, 'email_login', 'email sign-in uses its own purpose-bound message');
    const emailLoginVerify = await fetch(`${base}/auth/challenges/${emailLoginChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'email_login', code: '123456' }),
    });
    assert.equal(emailLoginVerify.status, 200);
    assert.deepEqual(await emailLoginVerify.json(), { authenticationState: 'authenticated', user: { id: emailLoginUserId } });
    const emailSessionCookie = emailLoginVerify.headers.get('set-cookie');
    assert.match(emailSessionCookie, /^__Host-renivet_session=[A-Za-z0-9_-]{43}; Path=\//);
    const emailRawSession = emailSessionCookie.match(/__Host-renivet_session=([A-Za-z0-9_-]{43})/)[1];
    const emailSessionHash = require('node:crypto').createHash('sha256').update(emailRawSession).digest('hex');
    const emailSessionRow = await pool.query('SELECT user_id FROM identity.user_sessions WHERE token_hash=$1', [emailSessionHash]);
    assert.equal(emailSessionRow.rows[0].user_id, emailLoginUserId, 'email sign-in stores only the opaque session digest');
    const emailSessionRead = await fetch(`${base}/auth/session`, { headers: { cookie: emailSessionCookie.split(';')[0] } });
    assert.equal(emailSessionRead.status, 200, 'the email OTP session authenticates through the normal session endpoint');
    assert.equal((await emailSessionRead.json()).user.id, emailLoginUserId);
    const emailReplay = await fetch(`${base}/auth/challenges/${emailLoginChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'email_login', code: '123456' }),
    });
    assert.equal(emailReplay.status, 401, 'the email login OTP cannot be replayed');
    const deliveredBeforeUnknownEmail = sent.length;
    const unknownEmailResponse = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_login', destination: `unknown-login-${token}@example.test` }),
    });
    assert.equal(unknownEmailResponse.status, 202, 'unknown email sign-in requests remain neutral');
    assert.equal(sent.length, deliveredBeforeUnknownEmail, 'unknown email addresses never receive an OTP');
    const unknownEmailChallenge = await unknownEmailResponse.json();
    const unknownEmailVerify = await fetch(`${base}/auth/challenges/${unknownEmailChallenge.challengeId}/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'email_login', code: '123456' }),
    });
    assert.equal(unknownEmailVerify.status, 401, 'neutral unknown-email response cannot create a session');

    // Independent synthetic IPs avoid interfering with HTTP rate-limit scenarios below.
    for (const [label, state, verified, clientIp] of [['unverified-login', 'active', false, '198.51.100.11'], ['suspended-login', 'suspended', true, '198.51.100.12']]) {
      const address = `${label}-${token}@example.test`;
      const account = await pool.query('INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, $2, CASE WHEN $3::boolean THEN now() ELSE NULL END) RETURNING id', [address, state, verified]);
      userIds.push(account.rows[0].id);
      const before = sent.length;
      const challenge = await challengeService.issue({ channel: 'email', purpose: 'email_login', destination: address }, clientIp);
      assert.equal(sent.length, before, `${label} must not receive an OTP`);
      await assert.rejects(challengeService.verify({ challengeId: challenge.challengeId, purpose: 'email_login', code: '123456' }, clientIp), error => error.status === 401);
    }

    // Recheck account state at consumption, not only when issuing the challenge.
    const suspendedAfterIssueAddress = `suspended-after-issue-${token}@example.test`;
    const suspendedAfterIssue = await pool.query("INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, 'active', now()) RETURNING id", [suspendedAfterIssueAddress]);
    userIds.push(suspendedAfterIssue.rows[0].id);
    const suspendedAfterIssueIp = '198.51.100.14';
    const beforeSuspension = await challengeService.issue({ channel: 'email', purpose: 'email_login', destination: suspendedAfterIssueAddress }, suspendedAfterIssueIp);
    await pool.query("UPDATE identity.users SET state = 'suspended' WHERE id = $1", [suspendedAfterIssue.rows[0].id]);
    await assert.rejects(challengeService.verify({ challengeId: beforeSuspension.challengeId, purpose: 'email_login', code: '123456' }, suspendedAfterIssueIp), error => error.status === 401);
    const suspendedSessions = await pool.query('SELECT count(*)::int AS count FROM identity.user_sessions WHERE user_id = $1', [suspendedAfterIssue.rows[0].id]);
    assert.equal(suspendedSessions.rows[0].count, 0, 'suspension after issue must prevent session creation');

    // Two attempts to consume one email-login proof must create at most one session.
    const raceAddress = `email-login-race-${token}@example.test`;
    const raceAccount = await pool.query("INSERT INTO identity.users (email, state, email_verified_at) VALUES ($1, 'active', now()) RETURNING id", [raceAddress]);
    userIds.push(raceAccount.rows[0].id);
    const raceIp = '198.51.100.13';
    const raceChallenge = await challengeService.issue({ channel: 'email', purpose: 'email_login', destination: raceAddress }, raceIp);
    const race = await Promise.allSettled([1, 2].map(() => challengeService.verify({ challengeId: raceChallenge.challengeId, purpose: 'email_login', code: '123456' }, raceIp)));
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1, 'exactly one email-login proof consumption succeeds');
    assert.ok(race.filter(result => result.status === 'rejected').every(result => [401, 429].includes(result.reason.status)));
    const raceSessions = await pool.query('SELECT count(*)::int AS count FROM identity.user_sessions WHERE user_id = $1', [raceAccount.rows[0].id]);
    assert.equal(raceSessions.rows[0].count, 1, 'concurrent email proof cannot create duplicate sessions');

    async function issue(email) {
      const response = await fetch(`${base}/auth/challenges`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'email', purpose: 'email_verification', destination: email }),
      });
      const body = await response.json();
      assert.equal(response.status, 202, JSON.stringify(body));
      return body.challengeId;
    }
    async function verify(id, code = '123456', purpose = 'email_verification') {
      return fetch(`${base}/auth/challenges/${id}/verify`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose, code }),
      });
    }

    const racingId = randomUUID();
    const racingProof = makeOtpProof(process.env.AUTH_CHALLENGE_HMAC_KEY, {
      challengeId: racingId, userId: userIds[1], channel: 'email', purpose: 'email_verification', destination: emails[1], code: '123456',
    });
    assert.equal(await identityRepository.issue({
      id: racingId, userId: userIds[1], kind: 'email:email_verification', codeHash: racingProof,
      expiresAt: new Date(Date.now() + 300_000), destination: emails[1],
    }), true);
    const [raceVerification, raceReplacement] = await Promise.all([
      verify(racingId),
      identityRepository.issue({
        id: randomUUID(), userId: userIds[1], kind: 'email:email_verification', codeHash: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 300_000), destination: emails[1],
      }),
    ]);
    assert.ok([200, 401].includes(raceVerification.status));
    const raceUser = await pool.query('SELECT email_verified_at FROM identity.users WHERE id=$1', [userIds[1]]);
    const remainingActive = await pool.query(
      `SELECT id FROM identity.auth_challenges WHERE user_id=$1 AND kind='email:email_verification' AND consumed_at IS NULL AND expires_at > now()`,
      [userIds[1]],
    );
    if (raceVerification.status === 200) {
      assert.equal(raceReplacement, false, 'verification winning the race makes the contact ineligible for another challenge');
      assert.ok(raceUser.rows[0].email_verified_at, 'successful verification must persist the verified state');
      assert.equal(remainingActive.rowCount, 0, 'verified contact has no live verification challenge');
    } else {
      assert.equal(raceReplacement, true, 'replacement winning the race leaves verification pending');
      assert.equal(raceUser.rows[0].email_verified_at, null, 'a superseded challenge must not verify the contact');
      assert.equal(remainingActive.rowCount, 1, 'pending contact retains exactly one active replacement challenge');
    }

    const unknownSentBefore = sent.length;
    const unknownResponse = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_verification', destination: `unknown-${token}@example.test` }),
    });
    assert.equal(unknownResponse.status, 202);
    assert.deepEqual(Object.keys(await unknownResponse.json()).sort(), ['challengeId', 'status']);
    assert.equal(sent.length, unknownSentBefore, 'unknown identity must not cause provider delivery');

    // The preceding verification/replacement race can leave emails[1] verified.
    // Use a separate pending identity so both legal race outcomes remain testable.
    const wrongPurposeEmail = `wrong-purpose-${token}@example.test`;
    const wrongPurposeUser = await pool.query("INSERT INTO identity.users (email,state) VALUES ($1,'pending_verification') RETURNING id", [wrongPurposeEmail]);
    userIds.push(wrongPurposeUser.rows[0].id);
    const wrongPurposeId = await issue(wrongPurposeEmail);
    assert.equal((await verify(wrongPurposeId, '123456', 'phone_verification')).status, 401);
    assert.equal((await verify(wrongPurposeId)).status, 200, 'wrong purpose must not consume the valid challenge');

    const wrongId = await issue(emails[2]);
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await verify(wrongId, '000000')).status, 401);
    assert.equal((await verify(wrongId)).status, 401, 'fifth failure consumes the challenge');
    const attempts = await pool.query('SELECT attempt_count, consumed_at FROM identity.auth_challenges WHERE id=$1', [wrongId]);
    assert.equal(attempts.rows[0].attempt_count, 5);
    assert.ok(attempts.rows[0].consumed_at);

    challengeService.options.ttlSeconds = 2;
    const expiredId = await issue(emails[3]);
    challengeService.options.ttlSeconds = 300;
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    assert.equal((await verify(expiredId)).status, 401);

    const changedId = await issue(emails[4]);
    const changedEmail = `contact-updated-${randomUUID()}@example.test`;
    await pool.query('UPDATE identity.users SET email=$2 WHERE id=$1', [userIds[4], changedEmail]);
    assert.equal((await verify(changedId)).status, 401, 'contact changes invalidate the proof binding');

    const concurrentId = await issue(emails[5]);
    const results = await Promise.all([verify(concurrentId), verify(concurrentId)]);
    assert.equal(results.filter((response) => response.status === 200).length, 1, 'concurrent replay must have at most one success');
    assert.ok(results.every((response) => response.status === 200 || response.status === 401 || response.status === 429));

    providerFails = true;
    // The contact is already verified, so use a fresh disposable identity.
    const providerEmail = emails[8];
    const providerUser = await pool.query("INSERT INTO identity.users (email,state) VALUES ($1,'pending_verification') RETURNING id", [providerEmail]);
    userIds.push(providerUser.rows[0].id);
    const failedDelivery = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_verification', destination: providerEmail }),
    });
    assert.equal(failedDelivery.status, 202, 'delivery failure preserves neutral public acceptance');
    assert.deepEqual(Object.keys(await failedDelivery.json()).sort(), ['challengeId', 'status']);
    const persisted = await pool.query("SELECT id, consumed_at FROM identity.auth_challenges WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1", [providerUser.rows[0].id]);
    assert.equal(persisted.rowCount, 1);
    assert.ok(persisted.rows[0].consumed_at, 'failed delivery challenge is invalidated');
    assert.equal((await verify(persisted.rows[0].id)).status, 401);
    providerFails = false;
    const beforeThrottle = sent.length;
    const throttleEmail = `throttle-${token}@example.test`;
    const throttleUser = await pool.query("INSERT INTO identity.users (email,state) VALUES ($1,'pending_verification') RETURNING id", [throttleEmail]);
    userIds.push(throttleUser.rows[0].id);
    assert.equal((await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_verification', destination: throttleEmail }),
    })).status, 202);
    const limited = await fetch(`${base}/auth/challenges`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', purpose: 'email_verification', destination: throttleEmail }),
    });
    assert.equal(limited.status, 429, 'resend cooldown must be enforced');
    assert.ok(limited.headers.get('retry-after'));
    assert.equal(sent.length, beforeThrottle + 1, 'throttled request must not call delivery adapter');
  } finally {
    await app?.close();
    if (userIds.length) {
      await pool.query('DELETE FROM identity.auth_challenges WHERE user_id = ANY($1::uuid[])', [userIds]).catch(() => {});
      await pool.query('DELETE FROM identity.user_sessions WHERE user_id = ANY($1::uuid[])', [userIds]).catch(() => {});
      await pool.query('DELETE FROM identity.user_credentials WHERE user_id = ANY($1::uuid[])', [userIds]).catch(() => {});
      await pool.query('DELETE FROM identity.users WHERE id = ANY($1::uuid[])', [userIds]).catch(() => {});
    }
    await pool.end();
    await redis.quit().catch(() => redis.disconnect());
  }
});
