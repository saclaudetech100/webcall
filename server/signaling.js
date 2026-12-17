'use strict';

const crypto = require('crypto');
const proxyaddr = require('proxy-addr');
const { WebSocketServer, WebSocket } = require('ws');
const { USERNAME_RE } = require('./auth');
const { FixedWindowLimiter, TokenBucket } = require('./rateLimit');

/*
 * Signaling server.
 *
 * The server is the single source of truth for call state (who is ringing whom, who is in a
 * call, who is sharing). Clients only relay SDP/ICE through it to the peer of their current
 * call, so a client can never send signaling to a user it is not in a call with.
 *
 * Client -> server message types (anything else is rejected):
 *   ping, call-request, call-accept, call-reject, hangup, sdp, ice,
 *   screen-start, screen-stop, media-state
 */

const CALL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SDP = 60_000;
const HANGUP_REASONS = new Set(['hangup', 'network', 'error', 'media-error']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCallId = (v) => typeof v === 'string' && CALL_ID_RE.test(v);
const isOptStr = (v, max) => v === undefined || v === null || (typeof v === 'string' && v.length <= max);

/** Validates an RTCSessionDescriptionInit and returns a clean copy, or null. */
function cleanDescription(d) {
  if (!isObj(d)) return null;
  if (d.type !== 'offer' && d.type !== 'answer') return null;
  if (typeof d.sdp !== 'string' || d.sdp.length > MAX_SDP || !d.sdp.startsWith('v=0')) return null;
  return { type: d.type, sdp: d.sdp };
}

/** Validates an RTCIceCandidateInit and returns a clean copy, or null. */
function cleanCandidate(c) {
  if (!isObj(c)) return null;
  if (typeof c.candidate !== 'string' || c.candidate.length > 1024) return null;
  if (!isOptStr(c.sdpMid, 64) || !isOptStr(c.usernameFragment, 256)) return null;
  if (c.sdpMLineIndex !== undefined && c.sdpMLineIndex !== null &&
      !(Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 128)) return null;
  const out = { candidate: c.candidate };
  if (c.sdpMid !== undefined) out.sdpMid = c.sdpMid;
  if (c.sdpMLineIndex !== undefined) out.sdpMLineIndex = c.sdpMLineIndex;
  if (c.usernameFragment !== undefined) out.usernameFragment = c.usernameFragment;
  return out;
}

// Whitelist of message types and their validators.
const VALIDATORS = {
  ping: () => true,
  'call-request': (m) => typeof m.to === 'string' && USERNAME_RE.test(m.to),
  'call-accept': (m) => isCallId(m.callId),
  'call-reject': (m) => isCallId(m.callId),
  hangup: (m) => isCallId(m.callId) && (m.reason === undefined || HANGUP_REASONS.has(m.reason)),
  sdp: (m) => isCallId(m.callId) && cleanDescription(m.description) !== null,
  ice: (m) => isCallId(m.callId) && cleanCandidate(m.candidate) !== null,
  'screen-start': (m) => isCallId(m.callId) && typeof m.hasAudio === 'boolean',
  'screen-stop': (m) => isCallId(m.callId),
  'media-state': (m) => isCallId(m.callId) && typeof m.muted === 'boolean',
};

function createSignaling(server, { config, db, auth, log }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024, // SDP with audio + video fits easily; anything bigger is refused
    perMessageDeflate: false,
  });

  const trust = proxyaddr.compile(config.trustProxy.split(',').map((s) => s.trim()));
  const upgradeLimiter = new FixedWindowLimiter({ windowMs: 60_000, max: 30 }); // per IP
  const callRequestLimiter = new FixedWindowLimiter({ windowMs: 60_000, max: 10 }); // per user
  const screenLimiter = new FixedWindowLimiter({ windowMs: 60_000, max: 20 }); // per user

  /** userId -> client { id, username, ws, callId, graceTimer, bucket, violations } */
  const clients = new Map();
  /** callId -> call */
  const calls = new Map();

  // ---------------------------------------------------------------- helpers

  function send(client, msg) {
    if (client && client.ws && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(msg));
    }
  }

  function sendError(client, code, message, extra = {}) {
    send(client, { type: 'error', code, message, ...extra });
  }

  function peerOf(call, userId) {
    return clients.get(call.callerId === userId ? call.calleeId : call.callerId) || null;
  }

  function findClientByName(username) {
    const lower = username.toLowerCase();
    for (const c of clients.values()) {
      if (c.username.toLowerCase() === lower) return c;
    }
    return null;
  }

  function callInfoFor(client) {
    const call = client.callId && calls.get(client.callId);
    if (!call) return null;
    const isCaller = call.callerId === client.id;
    return {
      callId: call.id,
      state: call.state,
      role: isCaller ? 'caller' : 'callee',
      peer: isCaller ? call.calleeName : call.callerName,
      screenSharer: call.screenSharerId ? (call.screenSharerId === call.callerId ? call.callerName : call.calleeName) : null,
    };
  }

  let presenceTimer = null;
  function schedulePresence() {
    if (presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      const users = [];
      for (const c of clients.values()) {
        if (c.ws || c.callId) {
          users.push({ username: c.username, status: c.callId ? 'busy' : 'online' });
        }
      }
      users.sort((a, b) => a.username.localeCompare(b.username));
      const payload = JSON.stringify({ type: 'presence', users });
      for (const c of clients.values()) {
        if (c.ws && c.ws.readyState === WebSocket.OPEN) c.ws.send(payload);
      }
    }, 150);
  }

  function recordCall(call, status, reason) {
    const endedAt = Date.now();
    try {
      db.insertCall({
        id: call.id,
        callerId: call.callerId,
        calleeId: call.calleeId,
        startedAt: call.createdAt,
        answeredAt: call.answeredAt || null,
        endedAt,
        durationSec: call.answeredAt ? Math.round((endedAt - call.answeredAt) / 1000) : 0,
        status,
        endReason: reason,
        screenShared: call.screenUsed ? 1 : 0,
      });
    } catch (err) {
      log.error('could not record call', err);
    }
  }

  /** Ends a call, records it and tells both parties. Idempotent. */
  function endCall(call, reason, byClient = null) {
    if (call.ended) return;
    call.ended = true;
    clearTimeout(call.timer);
    let status = 'missed';
    if (call.answeredAt) status = 'answered';
    else if (reason === 'rejected') status = 'rejected';
    recordCall(call, status, reason);
    calls.delete(call.id);

    for (const uid of [call.callerId, call.calleeId]) {
      const c = clients.get(uid);
      if (!c || c.callId !== call.id) continue;
      c.callId = null;
      send(c, { type: 'call-ended', callId: call.id, reason, by: byClient ? byClient.username : null });
      if (!c.ws) {
        // The user was only kept around because of this call; they are gone now.
        clearTimeout(c.graceTimer);
        clients.delete(uid);
      }
    }
    log.info(`call ${call.id.slice(0, 8)} ${call.callerName} -> ${call.calleeName} ended: ${reason} (${status})`);
    schedulePresence();
  }

  /** Records a call attempt that never rang (busy / offline). */
  function recordFailedAttempt(caller, calleeId, status, reason) {
    recordCall(
      { id: crypto.randomUUID(), callerId: caller.id, calleeId, createdAt: Date.now(), answeredAt: null, screenUsed: false },
      status,
      reason
    );
  }

  /** Returns the call if `client` is in it (and it is in `state`, when given). */
  function ownCall(client, callId, state) {
    const call = calls.get(callId);
    if (!call || client.callId !== callId) return null;
    if (state && call.state !== state) return null;
    return call;
  }

  // ---------------------------------------------------------------- handlers

  const HANDLERS = {
    ping(client) {
      send(client, { type: 'pong', t: Date.now() });
    },

    'call-request'(client, msg) {
      if (!callRequestLimiter.hit(`u${client.id}`).ok) {
        return send(client, { type: 'call-failed', to: msg.to, reason: 'rate-limited' });
      }
      if (client.callId) {
        return send(client, { type: 'call-failed', to: msg.to, reason: 'already-in-call' });
      }
      if (msg.to.toLowerCase() === client.username.toLowerCase()) {
        return send(client, { type: 'call-failed', to: msg.to, reason: 'self' });
      }
      const target = findClientByName(msg.to);
      if (!target) {
        const row = db.getUserByName(msg.to);
        if (!row) return send(client, { type: 'call-failed', to: msg.to, reason: 'not-found' });
        recordFailedAttempt(client, row.id, 'missed', 'offline');
        return send(client, { type: 'call-failed', to: row.username, reason: 'offline' });
      }
      if (target.callId) {
        recordFailedAttempt(client, target.id, 'busy', 'busy');
        return send(client, { type: 'call-failed', to: target.username, reason: 'busy' });
      }
      if (!target.ws) {
        return send(client, { type: 'call-failed', to: target.username, reason: 'offline' });
      }

      const call = {
        id: crypto.randomUUID(),
        callerId: client.id,
        callerName: client.username,
        calleeId: target.id,
        calleeName: target.username,
        state: 'ringing',
        createdAt: Date.now(),
        answeredAt: null,
        screenSharerId: null,
        screenUsed: false,
        ended: false,
        timer: null,
      };
      calls.set(call.id, call);
      client.callId = call.id;
      target.callId = call.id;
      // The server owns the no-answer timeout, so it fires even if the caller's tab is gone.
      call.timer = setTimeout(() => endCall(call, 'timeout'), config.callTimeoutMs);

      send(target, { type: 'incoming-call', callId: call.id, from: client.username, timeoutMs: config.callTimeoutMs });
      send(client, { type: 'call-ringing', callId: call.id, to: target.username, timeoutMs: config.callTimeoutMs });
      log.info(`call ${call.id.slice(0, 8)} ${client.username} -> ${target.username} ringing`);
      schedulePresence();
      return undefined;
    },

    'call-accept'(client, msg) {
      const call = ownCall(client, msg.callId, 'ringing');
      if (!call || call.calleeId !== client.id) {
        return sendError(client, 'call-not-found', 'This call is no longer available', { callId: msg.callId });
      }
      clearTimeout(call.timer);
      call.state = 'active';
      call.answeredAt = Date.now();
      const caller = clients.get(call.callerId);
      // Roles for the "perfect negotiation" pattern: the callee is the polite peer (it
      // yields when both sides send an offer at the same time), the caller is impolite.
      send(caller, { type: 'call-accepted', callId: call.id, peer: call.calleeName, polite: false });
      send(client, { type: 'call-accepted', callId: call.id, peer: call.callerName, polite: true });
      log.info(`call ${call.id.slice(0, 8)} answered`);
      return undefined;
    },

    'call-reject'(client, msg) {
      const call = ownCall(client, msg.callId, 'ringing');
      if (!call || call.calleeId !== client.id) return undefined;
      endCall(call, 'rejected', client);
      return undefined;
    },

    hangup(client, msg) {
      const call = ownCall(client, msg.callId);
      if (!call) return undefined;
      let reason = msg.reason || 'hangup';
      if (call.state === 'ringing') reason = call.callerId === client.id ? 'cancelled' : 'rejected';
      endCall(call, reason, client);
      return undefined;
    },

    sdp(client, msg) {
      const call = ownCall(client, msg.callId, 'active');
      if (!call) return sendError(client, 'call-not-found', 'Not in this call', { callId: msg.callId });
      send(peerOf(call, client.id), { type: 'sdp', callId: call.id, description: cleanDescription(msg.description) });
      return undefined;
    },

    ice(client, msg) {
      const call = ownCall(client, msg.callId, 'active');
      if (!call) return undefined; // late candidates after hang-up are normal; drop silently
      send(peerOf(call, client.id), { type: 'ice', callId: call.id, candidate: cleanCandidate(msg.candidate) });
      return undefined;
    },

    'screen-start'(client, msg) {
      const call = ownCall(client, msg.callId, 'active');
      if (!call) return send(client, { type: 'screen-denied', callId: msg.callId, reason: 'no-call' });
      if (!screenLimiter.hit(`u${client.id}`).ok) {
        return send(client, { type: 'screen-denied', callId: call.id, reason: 'rate-limited' });
      }
      // Only one sharer per call. The server decides, so two simultaneous clicks cannot
      // both win.
      if (call.screenSharerId && call.screenSharerId !== client.id) {
        return send(client, { type: 'screen-denied', callId: call.id, reason: 'peer-sharing', by: peerOf(call, client.id)?.username });
      }
      call.screenSharerId = client.id;
      call.screenUsed = true;
      send(client, { type: 'screen-granted', callId: call.id });
      send(peerOf(call, client.id), { type: 'screen-started', callId: call.id, by: client.username, hasAudio: msg.hasAudio });
      return undefined;
    },

    'screen-stop'(client, msg) {
      const call = ownCall(client, msg.callId, 'active');
      if (!call || call.screenSharerId !== client.id) return undefined;
      call.screenSharerId = null;
      send(peerOf(call, client.id), { type: 'screen-stopped', callId: call.id, by: client.username });
      return undefined;
    },

    'media-state'(client, msg) {
      const call = ownCall(client, msg.callId, 'active');
      if (!call) return undefined;
      send(peerOf(call, client.id), { type: 'peer-media-state', callId: call.id, muted: msg.muted });
      return undefined;
    },
  };

  function handleMessage(client, ws, data, isBinary) {
    if (client.ws !== ws) return; // message from a socket that was replaced
    if (isBinary) return ws.close(1003, 'binary not accepted');
    if (!client.bucket.take()) {
      client.violations += 1;
      sendError(client, 'rate-limited', 'Too many messages');
      if (client.violations > 50) ws.close(4008, 'rate limit');
      return undefined;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return sendError(client, 'bad-json', 'Message is not valid JSON');
    }
    if (!isObj(msg) || typeof msg.type !== 'string' || !Object.hasOwn(VALIDATORS, msg.type)) {
      return sendError(client, 'unknown-type', 'Unknown message type');
    }
    if (!VALIDATORS[msg.type](msg)) {
      return sendError(client, 'invalid-message', `Invalid ${msg.type} message`);
    }
    try {
      HANDLERS[msg.type](client, msg);
    } catch (err) {
      log.error(`handler ${msg.type} failed`, err);
      sendError(client, 'server-error', 'Internal error');
    }
    return undefined;
  }

  // ---------------------------------------------------------------- connections

  function onConnection(ws, user) {
    let client = clients.get(user.id);
    if (client && client.ws && client.ws !== ws) {
      // One live connection per account: the newest tab wins. The old tab gets close code
      // 4001 and stops auto-reconnecting, so two tabs do not fight over the session. A
      // reconnect from the same tab lands here too, when its old socket is half-open.
      const old = client.ws;
      client.ws = null;
      try { old.close(4001, 'replaced'); } catch { /* ignore */ }
    }
    if (!client) {
      client = {
        id: user.id,
        username: user.username,
        ws: null,
        callId: null,
        graceTimer: null,
        // 40-message burst, 15 messages/s sustained: plenty for ICE trickling.
        bucket: new TokenBucket(40, 15),
        violations: 0,
      };
      clients.set(user.id, client);
    }
    client.ws = ws;
    client.violations = 0;
    clearTimeout(client.graceTimer);
    client.graceTimer = null;

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => handleMessage(client, ws, data, isBinary));
    ws.on('close', () => onClose(client, ws));
    ws.on('error', (err) => log.warn(`ws error for ${client.username}: ${err.message}`));

    const call = client.callId && calls.get(client.callId);
    if (call) {
      send(peerOf(call, client.id), { type: 'peer-connection', callId: call.id, state: 'restored' });
    }
    send(client, { type: 'hello', user: { id: client.id, username: client.username }, call: callInfoFor(client) });
    schedulePresence();
  }

  function onClose(client, ws) {
    if (client.ws !== ws) return; // this socket had already been replaced
    client.ws = null;
    const call = client.callId && calls.get(client.callId);
    if (!call) {
      clients.delete(client.id);
      schedulePresence();
      return;
    }
    // Media flows peer-to-peer, so a short signaling outage need not end the call. Keep
    // the call for a grace period and end it only if the user does not come back.
    send(peerOf(call, client.id), { type: 'peer-connection', callId: call.id, state: 'reconnecting' });
    client.graceTimer = setTimeout(() => {
      client.graceTimer = null;
      if (client.ws) return;
      const c = client.callId && calls.get(client.callId);
      if (c) endCall(c, 'peer-offline', client);
      if (!client.ws && clients.get(client.id) === client) {
        clients.delete(client.id);
        schedulePresence();
      }
    }, config.reconnectGraceMs);
  }

  function rejectUpgrade(socket, status, text) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return rejectUpgrade(socket, 400, 'Bad Request');
    }
    if (pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');

    // Cross-Site WebSocket Hijacking defence: browsers attach cookies to WebSocket
    // handshakes from any site, so the Origin header must be one of ours.
    const origin = req.headers.origin;
    if (!origin || !config.allowedOrigins.includes(origin)) {
      log.warn(`ws rejected: bad origin ${origin}`);
      return rejectUpgrade(socket, 403, 'Forbidden');
    }

    const ip = proxyaddr(req, trust);
    if (!upgradeLimiter.hit(ip).ok) return rejectUpgrade(socket, 429, 'Too Many Requests');

    const user = auth.userFromToken(auth.tokenFromCookieHeader(req.headers.cookie));
    if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');

    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, user));
    return undefined;
  });

  // Server-side heartbeat: drop sockets that stop answering pings (dead NAT mappings,
  // sleeping laptops), which also starts the reconnect grace period.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 25_000);

  function close() {
    clearInterval(heartbeat);
    for (const call of [...calls.values()]) endCall(call, 'server-shutdown');
    for (const ws of wss.clients) ws.close(1001, 'server shutting down');
    wss.close();
  }

  return { close, stats: () => ({ clients: clients.size, calls: calls.size }) };
}

module.exports = { createSignaling };
