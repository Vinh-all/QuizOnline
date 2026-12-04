const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// Replace the DB module before loading the controller: no pg pool, dotenv or network.
const dbPath = require.resolve('../database/db');
const previousDb = require.cache[dbPath];
const controllerPath = require.resolve('../controllers/authController');
const previousController = require.cache[controllerPath];
const previousSecret = process.env.JWT_SECRET;
const previousExpiry = process.env.JWT_EXPIRES_IN;
const testSecret = randomBytes(48).toString('hex');
process.env.JWT_SECRET = testSecret;
process.env.JWT_EXPIRES_IN = '1h';
let query;
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { query: (...args) => query(...args) },
};
delete require.cache[controllerPath];
const { register, login } = require('../controllers/authController');

after(() => {
  if (previousDb) require.cache[dbPath] = previousDb;
  else delete require.cache[dbPath];
  if (previousController) require.cache[controllerPath] = previousController;
  else delete require.cache[controllerPath];
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  if (previousExpiry === undefined) delete process.env.JWT_EXPIRES_IN;
  else process.env.JWT_EXPIRES_IN = previousExpiry;
});

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

for (const [label, role] of [
  ['teacher', 'teacher'],
  ['admin', 'admin'],
  ['omitted', undefined],
  ['student', 'student'],
  ['null', null],
  ['unrecognized', 'owner'],
]) {
  test(`public registration always creates a student when role is ${label}`, async () => {
    const calls = [];
    let storedUser;
    query = async (sql, params) => {
      calls.push({ sql, params });
      if (calls.length === 1) {
        assert.match(sql, /^SELECT id FROM users WHERE email = \$1$/);
        assert.deepEqual(params, ['new@example.test']);
        return { rows: [] };
      }
      assert.equal(calls.length, 2);
      assert.match(sql, /INSERT INTO users \(email, password_hash, full_name, role\)/);
      assert.match(sql, /VALUES \(\$1, \$2, \$3, \$4\)/);
      storedUser = {
        id: 42,
        email: params[0],
        full_name: params[2],
        role: params[3],
        created_at: '2026-01-01T00:00:00.000Z',
      };
      return { rows: [storedUser] };
    };
    const body = {
      email: ' New@Example.Test ',
      password: 'test-only-password',
      full_name: ' New Student ',
    };
    if (role !== undefined) body.role = role;
    const res = response();
    await register({ body }, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(calls.length, 2);
    assert.equal(await bcrypt.compare(body.password, calls[1].params[1]), true);
    assert.notEqual(calls[1].params[1], body.password);
    assert.equal(storedUser.full_name, 'New Student');
    assert.deepEqual(res.body.user, storedUser);
    const claims = jwt.verify(res.body.token, testSecret, { algorithms: ['HS256'] });
    assert.deepEqual(
      { stored: storedUser.role, response: res.body.user.role, token: claims.role },
      { stored: 'student', response: 'student', token: 'student' },
    );
    assert.equal(claims.id, storedUser.id);
    assert.equal(claims.email, storedUser.email);
    assert.equal(claims.full_name, storedUser.full_name);
    assert.equal(claims.exp - claims.iat, 3600);
    assert.equal('password_hash' in res.body.user, false);
  });
}

test('an existing active teacher can still log in with a teacher token', async () => {
  const teacher = {
    id: 7,
    email: 'teacher@example.test',
    full_name: 'Existing Teacher',
    role: 'teacher',
    is_active: true,
    password_hash: await bcrypt.hash('teacher-test-password', 10),
  };
  let calls = 0;
  query = async (sql, params) => {
    calls++;
    assert.match(sql, /^SELECT .* FROM users WHERE email = \$1$/);
    assert.deepEqual(params, [teacher.email]);
    return { rows: [teacher] };
  };
  const res = response();
  await login({ body: { email: ' Teacher@Example.Test ', password: 'teacher-test-password' } }, res);
  assert.equal(calls, 1);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.user, {
    id: teacher.id, email: teacher.email, full_name: teacher.full_name, role: 'teacher',
  });
  const claims = jwt.verify(res.body.token, testSecret, { algorithms: ['HS256'] });
  assert.equal(claims.id, teacher.id);
  assert.equal(claims.role, 'teacher');
  assert.equal('password_hash' in res.body.user, false);
});
