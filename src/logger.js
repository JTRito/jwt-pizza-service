const serviceConfig = require('./config.js');
const config = serviceConfig.logging || (process.env.NODE_ENV === 'test' ? {} : require('../config.js').logging);

const REDACTED = '[REDACTED]';
const sensitiveKey = /password|passwd|secret|token|authorization|cookie|api.?key|email|phone|address|credential|name|ssn|social.?security|credit.?card|card.?number|cvv|account.?number|access.?key|private.?key|birth|\bdob\b/i;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const jwtPattern = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const bcryptPattern = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g;

class Logger {
  httpLogger(req, res, next) {
    let responseBody;
    const originalSend = res.send;

    res.send = function send(body) {
      responseBody = body;
      return originalSend.call(this, body);
    };

    res.once('finish', () => {
      const hasAuthorization = Boolean(req.headers.authorization);
      this.log('http', {
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        authorizationHeader: hasAuthorization ? 'present' : 'absent',
        user: hasAuthorization ? this.userIdentity(req.user) : undefined,
        requestBody: req.body,
        responseBody: this.parseResponseBody(responseBody),
      }, this.statusToLogLevel(res.statusCode));
    });

    next();
  }

  userIdentity(user) {
    if (!user) return 'unknown';
    return { id: user.id, roles: (user.roles || []).map(({ role }) => role) };
  }

  parseResponseBody(body) {
    if (body === undefined) return undefined;
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch {
        return body;
      }
    }
    return body;
  }

  logDatabaseQuery(sql) {
    // Keep the SQL structure while preventing inline literals from leaking values.
    const safeSql = String(sql).replace(/'(?:''|[^'])*'/g, '?').replace(/"(?:""|[^"])*"/g, '?');
    this.log('database', { query: safeSql });
  }

  logFactoryRequest(requestBody, responseBody, statusCode) {
    this.log('factory', { requestBody, responseBody, statusCode }, !statusCode || statusCode >= 500 ? 'error' : 'info');
  }

  logException(error, req) {
    this.log('exception', {
      message: error?.message || 'Unhandled exception',
      method: req?.method,
      path: req?.path,
      user: req?.headers?.authorization ? this.userIdentity(req.user) : undefined,
    }, 'error');
  }

  sanitize(value) {
    const scrub = (entry, key) => {
      if (key && sensitiveKey.test(key) && !(key === 'authorizationHeader' && ['present', 'absent'].includes(entry))) return REDACTED;
      if (typeof entry === 'string') {
        return entry.replace(emailPattern, REDACTED).replace(jwtPattern, REDACTED).replace(bcryptPattern, REDACTED);
      }
      if (Array.isArray(entry)) return entry.map((item) => scrub(item));
      if (entry && typeof entry === 'object') {
        return Object.fromEntries(Object.entries(entry).map(([childKey, childValue]) => [childKey, scrub(childValue, childKey)]));
      }
      return entry;
    };
    return scrub(value);
  }

  statusToLogLevel(statusCode) {
    if (statusCode >= 500) return 'error';
    if (statusCode >= 400) return 'warn';
    return 'info';
  }

  log(type, logData, level = 'info') {
    if (!config?.endpointUrl || !config?.accountId || !config?.apiKey) return;
    const labels = { component: config.source || 'jwt-pizza-service', level, type };
    const values = [(BigInt(Date.now()) * 1000000n).toString(), JSON.stringify(this.sanitize(logData))];
    const event = { streams: [{ stream: labels, values: [values] }] };

    this.sendToGrafana(event).catch(() => {
      // Logging failures must not affect the request being served.
    });
  }

  async sendToGrafana(event) {
    const response = await fetch(config.endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.accountId}:${config.apiKey}`,
      },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Grafana returned HTTP ${response.status}`);
  }
}

module.exports = new Logger();
