const request = require('supertest');

let app;
let sendMetrics;
let originalFetch;
let DB;
let sessions;

beforeEach(() => {
  jest.resetModules();
  sessions = new Map();
  jest.doMock('./config.js', () => ({
    jwtSecret: 'test-secret',
    factory: { url: 'https://factory.example' },
    db: { connection: { host: 'test-db' } },
    metrics: {
      source: 'pizza-test', endpointUrl: 'https://metrics.example', accountId: 'test-account', apiKey: 'test-key',
    },
  }));
  jest.doMock('./database/database.js', () => ({
    DB: {
      getMenu: jest.fn().mockResolvedValue([]),
      getFranchises: jest.fn().mockResolvedValue([[], false]),
      addUser: jest.fn(),
      getUser: jest.fn(),
      loginUser: jest.fn(async (userId, token) => { sessions.set(token, userId); }),
      logoutUser: jest.fn(async (token) => { sessions.delete(token); }),
      isLoggedIn: jest.fn(async (token) => sessions.has(token)),
      updateUser: jest.fn(),
      deleteUser: jest.fn(async (userId) => {
        for (const [token, id] of sessions) {
          if (id === userId) sessions.delete(token);
        }
      }),
      getUsers: jest.fn().mockResolvedValue([[], false]),
      getConnection: jest.fn().mockResolvedValue({ end: jest.fn().mockResolvedValue() }),
      query: jest.fn(async () => [{ activeUsers: new Set(sessions.values()).size }]),
    },
    Role: { Admin: 'admin', Diner: 'diner' },
  }));
  // Run real Express requests, then trigger the periodic export explicitly.
  jest.spyOn(global, 'setInterval').mockImplementation((callback) => {
    sendMetrics = callback;
    return { unref: jest.fn() };
  });
  originalFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({ ok: true });
  app = require('./service.js');
  ({ DB } = require('./database/database.js'));
});

test('batches successful and failed auth and user operations without exposing user details', async () => {
  const user = { id: 1, name: 'Test Diner', email: 'diner@example.com', roles: [{ role: 'admin' }] };
  DB.addUser.mockResolvedValue(user);
  DB.getUser.mockResolvedValue(user);
  DB.updateUser.mockResolvedValue(user);

  await request(app).post('/api/auth').send({}).expect(400);
  const registration = await request(app).post('/api/auth').send({ ...user, password: 'test-password' }).expect(200);
  const token = registration.body.token;
  await request(app).put('/api/auth').send({ email: user.email, password: 'test-password' }).expect(200);
  DB.getUser.mockRejectedValueOnce(new Error('invalid credentials'));
  await request(app).put('/api/auth').send({ email: user.email, password: 'wrong' }).expect(500);
  await request(app).get('/api/user/me').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).get('/api/user').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).put('/api/user/1').set('Authorization', `Bearer ${token}`).send({ name: 'Updated' }).expect(200);
  DB.updateUser.mockRejectedValueOnce(new Error('update failed'));
  await request(app).put('/api/user/1').set('Authorization', `Bearer ${token}`).send({ name: 'Updated' }).expect(500);
  await request(app).delete('/api/user/2').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).delete('/api/user/2').expect(401);
  await request(app).delete('/api/auth').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).delete('/api/auth').expect(401);

  expect(fetch).not.toHaveBeenCalled();
  await sendMetrics();
  expect(fetch).toHaveBeenCalledTimes(1);
  const batch = JSON.parse(fetch.mock.calls[0][1].body).resourceMetrics[0].scopeMetrics[0].metrics;
  const counts = (name) => Object.fromEntries(batch.filter((metric) => metric.name === name).map((metric) => {
    const point = metric.sum.dataPoints[0];
    const labels = Object.fromEntries(point.attributes.map(({ key, value }) => [key, value.stringValue]));
    expect(Object.keys(labels).sort()).toEqual(['operation', 'source', 'status']);
    return [`${labels.operation}:${labels.status}`, Number(point.asInt)];
  }));
  expect(counts('authOperations')).toEqual({
    'register:success': 1, 'register:failure': 1,
    'login:success': 1, 'login:failure': 1,
    'logout:success': 1, 'logout:failure': 1,
  });
  const authRates = Object.fromEntries(batch.filter((metric) => metric.name === 'authAttemptsPerMinute').map((metric) => {
    const point = metric.gauge.dataPoints[0];
    const status = point.attributes.find((attribute) => attribute.key === 'status').value.stringValue;
    return [status, Number(point.asInt)];
  }));
  expect(authRates).toEqual({ success: 1, failure: 1 });
  expect(counts('userOperations')).toEqual({
    'create:success': 1, 'create:failure': 1,
    'get:success': 1, 'get:failure': 0,
    'list:success': 1, 'list:failure': 0,
    'update:success': 1, 'update:failure': 1,
    'delete:success': 1, 'delete:failure': 1,
  });
  expect(batch.filter((metric) => metric.name === 'http_requests_total')
    .reduce((total, metric) => total + Number(metric.sum.dataPoints[0].asInt), 0)).toBe(12);

  await sendMetrics();
  const repeatedBatch = JSON.parse(fetch.mock.calls[1][1].body).resourceMetrics[0].scopeMetrics[0].metrics;
  expect(repeatedBatch.filter((metric) => metric.name === 'authOperations').map((metric) => metric.sum.dataPoints[0].asInt))
    .toEqual(['1', '1', '1', '1', '1', '1']);
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

async function requestCounts() {
  await sendMetrics();
  const metrics = JSON.parse(fetch.mock.calls.at(-1)[1].body).resourceMetrics[0].scopeMetrics[0].metrics;
  const endpoints = Object.fromEntries(metrics.filter((metric) => metric.name === 'http_requests_total').map((metric) => {
    const point = metric.sum.dataPoints[0];
    const latency = metrics.find((candidate) => candidate.name === 'http_request_duration_seconds' &&
      JSON.stringify(candidate.histogram.dataPoints[0].attributes) === JSON.stringify(point.attributes));
    expect(latency.histogram.dataPoints[0].count).toBe(point.asInt);
    expect(latency.histogram.dataPoints[0].sum).toBeGreaterThanOrEqual(0);
    const endpoint = point.attributes.find((attribute) => attribute.key === 'endpoint').value.stringValue;
    const method = point.attributes.find((attribute) => attribute.key === 'method').value.stringValue;
    return [`[${method}] ${endpoint}`, Number(point.asInt)];
  }));
  const total = Object.values(endpoints).reduce((sum, count) => sum + count, 0);
  return { total, endpoints };
}

test('counts all routers, root, docs, errors, and unknown endpoints once using route patterns', async () => {
  await request(app).get('/api/order/menu').expect(200);
  await request(app).get('/api/order/menu?sort=price').expect(200);
  await request(app).post('/api/auth').send({}).expect(400);
  await request(app).get('/api/user/me').expect(401);
  await request(app).put('/api/user/12').send({}).expect(401);
  await request(app).put('/api/user/99').send({}).expect(401);
  await request(app).get('/api/franchise?page=1').expect(200);
  await request(app).get('/api/docs').expect(200);
  await request(app).get('/').expect(200);
  await request(app).get('/api/missing').expect(404);
  await request(app).get('/another-missing').expect(404);
  await request(app).post('/api/order').set('Content-Type', 'application/json').send('{').expect(400);
  DB.getMenu.mockRejectedValueOnce(new Error('database unavailable'));
  await request(app).get('/api/order/menu').expect(500);

  expect(await requestCounts()).toEqual({
    total: 13,
    endpoints: {
      '[GET] /api/order/menu': 3,
      '[POST] /api/auth/': 1,
      '[GET] /api/user/me': 1,
      '[PUT] /api/user/:userId': 2,
      '[GET] /api/franchise/': 1,
      '[GET] /api/docs': 1,
      '[GET] /': 1,
      '[GET] unmatched': 2,
      '[POST] unmatched': 1,
    },
  });
});

test('keeps router prefixes, HTTP methods, and nested parameter names in cumulative endpoint counts', async () => {
  await request(app).delete('/api/franchise/9/store/2').expect(401);
  await request(app).delete('/api/franchise/20/store/8').expect(401);
  await request(app).get('/api/franchise/9').expect(401);
  await request(app).get('/api/order').expect(401);
  await request(app).post('/api/order').send({}).expect(401);
  expect(await requestCounts()).toEqual({
    total: 5,
    endpoints: {
      '[DELETE] /api/franchise/:franchiseId/store/:storeId': 2,
      '[GET] /api/franchise/:userId': 1,
      '[GET] /api/order/': 1,
      '[POST] /api/order/': 1,
    },
  });

  await request(app).get('/api/order').expect(401);
  const counts = await requestCounts();
  expect(counts.total).toBe(6);
  expect(counts.endpoints['[GET] /api/order/']).toBe(2);
});

test('exports one HTTP counter with method labels for Grafana to calculate total and per-method rates', async () => {
  const methodCounts = async () => {
    await sendMetrics();
    const batch = JSON.parse(fetch.mock.calls.at(-1)[1].body).resourceMetrics[0].scopeMetrics[0].metrics;
    expect(batch.some((metric) => ['totalRequests', 'getRequests', 'putRequests', 'postRequests', 'deleteRequests'].includes(metric.name))).toBe(false);
    const counts = { total: 0, GET: 0, PUT: 0, POST: 0, DELETE: 0, HEAD: 0 };
    for (const metric of batch.filter((metric) => metric.name === 'http_requests_total')) {
      expect(metric.sum).toMatchObject({ aggregationTemporality: 2, isMonotonic: true });
      const point = metric.sum.dataPoints[0];
      const method = point.attributes.find((attribute) => attribute.key === 'method').value.stringValue;
      counts[method] += Number(point.asInt);
      counts.total += Number(point.asInt);
    }
    return counts;
  };

  expect(await methodCounts()).toEqual({ total: 0, GET: 0, PUT: 0, POST: 0, DELETE: 0, HEAD: 0 });
  await request(app).get('/api/order/menu').expect(200);
  await request(app).put('/api/user/1').send({}).expect(401);
  await request(app).post('/api/auth').send({}).expect(400);
  await request(app).delete('/api/auth').expect(401);
  await request(app).head('/').expect(200);

  const expected = { total: 5, GET: 1, PUT: 1, POST: 1, DELETE: 1, HEAD: 1 };
  expect(await methodCounts()).toEqual(expected);
  expect(await methodCounts()).toEqual(expected);
  await request(app).get('/missing').expect(404);
  expect(await methodCounts()).toEqual({ ...expected, total: 6, GET: 2 });
});

test('reports unique logged-in users across registration, multiple sessions, logout, and deletion', async () => {
  const activeUsers = async () => {
    await sendMetrics();
    const batch = JSON.parse(fetch.mock.calls.at(-1)[1].body).resourceMetrics[0].scopeMetrics[0].metrics;
    return Number(batch.find((metric) => metric.name === 'activeUsers').gauge.dataPoints[0].asInt);
  };
  const firstUser = { id: 1, name: 'First User', email: 'first@example.com', roles: [{ role: 'admin' }] };
  const secondUser = { id: 2, name: 'Second User', email: 'second@example.com', roles: [{ role: 'admin' }] };
  DB.addUser.mockResolvedValue(firstUser);
  expect(await activeUsers()).toBe(0);
  const registration = await request(app).post('/api/auth').send({ ...firstUser, password: 'test-password' }).expect(200);
  expect(await activeUsers()).toBe(1);

  // A changed profile creates a distinct token for the same user.
  DB.getUser.mockResolvedValueOnce({ ...firstUser, name: 'First User Updated' });
  const secondSession = await request(app).put('/api/auth').send({ email: firstUser.email, password: 'test-password' }).expect(200);
  expect(secondSession.body.token).not.toBe(registration.body.token);
  expect(await activeUsers()).toBe(1);
  DB.getUser.mockRejectedValueOnce(new Error('invalid credentials'));
  await request(app).put('/api/auth').send({ email: 'unknown', password: 'wrong' }).expect(500);
  expect(await activeUsers()).toBe(1);

  DB.getUser.mockResolvedValueOnce(secondUser);
  const secondLogin = await request(app).put('/api/auth').send({ email: secondUser.email, password: 'test-password' }).expect(200);
  expect(await activeUsers()).toBe(2);
  await request(app).delete('/api/auth').set('Authorization', `Bearer ${registration.body.token}`).expect(200);
  expect(await activeUsers()).toBe(2);
  await request(app).delete('/api/auth').set('Authorization', `Bearer ${secondSession.body.token}`).expect(200);
  expect(await activeUsers()).toBe(1);
  await request(app).delete('/api/user/2').set('Authorization', `Bearer ${secondLogin.body.token}`).expect(200);
  expect(await activeUsers()).toBe(0);

  // Sessions already in the database are included without a new login event.
  sessions.set('existing-session', 3);
  expect(await activeUsers()).toBe(1);
});
