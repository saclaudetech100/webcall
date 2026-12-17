'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o750 });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT    NOT NULL,
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS calls (
      id            TEXT    PRIMARY KEY,
      caller_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      callee_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      started_at    INTEGER NOT NULL,
      answered_at   INTEGER,
      ended_at      INTEGER NOT NULL,
      duration_sec  INTEGER NOT NULL DEFAULT 0,
      status        TEXT    NOT NULL CHECK (status IN ('answered', 'missed', 'rejected', 'busy')),
      end_reason    TEXT,
      screen_shared INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls (caller_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls (callee_id, started_at DESC);
  `);

  const stmts = {
    insertUser: db.prepare(
      'INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'
    ),
    userByName: db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?'),
    userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
    insertCall: db.prepare(`
      INSERT INTO calls (id, caller_id, callee_id, started_at, answered_at, ended_at,
                         duration_sec, status, end_reason, screen_shared)
      VALUES (@id, @callerId, @calleeId, @startedAt, @answeredAt, @endedAt,
              @durationSec, @status, @endReason, @screenShared)
    `),
    history: db.prepare(`
      SELECT c.id, c.started_at, c.answered_at, c.ended_at, c.duration_sec, c.status,
             c.end_reason, c.screen_shared,
             CASE WHEN c.caller_id = @uid THEN 'outgoing' ELSE 'incoming' END AS direction,
             u.username AS peer
        FROM calls c
        JOIN users u ON u.id = CASE WHEN c.caller_id = @uid THEN c.callee_id ELSE c.caller_id END
       WHERE c.caller_id = @uid OR c.callee_id = @uid
       ORDER BY c.started_at DESC
       LIMIT @limit
    `),
  };

  return {
    raw: db,
    createUser(username, passwordHash) {
      const info = stmts.insertUser.run(username, passwordHash, Date.now());
      return { id: Number(info.lastInsertRowid), username };
    },
    getUserByName(username) {
      return stmts.userByName.get(username) || null;
    },
    getUserById(id) {
      return stmts.userById.get(id) || null;
    },
    insertCall(record) {
      stmts.insertCall.run(record);
    },
    getHistory(userId, limit) {
      return stmts.history.all({ uid: userId, limit });
    },
    close() {
      db.close();
    },
  };
}

module.exports = { openDatabase };
