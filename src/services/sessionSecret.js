'use strict';
// The key that signs session cookies.
//
//   SESSION_SECRET set   it is used (recommended: set it in the host's environment variables).
//   not set              a strong random secret is made once and kept in a file, so sign-ins survive restarts:
//                        on the Railway volume when one is attached (RAILWAY_VOLUME_MOUNT_PATH), otherwise beside
//                        the app. The file is never committed (.gitignore: *.secret).
//
// Never a fixed, known value: the code is public, and a cookie signed with a known key could be forged.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const FILE_NAME = 'session.secret';
const MIN_LENGTH = 32;

function secretDir() {
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) return process.env.RAILWAY_VOLUME_MOUNT_PATH;
  if (process.env.VERCEL) return os.tmpdir();   // the code folder is read-only there
  return path.join(__dirname, '..', '..');
}

// Returns { secret, source: 'env' | 'file' | 'memory', file }
function sessionSecret() {
  const fromEnv = (process.env.SESSION_SECRET || '').trim();
  if (fromEnv) return { secret: fromEnv, source: 'env' };

  const file = path.join(secretDir(), FILE_NAME);
  const read = () => { try { const s = fs.readFileSync(file, 'utf8').trim(); return s.length >= MIN_LENGTH ? s : null; } catch { return null; } };
  const existing = read();
  if (existing) return { secret: existing, source: 'file', file };

  const made = crypto.randomBytes(48).toString('hex');
  try {
    fs.writeFileSync(file, made + '\n', { mode: 0o600, flag: 'wx' });   // wx: never overwrite one made meanwhile
    return { secret: made, source: 'file', file, created: true };
  } catch (err) {
    const meanwhile = err.code === 'EEXIST' && read();
    if (meanwhile) return { secret: meanwhile, source: 'file', file };
    return { secret: made, source: 'memory' };   // nowhere to keep it: valid until this process ends
  }
}

module.exports = { sessionSecret, FILE_NAME };
