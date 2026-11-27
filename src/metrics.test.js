const metricsConfig = {
  source: 'pizza-test',
  endpointUrl: 'https://metrics.example/otlp/v1/metrics',
  accountId: 'test-account',
  apiKey: 'test-key',
};

let metrics;
let originalFetch;

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  jest.doMock('./config.js', () => ({ metrics: metricsConfig }));
  jest.doMock('./database/database.js', () => ({
    DB: {
      getConnection: jest.fn().mockResolvedValue({ end: jest.fn().mockResolvedValue() }),
      query: jest.fn().mockResolvedValue([{ activeUsers: 0 }]),
    },
  }));
  originalFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({ ok: true });
  metrics = require('./metrics.js');
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

function exportedMetrics(call = 0) {
  return JSON.parse(fetch.mock.calls[call][1].body).resourceMetrics[0].scopeMetrics[0].metrics;
}

function point(name, status, call = 0) {
  const metric = exportedMetrics(call).find((metric) => metric.name === name &&
    (metric.sum || metric.histogram).dataPoints[0].attributes.some((attribute) =>
      attribute.key === 'status' && attribute.value.stringValue === status));
  return (metric.sum || metric.histogram).dataPoints[0];
}

test('exports pizza quantities, total cost, outcomes, and latency distributions', async () => {
  metrics.pizzaPurchase(true, 0.2, 0.075, 2);
  metrics.pizzaPurchase(true, 1.5, 0.025);
  metrics.pizzaPurchase(false, 45, 10, 4);
  await jest.advanceTimersByTimeAsync(10000);

  expect(fetch).toHaveBeenCalledWith(metricsConfig.endpointUrl, expect.objectContaining({
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from('test-account:test-key').toString('base64')}`,
      'Content-Type': 'application/json',
    },
  }));
  expect(point('pizzaPurchases', 'success').asInt).toBe('2');
  expect(point('pizzaPurchases', 'failure').asInt).toBe('1');
  expect(point('pizzasMade', 'success').asInt).toBe('3');
  expect(point('pizzasMade', 'failure').asInt).toBe('0');
  expect(point('pizzaCost', 'success').asDouble).toBeCloseTo(0.1);
  expect(point('pizzaCost', 'failure').asDouble).toBe(0);
  expect(point('pizzaFactoryLatency', 'success')).toMatchObject({
    count: '2', sum: 1.7, bucketCounts: ['0', '1', '0', '0', '1', '0', '0', '0', '0'],
  });
  expect(point('pizzaFactoryLatency', 'failure').bucketCounts.at(-1)).toBe('1');
  expect(point('pizzaPurchases', 'success').attributes).toContainEqual({
    key: 'source', value: { stringValue: 'pizza-test' },
  });
});

test('keeps cumulative values and the original start timestamp across exports', async () => {
  metrics.pizzaPurchase(true, 1, 0.05);
  await jest.advanceTimersByTimeAsync(10000);
  metrics.pizzaPurchase(true, 2, 0.1, 2);
  await jest.advanceTimersByTimeAsync(10000);

  expect(point('pizzasMade', 'success', 1).asInt).toBe('3');
  expect(point('pizzaCost', 'success', 1).asDouble).toBeCloseTo(0.15);
  expect(point('pizzaPurchases', 'success', 1).startTimeUnixNano)
    .toBe(point('pizzaPurchases', 'success').startTimeUnixNano);
  expect(BigInt(point('pizzaPurchases', 'success', 1).timeUnixNano))
    .toBeGreaterThan(BigInt(point('pizzaPurchases', 'success').timeUnixNano));
});

test('reports pizzas sold and revenue over a rolling minute while retaining creation failure totals', async () => {
  const purchaseMetric = (name) => exportedMetrics(fetch.mock.calls.length - 1).find((metric) => metric.name === name);
  const expectSales = (quantity, revenue) => {
    const pizzas = purchaseMetric('pizzasSoldPerMinute');
    expect(pizzas.unit).toBe('1/min');
    expect(pizzas.gauge.dataPoints[0].asInt).toBe(String(quantity));
    expect(pizzas.gauge).not.toHaveProperty('isMonotonic');
    expect(purchaseMetric('revenuePerMinute').gauge.dataPoints[0].asDouble).toBeCloseTo(revenue);
    expect(purchaseMetric('pizzaCreationFailures').sum).toMatchObject({
      aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asInt: '1' }],
    });
  };

  await jest.advanceTimersByTimeAsync(5000);
  metrics.pizzaPurchase(true, 0.25, 0.1, 2);
  metrics.pizzaPurchase(false, 1, 90, 7);
  await jest.advanceTimersByTimeAsync(5000);
  expectSales(2, 0.1);
  await jest.advanceTimersByTimeAsync(5000);
  metrics.pizzaPurchase(true, 0.5, 0.2, 3);
  await jest.advanceTimersByTimeAsync(5000);
  expectSales(5, 0.3);
  await jest.advanceTimersByTimeAsync(50000);
  expectSales(3, 0.2);
  await jest.advanceTimersByTimeAsync(10000);
  expectSales(0, 0);
  const lastCall = fetch.mock.calls.length - 1;
  expect(point('pizzasMade', 'success', lastCall).asInt).toBe('5');
  expect(point('pizzaCost', 'success', lastCall).asDouble).toBeCloseTo(0.3);
});

test('tracks completed requests once across application and router middleware', async () => {
  const { EventEmitter } = require('events');
  const next = jest.fn();
  for (let i = 0; i < 2; i++) {
    const req = { method: 'POST', baseUrl: '' };
    const res = new EventEmitter();
    metrics.requestTracker(req, res, next);
    req.baseUrl = '/api/order';
    metrics.requestTracker(req, res, next);
    req.route = { path: '/' };
    req.baseUrl = '';
    res.emit('finish');
  }
  await jest.advanceTimersByTimeAsync(10000);
  expect(next).toHaveBeenCalledTimes(4);
  expect(exportedMetrics().find((metric) => metric.name === 'http_requests_total').sum).toMatchObject({
    aggregationTemporality: 2, isMonotonic: true, dataPoints: [{
      asInt: '2', attributes: expect.arrayContaining([
        { key: 'endpoint', value: { stringValue: '/api/order/' } },
        { key: 'method', value: { stringValue: 'POST' } },
      ]),
    }],
  });
});

test('samples current CPU load and used memory as numeric percentage gauges every interval', async () => {
  const os = require('os');
  jest.spyOn(os, 'loadavg').mockReturnValue([1.5, 1, 1]);
  jest.spyOn(os, 'cpus').mockReturnValue([{}, {}, {}, {}]);
  jest.spyOn(os, 'totalmem').mockReturnValue(8000);
  jest.spyOn(os, 'freemem').mockReturnValue(2000);

  await jest.advanceTimersByTimeAsync(10000);
  const cpu = exportedMetrics().find((metric) => metric.name === 'cpuUsage');
  const memory = exportedMetrics().find((metric) => metric.name === 'memoryUsage');
  expect(cpu).toMatchObject({ unit: '%', gauge: { dataPoints: [{ asDouble: 37.5 }] } });
  expect(memory).toMatchObject({ unit: '%', gauge: { dataPoints: [{ asDouble: 75 }] } });
  expect(cpu.gauge).not.toHaveProperty('aggregationTemporality');
  expect(cpu.gauge).not.toHaveProperty('isMonotonic');
  expect(cpu.gauge.dataPoints[0]).not.toHaveProperty('startTimeUnixNano');

  os.loadavg.mockReturnValue([0.25, 1, 1]);
  os.freemem.mockReturnValue(4000);
  await jest.advanceTimersByTimeAsync(10000);
  expect(exportedMetrics(1).find((metric) => metric.name === 'cpuUsage').gauge.dataPoints[0].asDouble).toBe(6.25);
  expect(exportedMetrics(1).find((metric) => metric.name === 'memoryUsage').gauge.dataPoints[0].asDouble).toBe(50);
});

test('measures HTTP response latency once across nested middleware, including errors and slow responses', async () => {
  const { EventEmitter } = require('events');
  jest.spyOn(performance, 'now')
    .mockReturnValueOnce(1000).mockReturnValueOnce(1250)
    .mockReturnValueOnce(2000).mockReturnValueOnce(42500);
  for (const statusCode of [200, 500]) {
    const req = { method: 'GET', baseUrl: '' };
    const res = new EventEmitter();
    res.statusCode = statusCode;
    metrics.requestTracker(req, res, jest.fn());
    req.baseUrl = '/api/order';
    metrics.requestTracker(req, res, jest.fn());
    req.route = { path: '/menu' };
    res.emit('finish');
  }
  await jest.advanceTimersByTimeAsync(10000);
  const metric = exportedMetrics().find((metric) => metric.name === 'http_request_duration_seconds');
  expect(metric.unit).toBe('s');
  expect(metric.histogram.aggregationTemporality).toBe(2);
  const point = metric.histogram.dataPoints[0];
  expect(point.count).toBe('2');
  expect(point.sum).toBe(40.75);
  expect(point.bucketCounts[point.explicitBounds.indexOf(0.25)]).toBe('1');
  expect(point.bucketCounts.at(-1)).toBe('1');
  expect(point.bucketCounts.reduce((sum, count) => sum + Number(count), 0)).toBe(2);
  expect(point.attributes).toEqual(expect.arrayContaining([
    { key: 'method', value: { stringValue: 'GET' } },
    { key: 'endpoint', value: { stringValue: '/api/order/menu' } },
  ]));
});

test('returns a finite CPU percentage if no CPU information is available', () => {
  jest.spyOn(require('os'), 'cpus').mockReturnValue([]);
  expect(metrics.getCpuUsagePercentage()).toBe(0);
});

test('reports successful and failed login attempts over a rolling minute and expires idle attempts', async () => {
  const { EventEmitter } = require('events');
  const attempt = (operation, statusCode) => {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    metrics.authTracker(operation)({}, res, jest.fn());
    res.emit('finish');
  };
  const rates = () => Object.fromEntries(exportedMetrics(fetch.mock.calls.length - 1)
    .filter((metric) => metric.name === 'authAttemptsPerMinute')
    .map((metric) => {
      expect(metric.unit).toBe('1/min');
      expect(metric.gauge).not.toHaveProperty('aggregationTemporality');
      const point = metric.gauge.dataPoints[0];
      const status = point.attributes.find((attribute) => attribute.key === 'status').value.stringValue;
      return [status, Number(point.asInt)];
    }));

  await jest.advanceTimersByTimeAsync(5000);
  attempt('login', 200);
  attempt('register', 200);
  attempt('logout', 200);
  await jest.advanceTimersByTimeAsync(5000);
  expect(rates()).toEqual({ success: 1, failure: 0 });
  await jest.advanceTimersByTimeAsync(5000);
  attempt('login', 401);
  attempt('login', 500);
  await jest.advanceTimersByTimeAsync(5000);
  expect(rates()).toEqual({ success: 1, failure: 2 });
  await jest.advanceTimersByTimeAsync(50000);
  expect(rates()).toEqual({ success: 0, failure: 2 });
  await jest.advanceTimersByTimeAsync(10000);
  expect(rates()).toEqual({ success: 0, failure: 0 });
});

test('samples active users as a gauge that can increase and decrease', async () => {
  const { DB } = require('./database/database.js');
  const connection = await DB.getConnection();
  DB.query.mockResolvedValueOnce([{ activeUsers: 3 }]).mockResolvedValueOnce([{ activeUsers: 1 }]);
  await jest.advanceTimersByTimeAsync(10000);
  const first = exportedMetrics().find((metric) => metric.name === 'activeUsers');
  expect(first.gauge.dataPoints[0].asInt).toBe('3');
  expect(first.gauge).not.toHaveProperty('isMonotonic');
  expect(first.gauge).not.toHaveProperty('aggregationTemporality');
  await jest.advanceTimersByTimeAsync(10000);
  expect(exportedMetrics(1).find((metric) => metric.name === 'activeUsers').gauge.dataPoints[0].asInt).toBe('1');
  expect(connection.end).toHaveBeenCalledTimes(2);
});

test('keeps reporting other metrics on a database error and recovers the active-user gauge', async () => {
  const { DB } = require('./database/database.js');
  const connection = await DB.getConnection();
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  DB.query.mockRejectedValueOnce(new Error('database unavailable'));
  await jest.advanceTimersByTimeAsync(10000);
  expect(connection.end).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('Error collecting active users:', 'database unavailable');
  expect(exportedMetrics().some((metric) => metric.name === 'activeUsers')).toBe(false);
  expect(exportedMetrics().some((metric) => metric.name === 'cpuUsage')).toBe(true);
  await jest.advanceTimersByTimeAsync(10000);
  expect(exportedMetrics(1).find((metric) => metric.name === 'activeUsers').gauge.dataPoints[0].asInt).toBe('0');
});

test('reports all five metric groups on the requested interval and returns a cancellable timer', async () => {
  const { EventEmitter } = require('events');
  const res = new EventEmitter();
  metrics.requestTracker({ method: 'GET', route: { path: '/' } }, res, jest.fn());
  res.emit('finish');
  const timer = metrics.sendMetricsPeriodically(2000);
  expect(jest.getTimerCount()).toBe(1);
  await jest.advanceTimersByTimeAsync(1999);
  expect(fetch).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(exportedMetrics().map((metric) => metric.name)).toEqual(expect.arrayContaining([
    'http_requests_total', 'cpuUsage', 'memoryUsage', 'userOperations', 'pizzaPurchases', 'authOperations',
  ]));
  clearInterval(timer);
  await jest.advanceTimersByTimeAsync(10000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('catches collection errors and reports the retained counters on the next interval', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(require('os'), 'loadavg').mockImplementationOnce(() => { throw new Error('OS unavailable'); });
  metrics.pizzaPurchase(true, 0.5, 0.05);
  await jest.advanceTimersByTimeAsync(10000);
  expect(log).toHaveBeenCalledWith('Error pushing metrics:', 'OS unavailable');
  expect(fetch).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(10000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(point('pizzaPurchases', 'success').asInt).toBe('1');
});

test('skips overlapping exports while a previous send is pending', async () => {
  let finishSend;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));
  metrics.sendMetricsPeriodically(1000);
  await jest.advanceTimersByTimeAsync(3000);
  expect(fetch).toHaveBeenCalledTimes(1);
  finishSend({ ok: true });
  await jest.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  ['HTTP rejection', () => fetch.mockResolvedValueOnce({ ok: false, status: 503 })],
  ['network failure', () => fetch.mockRejectedValueOnce(new Error('offline'))],
])('contains %s and keeps the measurements for the next export', async (_description, fail) => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  fail();
  metrics.pizzaPurchase(true, 1, 0.05);
  await jest.advanceTimersByTimeAsync(20000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(point('pizzasMade', 'success', 1).asInt).toBe('1');
  expect(exportedMetrics(1).find((metric) => metric.name === 'pizzasSoldPerMinute').gauge.dataPoints[0].asInt).toBe('1');
  expect(exportedMetrics(1).find((metric) => metric.name === 'revenuePerMinute').gauge.dataPoints[0].asDouble).toBe(0.05);
});

test('uses the standalone root metrics config in local development', () => {
  jest.resetModules();
  jest.clearAllTimers();
  jest.doMock('./config.js', () => ({}));
  jest.doMock('../config.js', () => metricsConfig);
  require('./metrics.js');
  expect(jest.getTimerCount()).toBe(1);
});

test('does not schedule exports without credentials', () => {
  jest.resetModules();
  jest.clearAllTimers();
  jest.doMock('./config.js', () => ({ metrics: {} }));
  require('./metrics.js');
  expect(jest.getTimerCount()).toBe(0);
});
