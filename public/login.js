// Shared by the sign-in pages: login, setup, signup, forgot and reset.
const form = document.getElementById('auth-form');
const errorEl = document.getElementById('error');
const noticeEl = document.getElementById('notice');
const mode = form.dataset.mode;
const show = (id) => document.getElementById(id)?.classList.remove('hidden');

// Shown on the sign-in page when the password is right but the address has
// not been confirmed yet.
const confirmState = document.getElementById('confirm-state');
let unverifiedEmail = '';

function showConfirmState(email) {
  if (!confirmState) return;
  unverifiedEmail = email || '';
  const target = document.getElementById('confirm-email');
  if (target) target.textContent = email || 'your email address';
  form.classList.add('hidden');
  confirmState.classList.remove('hidden');
}

const NOTICES = {
  badlink: 'That link has expired or was already used. Sign in, or use "Forgot password" for a new one.',
  google: 'Google sign-in did not complete. Please try again.',
  apple: 'Apple sign-in did not complete. Please try again.',
  nosignup: 'New accounts are turned off on this server.',
};

function notice(text) {
  if (!noticeEl) return;
  noticeEl.textContent = text;
  noticeEl.classList.remove('hidden');
}

// Replace the form's fields with a message once there is nothing left to enter.
function finish(text) {
  for (const el of form.querySelectorAll('label, input, button, .hint, .google-btn, .apple-btn, .auth-divider, p')) el.remove();
  notice(text);
}

(async () => {
  const info = await fetch('/api/setup').then((r) => r.json());
  if (mode !== 'setup' && !info.setupComplete) return location.replace('/setup.html');
  if (mode === 'setup' && info.setupComplete) return location.replace('/login.html');
  if (mode === 'signup' && !info.signup) return location.replace('/login.html?notice=nosignup');
  if (info.google && (mode === 'login' || mode === 'signup')) {
    show('google-btn');
  }
  if (info.apple && (mode === 'login' || mode === 'signup')) {
    show('apple-btn');
  }
  if ((info.google || info.apple) && (mode === 'login' || mode === 'signup')) {
    show('google-divider');
  }
  if (info.mail) {
    show('forgot-link');
  }
  if (info.signup) show('signup-link');
  if (mode === 'forgot' && !info.mail) finish('This server cannot send email, so passwords cannot be reset here.');
  const key = new URLSearchParams(location.search).get('notice');
  if (NOTICES[key]) notice(NOTICES[key]);
})();

const ROUTES = {
  login: '/api/login', setup: '/api/setup', signup: '/api/signup', forgot: '/api/forgot', reset: '/api/reset',
};

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.textContent = '';
  const value = (name) => form.elements[name]?.value;
  if (form.elements.confirm && value('password') !== value('confirm')) {
    errorEl.textContent = 'Passwords do not match';
    return;
  }
  const body = {
    email: value('email')?.trim(),
    password: value('password'),
    building: value('building')?.trim(),
    // The reset link carries its one-time code after the "#", which browsers
    // never send to servers or leave in their logs.
    token: mode === 'reset' ? location.hash.slice(1) : undefined,
  };
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const res = await fetch(ROUTES[mode], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.code === 'unverified' && mode === 'login') {
        showConfirmState(body.email);
      } else {
        errorEl.textContent = data.error || 'Something went wrong';
      }
    } else if (mode === 'forgot') {
      finish('If that email has an account, a reset link is on its way. It works for 1 hour.');
    } else if (mode === 'setup' || (mode === 'signup' && !data.signedIn)) {
      finish('Check your email for a link to confirm your account. It works for 24 hours.');
    } else {
      location.replace('/');
    }
  } catch {
    errorEl.textContent = 'Could not reach the server';
  } finally {
    button.disabled = false;
  }
});

document.getElementById('resend-btn')?.addEventListener('click', async () => {
  const button = document.getElementById('resend-btn');
  const resendNotice = document.getElementById('resend-notice');
  const email = unverifiedEmail || document.getElementById('email')?.value.trim() || '';
  if (resendNotice) resendNotice.classList.add('hidden');
  if (!email) {
    if (resendNotice) {
      resendNotice.textContent = 'Enter your email address first';
      resendNotice.classList.remove('hidden');
    }
    return;
  }
  button.disabled = true;
  try {
    const res = await fetch('/api/resend-verification', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (resendNotice) {
      resendNotice.textContent = res.ok
        ? 'If that address still needs confirming, a new link is on its way.'
        : data.error || 'Could not send the email';
      resendNotice.classList.remove('hidden');
    }
  } catch {
    if (resendNotice) {
      resendNotice.textContent = 'Could not reach the server';
      resendNotice.classList.remove('hidden');
    }
  } finally {
    button.disabled = false;
  }
});
