jest.mock('../database/database.js', () => ({ DB: { addDinerOrder: jest.fn() }, Role: {} }));
jest.mock('../config.js', () => ({ factory: { url: 'https://factory.example', apiKey: 'test-key' } }));
jest.mock('../metrics.js', () => ({ pizzaPurchase: jest.fn(), requestTracker: (req, res, next) => next() }));
jest.mock('./authRouter.js', () => ({
  authRouter: {
    authenticateToken: (req, res, next) => {
      req.user = { id: 1, name: 'Diner', email: 'diner@example.com' };
      next();
    },
  },
}));

const express = require('express');
const request = require('supertest');
const { DB } = require('../database/database.js');
const metrics = require('../metrics.js');
const orderRouter = require('./orderRouter.js');
const app = express();
app.use(express.json());
app.use('/api/order', orderRouter);
// Express recognizes error middleware by its four-argument signature.
// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => res.status(500).json({ message: error.message }));

const order = { id: 7, items: [{ price: 0.05 }, { price: '0.025' }] };
let originalFetch;

beforeEach(() => {
  jest.clearAllMocks();
  DB.addDinerOrder.mockResolvedValue(order);
  originalFetch = global.fetch;
  global.fetch = jest.fn();
  jest.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1250);
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

test('records one successful purchase with the quantity, total price, and factory latency', async () => {
  fetch.mockResolvedValue({ ok: true, json: async () => ({ reportUrl: '/report', jwt: 'pizza-jwt' }) });
  const response = await request(app).post('/api/order').send(order);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ order, followLinkToEndChaos: '/report', jwt: 'pizza-jwt' });
  expect(metrics.pizzaPurchase).toHaveBeenCalledTimes(1);
  expect(metrics.pizzaPurchase).toHaveBeenCalledWith(true, 0.25, expect.closeTo(0.075), 2);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('records an unsuccessful factory response with zero price and quantity', async () => {
  fetch.mockResolvedValue({ ok: false, json: async () => ({ reportUrl: '/report' }) });
  const response = await request(app).post('/api/order').send(order);
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: '/report' });
  expect(metrics.pizzaPurchase).toHaveBeenCalledTimes(1);
  expect(metrics.pizzaPurchase).toHaveBeenCalledWith(false, 0.25, 0, 0);
});

test.each(['network', 'invalid JSON'])('records %s failures once and preserves error handling', async (failure) => {
  const error = new Error(failure);
  if (failure === 'network') {
    fetch.mockRejectedValue(error);
  } else {
    fetch.mockResolvedValue({ ok: true, json: async () => { throw error; } });
  }
  const response = await request(app).post('/api/order').send(order);
  expect(response.status).toBe(500);
  expect(response.body.message).toBe(failure);
  expect(metrics.pizzaPurchase).toHaveBeenCalledTimes(1);
  expect(metrics.pizzaPurchase).toHaveBeenCalledWith(false, 0.25, 0, 0);
});

test('does not count a database failure as a factory attempt', async () => {
  DB.addDinerOrder.mockRejectedValue(new Error('database unavailable'));
  const response = await request(app).post('/api/order').send(order);
  expect(response.status).toBe(500);
  expect(fetch).not.toHaveBeenCalled();
  expect(metrics.pizzaPurchase).not.toHaveBeenCalled();
});
