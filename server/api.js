'use strict';

const express = require('express');
const bcrypt = require('bcrypt');
const { validateCredentials } = require('./auth');
const { FixedWindowLimiter, httpRateLimit } = require('./rateLimit');

function createApiRouter({ config, db, auth, turnService, log }) {
  const router = express.Router();

  // Rate limits. Keys use req.ip, which Express takes from X-Forwarded-For only when the
  // request comes from the trusted proxy (Nginx on loopback).
  const loginIpLimiter = new FixedWindowLimiter({ windowMs: 15 * 60_000, max: 30 });
  const loginUserFailLimiter = new FixedWindowLimiter({ windowMs: 15 * 60_000, max: 8 });
  const registerLimiter = new FixedWindowLimiter({ windowMs: 60 * 60_000, max: 10 });
  const turnLimiter = new FixedWindowLimiter({ windowMs: 60_000, max: 30 });
  const historyLimiter = new FixedWindowLimiter({ windowMs: 60_000, max: 60 });

  // Used to spend the same bcrypt time when the username does not exist, so response
  // timing does not reveal which usernames are registered.
  const dummyHash = bcrypt.hashSync('timing-equaliser-not-a-password', config.bcryptRounds);

  // CSRF defence in depth (the cookie is already SameSite=Strict): state-changing requests
  // must be JSON and, when the browser sends an Origin header, it must be one of ours.
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
    return next();
  });

  router.post(
    '/register',
    httpRateLimit(registerLimiter, (req) => req.ip, 'Too many accounts created from this address. Try again later.'),
    async (req, res) => {
      const problem = validateCredentials(req.body);
      if (problem) return res.status(400).json({ error: problem });
      const { username, password } = req.body;
      if (db.getUserByName(username)) {
        return res.status(409).json({ error: 'That username is already taken' });
      }
      try {
        const hash = await bcrypt.hash(password, config.bcryptRounds);
        const user = db.createUser(username, hash);
        auth.setSessionCookie(res, user);
        log.info(`user registered: ${user.username} (#${user.id})`);
        return res.status(201).json({ user: { id: user.id, username: user.username } });
      } catch (err) {
        // UNIQUE constraint catches two simultaneous registrations of the same name.
        if (err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          return res.status(409).json({ error: 'That username is already taken' });
        }
        log.error('register failed', err);
        return res.status(500).json({ error: 'Registration failed' });
      }
    }
  );

  router.post(
    '/login',
    httpRateLimit(loginIpLimiter, (req) => req.ip, 'Too many login attempts. Try again in a few minutes.'),
    async (req, res) => {
      const body = req.body || {};
      const username = typeof body.username === 'string' ? body.username.slice(0, 64) : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!username || !password || Buffer.byteLength(password, 'utf8') > 72) {
        return res.status(400).json({ error: 'Invalid username or password' });
      }
      const userKey = username.toLowerCase();
      if (loginUserFailLimiter.isBlocked(userKey)) {
        res.set('Retry-After', '900');
        return res.status(429).json({ error: 'Too many failed attempts for this account. Try again in 15 minutes.' });
      }
      const row = db.getUserByName(username);
      const ok = await bcrypt.compare(password, row ? row.password_hash : dummyHash);
      if (!row || !ok) {
        loginUserFailLimiter.hit(userKey);
        log.warn(`failed login for "${userKey}" from ${req.ip}`);
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      loginUserFailLimiter.reset(userKey);
      auth.setSessionCookie(res, row);
      return res.json({ user: { id: row.id, username: row.username } });
    }
  );

  router.post('/logout', (req, res) => {
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });

  router.get('/me', auth.requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ user: { id: req.user.id, username: req.user.username } });
  });

  // Short-lived TURN credentials, only for logged-in users.
  router.get(
    '/turn',
    auth.requireAuth,
    httpRateLimit(turnLimiter, (req) => `u${req.user.id}`),
    (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(turnService.iceServersFor(req.user.id));
    }
  );

  router.get(
    '/history',
    auth.requireAuth,
    httpRateLimit(historyLimiter, (req) => `u${req.user.id}`),
    (req, res) => {
      const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
      const rows = db.getHistory(req.user.id, limit).map((r) => ({
        id: r.id,
        peer: r.peer,
        direction: r.direction,
        status: r.status,
        endReason: r.end_reason,
        startedAt: r.started_at,
        answeredAt: r.answered_at,
        endedAt: r.ended_at,
        durationSec: r.duration_sec,
        screenShared: r.screen_shared === 1,
      }));
      res.set('Cache-Control', 'no-store');
      res.json({ calls: rows });
    }
  );

  router.use((req, res) => res.status(404).json({ error: 'Not found' }));

  return router;
}

module.exports = { createApiRouter };
