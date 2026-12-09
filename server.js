require('dotenv').config();
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const session = require('express-session');
const cookieSession = require('cookie-session');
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
// Sign-in sessions. With SESSION_SECRET set, the session (user id, name, role, email) lives in a signed cookie,
// so every server instance can read it: on Vercel requests reach different, short-lived instances, and an
// in-memory session would be lost between them. Without a secret, a signed cookie could be forged with a
// known key, so sessions stay in this process's memory instead (lost on restart).
const SESSION_MS = 24 * 60 * 60 * 1000;
// On Vercel and Railway, HTTPS ends at the host's proxy: trust it so the cookie can be marked secure
const behindHttpsProxy = !!(process.env.VERCEL || process.env.RAILWAY_ENVIRONMENT);
if (process.env.SESSION_SECRET) {
  if (behindHttpsProxy) app.set('trust proxy', 1);
  app.use(cookieSession({
    name: 'sn_session',
    keys: [process.env.SESSION_SECRET],
    maxAge: SESSION_MS,
    httpOnly: true,
    sameSite: 'lax',
    secure: behindHttpsProxy,
  }));
} else {
  console.warn('[session] SESSION_SECRET is not set: sessions are kept in memory and lost on restart or across instances');
  app.use(session({
    secret: require('crypto').randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: SESSION_MS }
  }));
}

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
