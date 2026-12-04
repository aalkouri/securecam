import session from 'express-session';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_DIR } from './store.js';

export function createSessionStore() {
  const db = new DatabaseSync(path.join(DATA_DIR, 'sessions.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expire INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expire_idx ON sessions(expire);
  `);

  class SqliteSessionStore extends session.Store {
    get(sid, cb) {
      try {
        const row = db.prepare('SELECT sess, expire FROM sessions WHERE sid = ?').get(sid);
        if (!row) return cb(null, null);
        if (Number(row.expire) < Date.now()) {
          db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
          return cb(null, null);
        }
        cb(null, JSON.parse(row.sess));
      } catch (err) { cb(err); }
    }
    set(sid, sess, cb) {
      try {
        const cookie = sess && sess.cookie ? sess.cookie : {};
        const maxAge = typeof cookie.maxAge === 'number' ? cookie.maxAge : 12 * 60 * 60 * 1000;
        const expire = cookie.expires ? new Date(cookie.expires).getTime() : Date.now() + maxAge;
        db.prepare(`INSERT INTO sessions(sid, sess, expire) VALUES (?, ?, ?)
                    ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire`)
          .run(sid, JSON.stringify(sess), expire);
        cb(null);
      } catch (err) { cb(err); }
    }
    destroy(sid, cb) {
      try { db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid); cb(null); }
      catch (err) { cb(err); }
    }
    touch(sid, sess, cb) {
      try {
        const cookie = sess && sess.cookie ? sess.cookie : {};
        const maxAge = typeof cookie.maxAge === 'number' ? cookie.maxAge : 12 * 60 * 60 * 1000;
        const expire = cookie.expires ? new Date(cookie.expires).getTime() : Date.now() + maxAge;
        db.prepare('UPDATE sessions SET expire = ? WHERE sid = ?').run(expire, sid);
        cb(null);
      } catch (err) { cb(err); }
    }
    length(cb) {
      try { cb(null, db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n); }
      catch (err) { cb(err); }
    }
    clear(cb) {
      try { db.prepare('DELETE FROM sessions').run(); cb(null); }
      catch (err) { cb(err); }
    }
  }

  return new SqliteSessionStore();
}
