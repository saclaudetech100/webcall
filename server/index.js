'use strict';

const http = require('http');
const path = require('path');
const express = require('express');

const config = require('./config');
const { openDatabase } = require('./db');
const { createAuth } = require('./auth');
const { createTurnService } = require('./turn');
const { createApiRouter } = require('./api');
const { createSignaling } = require('./signaling');

const ts = () => new Date().toISOString();
const log = {
  info: (...a) => console.log(ts(), 'INFO ', ...a),
  warn: (...a) => console.warn(ts(), 'WARN ', ...a),
  error: (...a) => console.error(ts(), 'ERROR', ...a),
};

const db = openDatabase(config.dbPath);
const auth = createAuth({ config, db });
const turnService = createTurnService(config.turn);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

// Security headers. The CSP only allows our own scripts and styles (no inline code), which
// sharply limits what an XSS bug could do. Nginx adds HSTS.
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'microphone=(self), display-capture=(self), camera=(), geolocation=()',
  });
  next();
});

app.use(express.json({ limit: '10kb' }));
app.use('/api', createApiRouter({ config, db, auth, turnService, log }));

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use(
  express.static(path.join(config.root, 'public'), {
    index: 'index.html',
    setHeaders(res, filePath) {
      // HTML is never cached, so a new deploy is picked up at once; JS/CSS revalidate.
      if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-store');
      else res.set('Cache-Control', 'no-cache');
    },
  })
);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  log.error('unhandled error', err);
  return res.status(500).json({ error: 'Internal server error' });
});

const server = http.createServer(app);
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;

const signaling = createSignaling(server, { config, db, auth, log });

server.listen(config.port, config.host, () => {
  log.info(`webcall listening on http://${config.host}:${config.port} (${config.isProd ? 'production' : 'development'})`);
  log.info(`allowed origins: ${config.allowedOrigins.join(', ')}`);
  log.info(config.turn.enabled ? `TURN: ${config.turn.host}:${config.turn.port}` : 'TURN: disabled (TURN_HOST not set)');
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down`);
  signaling.close();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', err));
