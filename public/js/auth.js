// SmartNautica — sign-in and registration behaviour (no dependencies)
(function () {
  'use strict';
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;     // same rule as the server
  var USERNAME_RE = /^[A-Za-z0-9_.]{3,30}$/;
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function setHint(el, text, state) {
    if (!el) return;
    el.textContent = text;
    el.classList.remove('is-ok', 'is-bad', 'is-warn');
    if (state) el.classList.add(state);
    el.hidden = !text;
  }
  function markInvalid(input, bad) {
    if (bad) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  // Show / hide password
  $$('[data-eye]').forEach(function (btn) {
    var input = btn.parentNode.querySelector('input');
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus({ preventScroll: true });
      var end = input.value.length;
      try { input.setSelectionRange(end, end); } catch (e) { /* some types refuse selection */ }
    });
  });

  // Caps Lock warning while typing a password
  var pw = $('#password');
  var caps = $('#capsHint');
  if (pw && caps) {
    var checkCaps = function (e) { if (e.getModifierState) caps.hidden = !e.getModifierState('CapsLock'); };
    pw.addEventListener('keydown', checkCaps);
    pw.addEventListener('keyup', checkCaps);
    pw.addEventListener('blur', function () { caps.hidden = true; });
  }

  // Email: judged when the user leaves the field, cleared as soon as it is fixed
  var email = $('#email');
  var emailHint = $('#emailHint');
  function checkEmail(strict) {
    var v = email.value.trim();
    var ok = EMAIL_RE.test(v);
    if (ok || (!v && !strict)) { setHint(emailHint, '', null); markInvalid(email, false); return true; }
    if (strict || email.getAttribute('aria-invalid') === 'true') {
      setHint(emailHint, v ? 'Check the format, for example captain@vessel.com' : 'Enter your email address', 'is-bad');
      markInvalid(email, true);
    }
    return false;
  }
  if (email) {
    email.addEventListener('blur', function () { if (email.value.trim()) checkEmail(true); });
    email.addEventListener('input', function () { if (email.getAttribute('aria-invalid') === 'true') checkEmail(false); });
  }

  // Username: live feedback against the server's rule
  var user = $('#username');
  var userHint = $('#usernameHint');
  function checkUser(strict) {
    var v = user.value;
    if (USERNAME_RE.test(v)) { setHint(userHint, 'Looks good', 'is-ok'); markInvalid(user, false); return true; }
    if (/[^A-Za-z0-9_.]/.test(v)) { setHint(userHint, 'Only letters, digits, dots or underscores', 'is-bad'); markInvalid(user, true); return false; }
    if (v.length > 30) { setHint(userHint, 'At most 30 characters', 'is-bad'); markInvalid(user, true); return false; }
    if (strict) { setHint(userHint, v ? 'At least 3 characters' : 'Choose a username', 'is-bad'); markInvalid(user, true); return false; }
    setHint(userHint, userHint.dataset.default, null);
    markInvalid(user, false);
    return false;
  }
  if (user && userHint) user.addEventListener('input', function () { checkUser(false); });

  // Password guide ticks off as the user types (registration only)
  var rules = $('#pwRules');
  function checkRules() {
    var v = pw.value;
    var met = { len: v.length >= 8, mix: /[A-Za-z]/.test(v) && /\d/.test(v) };
    $$('[data-rule]', rules).forEach(function (li) {
      var on = !!met[li.dataset.rule];
      li.classList.toggle('is-met', on);
      var s = li.querySelector('[data-state]');
      if (s) s.textContent = on ? 'met' : 'not met';
    });
    if (met.len) markInvalid(pw, false);
    return met.len;
  }
  if (pw && rules) { pw.addEventListener('input', checkRules); checkRules(); }

  // Role tiles
  var roleSet = $('.au-roles');
  var roleHint = $('#roleHint');
  if (roleSet) {
    $$('input[name="role"]', roleSet).forEach(function (r) {
      r.addEventListener('change', function () { roleSet.removeAttribute('aria-invalid'); if (roleHint) roleHint.hidden = true; });
    });
  }

  // Demo accounts fill both fields; the user still presses Sign in
  $$('[data-demo-email]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      email.value = btn.dataset.demoEmail;
      pw.value = btn.dataset.demoPass;
      [email, pw].forEach(function (i) { markInvalid(i, false); });
      setHint(emailHint, '', null);
      $$('[data-demo-email]').forEach(function (b) { b.classList.toggle('is-picked', b === btn); });
      var submit = $('.au-submit');
      if (submit) submit.focus();
    });
  });

  // Clear the server's mark on a field once the user edits it
  $$('.au-input[aria-invalid="true"]').forEach(function (i) {
    i.addEventListener('input', function once() {
      if (i !== email && i !== user) markInvalid(i, false);
      i.removeEventListener('input', once);
    });
  });

  // Submit: check on the client first, then show a busy state and block double posts
  var form = $('[data-au-form]');
  if (form) {
    form.addEventListener('submit', function (e) {
      var firstBad = null;
      var flag = function (el) { if (!firstBad) firstBad = el; };

      if (roleSet && !$('input[name="role"]:checked', roleSet)) {
        roleSet.setAttribute('aria-invalid', 'true');
        if (roleHint) roleHint.hidden = false;
        flag($('input[name="role"]', roleSet));
      }
      if (user && !checkUser(true)) flag(user);
      if (email && !checkEmail(true)) flag(email);
      if (pw) {
        var pwOk = rules ? checkRules() : pw.value.length > 0;
        if (!pwOk) { markInvalid(pw, true); flag(pw); }
      }

      if (firstBad) {
        e.preventDefault();
        firstBad.focus();
        return;
      }
      var btn = $('.au-submit', form);
      if (btn.classList.contains('is-busy')) { e.preventDefault(); return; }
      btn.classList.add('is-busy');
      btn.setAttribute('aria-busy', 'true');
      var label = $('[data-label]', btn);
      if (label) label.textContent = rules ? 'Creating account…' : 'Signing in…';
    });

    // Coming back with the browser's Back button restores the idle button
    window.addEventListener('pageshow', function () {
      var btn = $('.au-submit', form);
      if (!btn || !btn.classList.contains('is-busy')) return;
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-busy');
      var label = $('[data-label]', btn);
      if (label) label.textContent = rules ? 'Create account' : 'Sign in';
    });
  }
})();
