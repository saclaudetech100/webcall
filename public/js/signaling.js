// WebSocket signaling client with automatic reconnect, heartbeat and an outbox.
//
// Events (EventTarget, event.detail):
//   'status'       -> 'connecting' | 'connected' | 'reconnecting' | 'offline'
//   'message'      -> parsed server message
//   'replaced'     -> another tab took over this account (close code 4001)
//   'unauthorized' -> the session cookie is no longer valid

import { api } from './api.js';

const HEARTBEAT_MS = 20_000;
const PONG_TIMEOUT_MS = 8_000;
const MAX_BACKOFF_MS = 30_000;
const OUTBOX_LIMIT = 200;

export class Signaling extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.ws = null;
    this.attempt = 0;
    this.stopped = false;
    this.outbox = [];
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pongTimer = null;

    window.addEventListener('online', () => {
      if (this.stopped) return;
      if (this.isOpen()) this.emit('status', 'connected');
      else this.reconnectNow();
    });
    window.addEventListener('offline', () => {
      if (!this.stopped) this.emit('status', 'offline');
    });
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  isOpen() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  connect() {
    this.stopped = false;
    clearTimeout(this.reconnectTimer);
    this.emit('status', this.attempt === 0 ? 'connecting' : 'reconnecting');

    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.attempt = 0;
      this.emit('status', 'connected');
      this.startHeartbeat();
      const pending = this.outbox.splice(0);
      for (const msg of pending) ws.send(JSON.stringify(msg));
    };

    ws.onmessage = (event) => {
      if (ws !== this.ws) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        clearTimeout(this.pongTimer);
        return;
      }
      this.emit('message', msg);
    };

    ws.onclose = (event) => {
      if (ws !== this.ws) return;
      this.handleClosed(event.code);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  handleClosed(code) {
    this.stopHeartbeat();
    this.ws = null;
    if (this.stopped) return;
    if (code === 4001) {
      this.stopped = true;
      this.emit('replaced');
      return;
    }
    this.scheduleReconnect();
  }

  async scheduleReconnect() {
    this.attempt += 1;
    this.emit('status', navigator.onLine === false ? 'offline' : 'reconnecting');
    // A refused upgrade (expired session) looks the same as a network error to the browser,
    // so after a few failures ask the REST API whether we are still logged in.
    if (this.attempt >= 3 && this.attempt % 3 === 0) {
      try {
        await api.me();
      } catch (err) {
        if (err.status === 401) {
          this.stopped = true;
          this.emit('unauthorized');
          return;
        }
      }
    }
    // Exponential backoff with jitter so many clients do not reconnect in lockstep after a
    // server restart.
    const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(this.attempt - 1, 5));
    const delay = base / 2 + Math.random() * (base / 2);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  reconnectNow() {
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.close(); } catch { /* ignore */ }
      this.stopHeartbeat();
    }
    this.connect();
  }

  // App-level heartbeat. Browsers do not expose WebSocket ping frames, and a socket on a
  // dead network can look "open" for minutes. No pong in time means reconnect now.
  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen()) return;
      this.ws.send(JSON.stringify({ type: 'ping' }));
      clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => {
        const dead = this.ws;
        if (!dead) return;
        this.ws = null;
        try { dead.close(); } catch { /* ignore */ }
        this.handleClosed(1006);
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_MS);
  }

  stopHeartbeat() {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.pongTimer);
  }

  /**
   * Sends a message. While disconnected, messages are queued (unless queue=false) and sent
   * on reconnect, so in-call signaling (ICE restarts, hang-ups) survives short outages.
   * Returns true when the message was sent or queued.
   */
  send(msg, { queue = true } = {}) {
    if (this.isOpen()) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    if (!queue || this.stopped) return false;
    if (this.outbox.length >= OUTBOX_LIMIT) this.outbox.shift();
    this.outbox.push(msg);
    return true;
  }

  clearOutbox() {
    this.outbox = [];
  }

  close() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.stopHeartbeat();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(1000, 'bye'); } catch { /* ignore */ }
    }
  }
}
