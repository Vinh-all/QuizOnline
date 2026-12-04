const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { after, before, test } = require('node:test');

// Configure before importing the app, including when JWT config becomes fail-fast.
process.env.JWT_SECRET = randomBytes(48).toString('hex');
let databaseCalls = 0;
const query = async () => {
  databaseCalls += 1;
  throw new Error('Health must not access the database');
};
const dbPath = require.resolve('../database/db');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query, pool: { query } },
};
const app = require('../server');
let server;
let baseUrl;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  delete require.cache[dbPath];
});

test('GET /api/health returns online JSON without a database', async () => {
  const beforeRequest = Date.now();
  const response = await fetch(`${baseUrl}/api/health`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const body = await response.json();
  assert.equal(body.status, 'online');
  assert.equal(body.service, 'QuizOnline Backend API');
  assert.equal(body.database, 'Supabase PostgreSQL');
  const timestamp = Date.parse(body.timestamp);
  assert.ok(timestamp >= beforeRequest && timestamp <= Date.now());
  assert.equal(databaseCalls, 0);
});
