const os = require('os');
// CI puts metrics in src/config.js; local development keeps metrics under the
// metrics key in the service root config.js, alongside logging configuration.
const serviceConfig = require('./config.js');
let config = serviceConfig.metrics;
if (!config) {
  try {
    const rootConfig = require('../config.js');
    config = rootConfig.metrics || rootConfig;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    config = {};
  }
}

const startTimeUnixNano = (BigInt(Date.now()) * 1000000n).toString();
const requests = new Map();
const requestContext = Symbol('requestMetrics');
let reportingTimer;
let sending = false;
const authOperations = createOperations(['register', 'login', 'logout']);
const authAttempts = { success: [], failure: [] };
const userOperations = createOperations(['create', 'get', 'list', 'update', 'delete']);
const latencyBounds = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const requestLatencyBounds = [0.005, 0.01, 0.025, 0.05, ...latencyBounds];
const purchases = {};
let recentPurchases = [];
for (const status of ['success', 'failure']) {
  purchases[status] = { count: 0, pizzas: 0, cost: 0, latency: 0, buckets: Array(latencyBounds.length + 1).fill(0) };
}

// Latency is in seconds; price is the total order price in the menu's currency.
// A purchase can contain multiple pizzas, so count those separately from requests.
function pizzaPurchase(success, latency, price, quantity = 1) {
  const purchase = purchases[success ? 'success' : 'failure'];
  purchase.count++;
  purchase.latency += latency;
  const bucket = latencyBounds.findIndex((bound) => latency <= bound);
  purchase.buckets[bucket === -1 ? latencyBounds.length : bucket]++;
  if (success) {
    purchase.pizzas += quantity;
    purchase.cost += price;
    recentPurchases.push({ time: performance.now(), quantity, price });
  }
}

function requestTracker(req, res, next) {
  // Routers update the mount path, but only one listener counts the response.
  if (!req[requestContext]) {
    req[requestContext] = { start: performance.now() };
    res.once('finish', () => {
      const latency = (performance.now() - req[requestContext].start) / 1000;
      const route = req.route?.path || '';
      // Middleware endpoints such as /api/docs have a mount path but no route.
      const unmatched = route === '*' || (!route && res.statusCode === 404);
      const path = unmatched ? 'unmatched' : `${req[requestContext].baseUrl}${route}` || 'unmatched';
      const key = `[${req.method}] ${path}`;
      const request = requests.get(key) || {
        method: req.method, endpoint: path, count: 0, latency: 0, buckets: Array(requestLatencyBounds.length + 1).fill(0),
      };
      request.count++;
      request.latency += latency;
      const bucket = requestLatencyBounds.findIndex((bound) => latency <= bound);
      request.buckets[bucket === -1 ? requestLatencyBounds.length : bucket]++;
      requests.set(key, request);
    });
  }
  req[requestContext].baseUrl = req.baseUrl || '';
  next();
}

function createOperations(operations) {
  return Object.fromEntries(operations.map((operation) => [operation, { success: 0, failure: 0 }]));
}

function operationTracker(operations, operation, attempts) {
  const outcomes = operations[operation];
  return (req, res, next) => {
    res.once('finish', () => {
      const success = res.statusCode >= 200 && res.statusCode < 300;
      const status = success ? 'success' : 'failure';
      outcomes[status]++;
      if (attempts) attempts[status].push(performance.now());
    });
    next();
  };
}

function authTracker(operation) {
  return operationTracker(authOperations, operation, operation === 'login' ? authAttempts : undefined);
}

function userTracker(operation) {
  return operationTracker(userOperations, operation);
}

function createMetric(name, unit, type, value, attributes = {}) {
  return {
    name,
    unit,
    [type]: {
      ...(type === 'gauge' ? {} : { aggregationTemporality: 2 }), // OTLP cumulative aggregation.
      ...(type === 'sum' ? { isMonotonic: true } : {}),
      dataPoints: [{
        ...value,
        ...(type === 'gauge' ? {} : { startTimeUnixNano }),
        timeUnixNano: (BigInt(Date.now()) * 1000000n).toString(),
        attributes: Object.entries({ source: config.source, ...attributes }).map(([key, value]) => ({
          key,
          value: { stringValue: String(value) },
        })),
      }],
    },
  };
}

function collectHttpMetrics() {
  // Grafana calculates requests/minute with rate(http_requests_total[1m]) * 60
  // and groups by method, so no separate GET/PUT/POST/DELETE counters are needed.
  return Array.from(requests.values()).flatMap(({ method, endpoint, count, latency, buckets }) => [
    createMetric('http_requests_total', '1', 'sum', { asInt: String(count) }, { method, endpoint }),
    createMetric('http_request_duration_seconds', 's', 'histogram', {
      count: String(count), sum: latency, explicitBounds: requestLatencyBounds, bucketCounts: buckets.map(String),
    }, { method, endpoint }),
  ]);
}

function collectSystemMetrics() {
  return [
    createMetric('cpuUsage', '%', 'gauge', { asDouble: getCpuUsagePercentage() }),
    createMetric('memoryUsage', '%', 'gauge', { asDouble: getMemoryUsagePercentage() }),
  ];
}

function collectOperationMetrics(name, operations) {
  return Object.entries(operations).flatMap(([operation, outcomes]) =>
    Object.entries(outcomes).map(([status, count]) =>
      createMetric(name, '1', 'sum', { asInt: String(count) }, { operation, status })));
}

function collectAuthMetrics() {
  const metrics = collectOperationMetrics('authOperations', authOperations);
  const cutoff = performance.now() - 60000;
  for (const status of ['success', 'failure']) {
    // Report login attempts in the last 60 seconds, regardless of export period.
    authAttempts[status] = authAttempts[status].filter((time) => time > cutoff);
    metrics.push(createMetric('authAttemptsPerMinute', '1/min', 'gauge', {
      asInt: String(authAttempts[status].length),
    }, { status }));
  }
  return metrics;
}

async function collectUserMetrics() {
  const metrics = collectOperationMetrics('userOperations', userOperations);
  try {
    const { DB } = require('./database/database.js');
    const connection = await DB.getConnection();
    try {
      // Count users rather than sessions, including logins from before a restart.
      const [row] = await DB.query(connection, 'SELECT COUNT(DISTINCT userId) AS activeUsers FROM auth');
      metrics.push(createMetric('activeUsers', '1', 'gauge', { asInt: String(row.activeUsers) }));
    } finally {
      await connection.end();
    }
  } catch (error) {
    // Keep reporting other metrics if the active-user count is unavailable.
    console.error('Error collecting active users:', error.message);
  }
  return metrics;
}

function collectPurchaseMetrics() {
  const cutoff = performance.now() - 60000;
  recentPurchases = recentPurchases.filter((purchase) => purchase.time > cutoff);
  let pizzasSold = 0;
  let revenue = 0;
  for (const purchase of recentPurchases) {
    pizzasSold += purchase.quantity;
    revenue += purchase.price;
  }
  const metrics = [
    createMetric('pizzasSoldPerMinute', '1/min', 'gauge', { asInt: String(pizzasSold) }),
    // Revenue uses the menu's currency and includes only successful purchases.
    createMetric('revenuePerMinute', '1/min', 'gauge', { asDouble: revenue }),
    createMetric('pizzaCreationFailures', '1', 'sum', { asInt: String(purchases.failure.count) }),
  ];
  for (const [status, purchase] of Object.entries(purchases)) {
    const attributes = { status };
    metrics.push(createMetric('pizzaPurchases', '1', 'sum', { asInt: String(purchase.count) }, attributes));
    metrics.push(createMetric('pizzasMade', '1', 'sum', { asInt: String(purchase.pizzas) }, attributes));
    metrics.push(createMetric('pizzaCost', '1', 'sum', { asDouble: purchase.cost }, attributes));
    metrics.push(createMetric('pizzaFactoryLatency', 's', 'histogram', {
      count: String(purchase.count),
      sum: purchase.latency,
      explicitBounds: latencyBounds,
      bucketCounts: purchase.buckets.map(String),
    }, attributes));
  }

  return metrics;
}

async function sendToGrafana(metrics) {
  const response = await fetch(config.endpointUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.accountId}:${config.apiKey}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics }] }] }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`HTTP status: ${response.status}`);
  }
}

function sendMetricsPeriodically(period = 10000) {
  if (!config.endpointUrl || !config.accountId || !config.apiKey) {
    return;
  }
  clearInterval(reportingTimer);
  reportingTimer = setInterval(async () => {
    if (sending) return;
    sending = true;
    try {
      const metrics = [
        ...collectHttpMetrics(),
        ...collectSystemMetrics(),
        ...await collectUserMetrics(),
        ...collectPurchaseMetrics(),
        ...collectAuthMetrics(),
      ];
      await sendToGrafana(metrics);
    } catch (error) {
      console.error('Error pushing metrics:', error.message);
    } finally {
      sending = false;
    }
  }, period);
  // Reporting must not keep the process alive after the HTTP server closes.
  reportingTimer.unref();
  return reportingTimer;
}

function getCpuUsagePercentage() {
  const cpuCount = os.cpus().length;
  const cpuUsage = cpuCount ? os.loadavg()[0] / cpuCount : 0;
  return Number((cpuUsage * 100).toFixed(2));
}

function getMemoryUsagePercentage() {
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const usedMemory = totalMemory - freeMemory;
  const memoryUsage = (usedMemory / totalMemory) * 100;
  return Number(memoryUsage.toFixed(2));
}

sendMetricsPeriodically();

module.exports = { pizzaPurchase, requestTracker, authTracker, userTracker, sendMetricsPeriodically, getCpuUsagePercentage, getMemoryUsagePercentage };
