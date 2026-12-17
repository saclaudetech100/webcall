'use strict';

const crypto = require('crypto');

/**
 * Time-limited TURN credentials in the "TURN REST API" format that coturn understands with
 * `use-auth-secret`:
 *   username   = "<unix expiry>:<user id>"
 *   credential = base64(HMAC-SHA1(static-auth-secret, username))
 * coturn recomputes the HMAC and refuses the credential once the expiry has passed, so a
 * leaked credential is useless after TURN_TTL_SECONDS and the shared secret never leaves
 * the server.
 */
function createTurnService(turn) {
  function iceServersFor(userId) {
    if (!turn.enabled) {
      // No TURN configured (local development). Host candidates still work on one machine/LAN.
      return { iceServers: [], ttl: 0 };
    }
    const expiry = Math.floor(Date.now() / 1000) + turn.ttl;
    const username = `${expiry}:${userId}`;
    const credential = crypto.createHmac('sha1', turn.secret).update(username).digest('base64');
    const urls = [
      `turn:${turn.host}:${turn.port}?transport=udp`,
      `turn:${turn.host}:${turn.port}?transport=tcp`,
    ];
    if (turn.enableTls) {
      // TURN over TLS on 5349 gets through strict firewalls that only allow HTTPS-like traffic.
      urls.push(`turns:${turn.host}:${turn.tlsPort}?transport=tcp`);
    }
    return {
      iceServers: [
        { urls: [`stun:${turn.host}:${turn.port}`] },
        { urls, username, credential },
      ],
      ttl: turn.ttl,
    };
  }

  return { iceServersFor };
}

module.exports = { createTurnService };
