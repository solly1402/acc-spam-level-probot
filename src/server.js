'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const logger = require('./logger');

function startHealthServer({ config, getHealthSnapshot, getDetailedStatus }) {
  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
    };

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, headers);
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, headers);
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'bad_request' }));
      return;
    }

    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

    // Primary keep-alive & Render health check endpoints (supports GET and UptimeRobot HEAD)
    if (pathname === '/' || pathname === '/health' || pathname === '/healthz' || pathname === '/ping') {
      const snapshot = getHealthSnapshot();
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : JSON.stringify(snapshot));
      return;
    }

    // Detailed runtime telemetry endpoint (protected if STATUS_TOKEN is set)
    if (pathname === '/status') {
      let authorized = true;
      if (config.statusToken) {
        const queryKey = parsedUrl.searchParams.get('key') || '';
        const authHeader = req.headers.authorization || '';
        const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        authorized = queryKey === config.statusToken || bearerKey === config.statusToken;
      }

      if (!authorized) {
        res.writeHead(401, headers);
        res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      const details = getDetailedStatus(Boolean(config.statusToken));
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : JSON.stringify(details));
      return;
    }

    res.writeHead(404, headers);
    res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: false, error: 'not_found' }));
  });

  // Prevent socket leaks over multi-week uptime from slow or dropped monitor connections
  server.requestTimeout = 10_000;
  server.headersTimeout = 12_000;
  server.keepAliveTimeout = 5_000;

  server.on('clientError', (err, socket) => {
    if (socket.writable && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      logger.info(`HTTP health server listening on http://${config.host}:${config.port} (/health)`);
      resolve(server);
    });
  });
}

module.exports = {
  startHealthServer,
};
