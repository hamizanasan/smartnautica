require('dotenv').config();
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const cookieSession = require('cookie-session');
const { sessionSecret } = require('./src/services/sessionSecret');
const path = require('path');
const { attachUser } = require('./src/middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.set('layout extractScripts', true);
app.set('layout extractStyles', true);

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
// Sign-in sessions: the session (user id, name, role, email) lives in a cookie signed with the session secret,
// so any server instance can read it and it survives restarts. The secret comes from SESSION_SECRET, or is made
// once and kept in a file (src/services/sessionSecret.js); it is never a fixed value, since the code is public.
const SESSION_MS = 24 * 60 * 60 * 1000;
const secret = sessionSecret();
app.locals.sessionKeySource = secret.source;
if (secret.source === 'file' && secret.created) console.log(`[session] SESSION_SECRET is not set: made a new session key, kept in ${secret.file}`);
else if (secret.source === 'file') console.log(`[session] SESSION_SECRET is not set: using the session key kept in ${secret.file}`);
else if (secret.source === 'memory') console.warn('[session] SESSION_SECRET is not set and the key could not be saved: sign-ins end when the server restarts. Set SESSION_SECRET.');
if (secret.source !== 'env' && process.env.VERCEL) console.warn('[session] On Vercel set SESSION_SECRET: each instance would otherwise make its own key and sign users out.');
// On Vercel and Railway, HTTPS ends at the host's proxy: trust it so the cookie can be marked secure
const behindHttpsProxy = !!(process.env.VERCEL || process.env.RAILWAY_ENVIRONMENT);
if (behindHttpsProxy) app.set('trust proxy', 1);
app.use(cookieSession({
  name: 'sn_session',
  keys: [secret.secret],
  maxAge: SESSION_MS,
  httpOnly: true,
  sameSite: 'lax',
  secure: behindHttpsProxy,
}));

app.use(attachUser);
app.use('/', require('./src/routes/index'));

app.use((req, res) => {
  res.status(404).render('error', {
    title: '404 — SmartNautica',
    message: 'Page not found.',
    user: res.locals.user
  });
});

// `npm start` runs this file: listen and start the voyage simulation. The test suite requires it for the app
// alone, on its own port and database, with nothing running in the background.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`SmartNautica running at http://localhost:${PORT}`);
    require('./src/services/voyageService').start();
  });
}

module.exports = app;
