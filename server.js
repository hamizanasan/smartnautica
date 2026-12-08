require('dotenv').config();
const express = require('express');
const expressLayouts = require('express-ejs-layouts');
const session = require('express-session');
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
app.use(session({
  secret: process.env.SESSION_SECRET || 'smartnautica-secret-2026',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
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
