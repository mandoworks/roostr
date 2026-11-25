'use strict';

// Personal board behaviour. A classic script, loaded only here. Every write
// goes to an existing JSON route with the CSRF header and, on failure, shows the
// reason inline instead of blanking the page.

(function () {
  function status(message, tone) {
    const el = document.getElementById('status');
    if (!el) return;
    el.textContent = message || '';
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }

  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'X-Roostr-Csrf': '1' };
    const init = { method, headers, credentials: 'same-origin' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(path, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const reason = data && data.error ? data.error : `request failed (${res.status})`;
      throw new Error(reason);
    }
    return data;
  }

  async function signIn(email) {
    status('Sending a link...', null);
    await api('/api/auth/email', { method: 'POST', body: { email } });
    status('Check your inbox. The link works once, for 15 minutes.', 'good');
  }

  async function claim(keyId) {
    status('Claiming...', null);
    const data = await api('/api/user/claim-key', { method: 'POST', body: { keyId } });
    status(`Key ${data.handle} is yours. Reloading...`, 'good');
    window.setTimeout(() => window.location.reload(), 600);
  }

  async function togglePrivate(button) {
    const next = button.dataset.next === '1';
    button.disabled = true;
    try {
      await api(`/api/user/contribution/${button.dataset.id}/private`, {
        method: 'POST',
        body: { private: next },
      });
      status(next ? 'Run is private now.' : 'Run is public again.', 'good');
      window.setTimeout(() => window.location.reload(), 500);
    } catch (err) {
      status(err.message || 'Could not change the run.', 'bad');
      button.disabled = false;
    }
  }

  async function requestDelete() {
    if (!window.confirm('Ask an operator to delete this account?')) return;
    const data = await api('/api/user/delete', { method: 'POST', body: {} });
    status(`Deletion requested. Write to ${data.mailbox} if it has not happened within 7 days.`, 'good');
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } finally {
      window.location.assign('/user/');
    }
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    try {
      if (button.dataset.action === 'private') await togglePrivate(button);
      else if (button.dataset.action === 'delete') {
        button.disabled = true;
        try {
          await requestDelete();
        } finally {
          button.disabled = false;
        }
      } else if (button.dataset.action === 'logout') await logout();
    } catch (err) {
      status(err.message || 'Something went wrong.', 'bad');
    }
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-form]');
    if (!form) return;
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      if (form.dataset.form === 'email') {
        await signIn(form.querySelector('input[type="email"]').value);
      } else if (form.dataset.form === 'claim') {
        await claim(form.querySelector('input[name="keyId"]').value.trim());
      }
    } catch (err) {
      status(err.message || 'Something went wrong.', 'bad');
    } finally {
      if (button) button.disabled = false;
    }
  });
})();
