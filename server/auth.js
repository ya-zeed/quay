// Optional password login. Off by default: without QUAY_PASSWORD, Quay only answers
// requests from this machine. With it, Quay may be opened from other computers.
import crypto from 'node:crypto';

const SESSION_DAYS = 7;
const COOKIE = 'quay_session';

const digest = (text) => crypto.createHash('sha256').update(String(text)).digest();

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

export function createAuth(password) {
  const enabled = Boolean(password);
  const sessions = new Map(); // token -> expiry (ms)
  const expected = enabled ? digest(password) : null;
  let failures = [];
  let lockedUntil = 0;

  const isAuthenticated = (req) => {
    if (!enabled) return true;
    const token = readCookie(req, COOKIE);
    const expiry = token && sessions.get(token);
    if (!expiry) return false;
    if (expiry < Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  };

  const cookie = (req, value, maxAge) => {
    const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  };

  return {
    enabled,
    isAuthenticated,

    login(req, res) {
      const now = Date.now();
      if (now < lockedUntil) {
        res.status(429).json({ error: `Too many wrong passwords. Try again in ${Math.ceil((lockedUntil - now) / 1000)} seconds.` });
        return;
      }
      const given = digest(req.body?.password ?? '');
      if (!crypto.timingSafeEqual(given, expected)) {
        failures = failures.filter((t) => now - t < 5 * 60000);
        failures.push(now);
        // Five misses in five minutes locks the door, longer each time it keeps happening.
        if (failures.length >= 5) lockedUntil = now + Math.min(15 * 60000, 30000 * 2 ** (failures.length - 5));
        res.status(401).json({ error: 'Wrong password.' });
        return;
      }
      failures = [];
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, now + SESSION_DAYS * 86400000);
      res.setHeader('Set-Cookie', cookie(req, token, SESSION_DAYS * 86400));
      res.json({ ok: true });
    },

    logout(req, res) {
      sessions.delete(readCookie(req, COOKIE));
      res.setHeader('Set-Cookie', cookie(req, '', 0));
      res.json({ ok: true });
    },
  };
}
