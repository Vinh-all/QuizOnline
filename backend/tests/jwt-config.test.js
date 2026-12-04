const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const secret = randomBytes(48).toString('hex');
process.env.JWT_SECRET = secret;
delete process.env.JWT_EXPIRES_IN;

// Never read a local .env or open a real database connection.
require.cache[require.resolve('dotenv')] = {
  exports: { config: () => ({ parsed: {} }) },
};
const user = {
  id: 42,
  email: 'jwt-test@example.invalid',
  full_name: 'JWT Test',
  role: 'student',
  is_active: true,
  password_hash: bcrypt.hashSync('test-only-password', 4),
};
require.cache[require.resolve('../database/db')] = {
  exports: { query: async () => ({ rows: [user] }), pool: {} },
};
const { login } = require('../controllers/authController');
const { authenticateToken } = require('../middlewares/auth');

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function authenticate(token) {
  const req = { headers: { authorization: `Bearer ${token}` } };
  const res = response();
  let nextCalled = false;
  authenticateToken(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

function startup(value) {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.JWT_SECRET;
  if (value !== undefined) env.JWT_SECRET = value;
  const server = path.resolve(__dirname, '../server.js');
  const db = require.resolve('../database/db');
  const dotenv = require.resolve('dotenv');
  // Load the actual entry point as main, with deterministic environment/DB
  // adapters. A listen attempt is observable without opening a network port.
  const script = `
    require.cache[${JSON.stringify(dotenv)}] = {
      exports: { config: () => ({ parsed: {} }) }
    };
    require.cache[${JSON.stringify(db)}] = {
      exports: { query: () => { throw Error('Unexpected DB access'); }, pool: {} }
    };
    require('net').Server.prototype.listen = function () {
      console.log('LISTEN_ATTEMPTED');
      process.exit(0);
    };
    require('module')._load(${JSON.stringify(server)}, null, true);
  `;
  return spawnSync(process.execPath, ['-e', script], {
    env, encoding: 'utf8', timeout: 5000,
  });
}

for (const [label, value] of [
  ['missing', undefined],
  ['empty', ''],
  ['whitespace-only', ' \t\n '],
]) {
  test(`startup rejects ${label} JWT_SECRET before listening`, () => {
    const result = startup(value);
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /JWT_SECRET.*required.*non-blank/i);
    assert.doesNotMatch(result.stdout, /LISTEN_ATTEMPTED/);
  });
}

test('startup reaches listen with a configured secret', () => {
  const result = startup(secret);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LISTEN_ATTEMPTED/);
});

test('configured login signs and middleware verifies with default seven-day expiry', async () => {
  const res = response();
  await login({ body: { email: user.email, password: 'test-only-password' } }, res);
  assert.equal(res.statusCode, 200);
  const decoded = jwt.verify(res.body.token, secret);
  assert.equal(decoded.id, user.id);
  assert.equal(decoded.role, user.role);
  assert.equal(decoded.exp - decoded.iat, 7 * 24 * 60 * 60);
  const verified = authenticate(res.body.token);
  assert.equal(verified.nextCalled, true);
  assert.equal(verified.req.user.email, user.email);
});

test('configured expiry remains honored', async () => {
  process.env.JWT_EXPIRES_IN = '2h';
  try {
    const res = response();
    await login({ body: { email: user.email, password: 'test-only-password' } }, res);
    const decoded = jwt.verify(res.body.token, secret);
    assert.equal(decoded.exp - decoded.iat, 2 * 60 * 60);
  } finally {
    delete process.env.JWT_EXPIRES_IN;
  }
});

test('middleware rejects tampered, wrong-key and expired tokens', () => {
  const valid = jwt.sign({ id: user.id, role: 'student' }, secret);
  const parts = valid.split('.');
  parts[1] = Buffer.from(JSON.stringify({ id: user.id, role: 'teacher' })).toString('base64url');
  const tokens = [
    parts.join('.'),
    jwt.sign({ id: user.id }, randomBytes(48).toString('hex')),
    jwt.sign({ id: user.id }, secret, { expiresIn: -1 }),
  ];
  for (const token of tokens) {
    const result = authenticate(token);
    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
    assert.equal(result.req.user, undefined);
  }
});
