const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { after, afterEach, before, beforeEach, test } = require('node:test');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// Each test file runs in its own process. Never use a deployed signing key or DB.
const signingSecret = randomBytes(48).toString('hex');
process.env.JWT_SECRET = signingSecret;
process.env.JWT_EXPIRES_IN = '1h';
let expectedQueries = [];
let databaseCalls = 0;
const query = async (sql, params) => {
  databaseCalls += 1;
  assert.ok(expectedQueries.length, `Unexpected database query: ${sql}`);
  return expectedQueries.shift()(sql, params);
};
const dbPath = require.resolve('../database/db');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query, pool: { query } },
};
const app = require('../server');
let server;
let baseUrl;
let passwordHash;
const password = 'test-only-password-42';
const publicUser = {
  id: 42, email: 'student@example.test', full_name: 'Test Student', role: 'student',
};

before(async () => {
  passwordHash = await bcrypt.hash(password, 10);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  expectedQueries = [];
  databaseCalls = 0;
});
afterEach(() => assert.equal(expectedQueries.length, 0, 'All expected queries must run'));
after(async () => {
  if (server) await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  delete require.cache[dbPath];
});

async function post(path, body) {
  const response = await fetch(`${baseUrl}/api/auth/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function expectLoginUser(overrides = {}) {
  expectedQueries.push((sql, params) => {
    assert.match(sql, /SELECT .* FROM users WHERE email = \$1/);
    assert.deepEqual(params, [publicUser.email]);
    return { rows: [{ ...publicUser, password_hash: passwordHash, is_active: true, ...overrides }] };
  });
}

function assertFailure(result, status) {
  assert.equal(result.status, status);
  assert.equal(result.body.success, false);
  assert.equal(typeof result.body.message, 'string');
  assert.ok(result.body.message.length);
  assert.equal(result.body.token, undefined);
  assert.equal(result.body.user, undefined);
}

function assertToken(token) {
  assert.equal(typeof token, 'string');
  const claims = jwt.verify(token, signingSecret, { algorithms: ['HS256'] });
  for (const key of ['id', 'email', 'role', 'full_name']) {
    assert.equal(claims[key], publicUser[key]);
  }
  assert.equal(claims.exp - claims.iat, 3600);
  assert.equal(claims.password_hash, undefined);
  assert.equal(claims.password, undefined);
}

for (const field of ['email', 'password', 'full_name']) {
  test(`registration rejects missing ${field} before querying the database`, async () => {
    const input = { email: publicUser.email, password, full_name: publicUser.full_name };
    delete input[field];
    assertFailure(await post('register', input), 400);
    assert.equal(databaseCalls, 0);
  });
}

test('registration rejects an already registered email', async () => {
  expectedQueries.push((sql, params) => {
    assert.match(sql, /SELECT id FROM users WHERE email = \$1/);
    assert.deepEqual(params, [publicUser.email]);
    return { rows: [{ id: 42 }] };
  });
  assertFailure(await post('register', {
    email: '  STUDENT@EXAMPLE.TEST  ', password, full_name: publicUser.full_name,
  }), 400);
  assert.equal(databaseCalls, 1);
});

test('registration defaults to student, normalizes input and hashes the password', async () => {
  expectedQueries.push((sql, params) => {
    assert.match(sql, /SELECT id FROM users WHERE email = \$1/);
    assert.deepEqual(params, [publicUser.email]);
    return { rows: [] };
  });
  expectedQueries.push(async (sql, params) => {
    assert.match(sql, /INSERT INTO users/);
    const [email, hash, fullName, role] = params;
    assert.equal(email, publicUser.email);
    assert.equal(fullName, publicUser.full_name);
    assert.equal(role, 'student');
    assert.notEqual(hash, password);
    assert.equal(await bcrypt.compare(password, hash), true);
    return { rows: [{ ...publicUser, created_at: '2026-01-01T00:00:00.000Z' }] };
  });
  const result = await post('register', {
    email: '  STUDENT@EXAMPLE.TEST  ', password, full_name: '  Test Student  ',
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.success, true);
  assert.equal(result.body.user.role, 'student');
  assert.equal(result.body.user.password_hash, undefined);
  assert.equal(result.body.user.password, undefined);
  assertToken(result.body.token);
  assert.equal(databaseCalls, 2);
});

for (const field of ['email', 'password']) {
  test(`login rejects missing ${field} before querying the database`, async () => {
    const input = { email: publicUser.email, password };
    delete input[field];
    assertFailure(await post('login', input), 400);
    assert.equal(databaseCalls, 0);
  });
}

test('login rejects an unknown user', async () => {
  expectedQueries.push((sql, params) => {
    assert.match(sql, /SELECT .* FROM users WHERE email = \$1/);
    assert.deepEqual(params, [publicUser.email]);
    return { rows: [] };
  });
  assertFailure(await post('login', { email: publicUser.email, password }), 401);
  assert.equal(databaseCalls, 1);
});

test('login rejects a wrong password with real bcrypt comparison', async () => {
  expectLoginUser();
  assertFailure(await post('login', { email: publicUser.email, password: 'incorrect' }), 401);
  assert.equal(databaseCalls, 1);
});

test('login rejects an inactive user even with the correct password', async () => {
  expectLoginUser({ is_active: false });
  assertFailure(await post('login', { email: publicUser.email, password }), 403);
  assert.equal(databaseCalls, 1);
});

test('login normalizes email and returns a verifiable JWT without the password hash', async () => {
  expectLoginUser();
  const result = await post('login', { email: '  STUDENT@EXAMPLE.TEST  ', password });
  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  assert.deepEqual(result.body.user, publicUser);
  assertToken(result.body.token);
  assert.equal(databaseCalls, 1);
});

test('GET /api/auth/me without a token is rejected before any database access', async () => {
  const response = await fetch(`${baseUrl}/api/auth/me`);
  assertFailure({ status: response.status, body: await response.json() }, 401);
  assert.equal(databaseCalls, 0);
});
