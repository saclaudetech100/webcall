'use strict';

const jwt = require('jsonwebtoken');
const cookie = require('cookie');

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,24}$/;

function createAuth({ config, db }) {
  const maxAgeMs = config.sessionHours * 3600 * 1000;

  function signToken(user) {
    return jwt.sign({ sub: String(user.id), usr: user.username }, config.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: config.sessionHours * 3600,
    });
  }

  /** Returns the user row for a valid token, or null. Always re-checks the database so a
   *  deleted account cannot keep using an old token. */
  function userFromToken(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return null;
    try {
      // Pinning the algorithm blocks "alg: none" and algorithm-confusion attacks.
      const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
      const id = Number.parseInt(payload.sub, 10);
      if (!Number.isSafeInteger(id)) return null;
      return db.getUserById(id);
    } catch {
      return null;
    }
  }

  function tokenFromCookieHeader(header) {
    if (!header) return null;
    try {
      return cookie.parse(header)[config.cookieName] || null;
    } catch {
      return null;
    }
  }

  function setSessionCookie(res, user) {
    res.cookie(config.cookieName, signToken(user), {
      httpOnly: true, // not readable from JavaScript, so XSS cannot steal the session
      secure: config.cookieSecure,
      sameSite: 'strict', // never sent on cross-site requests (CSRF defence)
      path: '/',
      maxAge: maxAgeMs,
    });
  }

  function clearSessionCookie(res) {
    res.clearCookie(config.cookieName, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'strict',
      path: '/',
    });
  }

  function requireAuth(req, res, next) {
    const user = userFromToken(tokenFromCookieHeader(req.headers.cookie));
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    req.user = user;
    return next();
  }

  return {
    signToken,
    userFromToken,
    tokenFromCookieHeader,
    setSessionCookie,
    clearSessionCookie,
    requireAuth,
  };
}

function validateCredentials(body) {
  if (!body || typeof body !== 'object') return 'Invalid request';
  const { username, password } = body;
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    return 'Username must be 3-24 characters: letters, digits, dot, dash or underscore';
  }
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters';
  }
  // bcrypt silently ignores everything after 72 bytes, so refuse longer passwords instead
  // of pretending they are fully used.
  if (Buffer.byteLength(password, 'utf8') > 72) {
    return 'Password must be at most 72 bytes';
  }
  return null;
}

module.exports = { createAuth, validateCredentials, USERNAME_RE };
