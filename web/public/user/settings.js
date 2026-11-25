'use strict';

// Settings page behaviour. A classic script, loaded only here, so the public
// leaderboard stays script free. Everything it renders from the API is text.

(function () {
  const state = document.body.dataset.state;

  function status(message, tone) {
    const el = document.getElementById('status');
    if (!el) return;
    el.textContent = message || '';
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }

  function b64urlToBytes(value) {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(
      value.length + ((4 - (value.length % 4)) % 4),
      '='
    );
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }

  function bytesToB64url(buffer) {
    const bytes = new Uint8Array(buffer);
    let raw = '';
    for (let i = 0; i < bytes.length; i += 1) raw += String.fromCharCode(bytes[i]);
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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

  function registrationJson(credential) {
    const response = credential.response;
    const out = {
      id: credential.id,
      rawId: bytesToB64url(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults
        ? credential.getClientExtensionResults()
        : {},
      response: {
        clientDataJSON: bytesToB64url(response.clientDataJSON),
        attestationObject: bytesToB64url(response.attestationObject),
      },
    };
    if (credential.authenticatorAttachment) {
      out.authenticatorAttachment = credential.authenticatorAttachment;
    }
    if (typeof response.getTransports === 'function') {
      out.response.transports = response.getTransports();
    }
    return out;
  }

  function authenticationJson(credential) {
    const response = credential.response;
    const out = {
      id: credential.id,
      rawId: bytesToB64url(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults
        ? credential.getClientExtensionResults()
        : {},
      response: {
        clientDataJSON: bytesToB64url(response.clientDataJSON),
        authenticatorData: bytesToB64url(response.authenticatorData),
        signature: bytesToB64url(response.signature),
        userHandle: response.userHandle ? bytesToB64url(response.userHandle) : null,
      },
    };
    if (credential.authenticatorAttachment) {
      out.authenticatorAttachment = credential.authenticatorAttachment;
    }
    return out;
  }

  async function signIn(email) {
    status('Sending a link...', null);
    await api('/api/auth/email', { method: 'POST', body: { email } });
    status('Check your inbox. The link works once, for 15 minutes.', 'good');
  }

  async function register() {
    status('Waiting for the authenticator...', null);
    const { options, login: asLogin } = await api('/api/auth/passkey/options', { method: 'POST', body: {} });
    const publicKey = Object.assign({}, options.publicKey || options);
    publicKey.challenge = b64urlToBytes(publicKey.challenge);
    if (publicKey.user && publicKey.user.id) publicKey.user.id = b64urlToBytes(publicKey.user.id);
    if (Array.isArray(publicKey.excludeCredentials)) {
      publicKey.excludeCredentials = publicKey.excludeCredentials.map((c) =>
        Object.assign({}, c, { id: b64urlToBytes(c.id) })
      );
    }
    if (asLogin) {
      // The account already has a passkey, so the fresh link is a login step.
      if (Array.isArray(publicKey.allowCredentials)) {
        publicKey.allowCredentials = publicKey.allowCredentials.map((c) =>
          Object.assign({}, c, { id: b64urlToBytes(c.id) })
        );
      }
      const credential = await navigator.credentials.get({ publicKey });
      await api('/api/auth/passkey/verify', { method: 'POST', body: authenticationJson(credential) });
      window.location.assign('/user/settings');
      return;
    }
    const credential = await navigator.credentials.create({ publicKey });
    const { token } = await api('/api/auth/passkey/verify', {
      method: 'POST',
      body: registrationJson(credential),
    });
    window.location.assign(token ? `/user/settings?welcome=1` : '/user/settings');
  }

  async function login(email) {
    status('Waiting for the passkey...', null);
    const { options } = await api('/api/auth/login/options', { method: 'POST', body: { email } });
    const publicKey = Object.assign({}, options.publicKey || options);
    publicKey.challenge = b64urlToBytes(publicKey.challenge);
    if (Array.isArray(publicKey.allowCredentials)) {
      publicKey.allowCredentials = publicKey.allowCredentials.map((c) =>
        Object.assign({}, c, { id: b64urlToBytes(c.id) })
      );
    }
    const credential = await navigator.credentials.get({ publicKey });
    await api('/api/auth/login/verify', { method: 'POST', body: authenticationJson(credential) });
    window.location.assign('/user/settings');
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } finally {
      window.location.assign('/user/settings');
    }
  }

  async function claim(keyId, secret) {
    status('Claiming...', null);
    const data = await api('/api/user/claim-key', { method: 'POST', body: { keyId, secret } });
    status(`Key ${data.handle} is yours.`, 'good');
    window.setTimeout(() => window.location.reload(), 600);
  }

  async function togglePrivate(id, next) {
    await api(`/api/user/contribution/${id}/private`, {
      method: 'POST',
      body: { private: next },
    });
    status(next ? 'Run is private now.' : 'Run is public again.', 'good');
    window.setTimeout(() => window.location.reload(), 500);
  }

  async function saveName(value) {
    await api('/api/user/display-name', { method: 'POST', body: { displayName: value } });
    status(value ? 'Display name saved.' : 'Display name cleared.', 'good');
  }

  async function saveGithub(value) {
    const data = await api('/api/user/github', { method: 'POST', body: { githubLogin: value } });
    status(data.githubLogin ? `Linked to @${data.githubLogin}.` : 'GitHub link cleared.', 'good');
    window.setTimeout(() => window.location.reload(), 600);
  }

  async function requestDelete() {
    if (!window.confirm('Ask an operator to delete this account?')) return;
    const data = await api('/api/user/delete', { method: 'POST', body: {} });
    status(
      `Deletion requested. Write to ${data.mailbox} if it has not happened within 7 days.`,
      'good'
    );
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    try {
      if (action === 'logout') await logout();
      else if (action === 'register') await register();
      else if (action === 'login') {
        const email = document.querySelector('[data-email]');
        await login(email ? email.value : '');
      } else if (action === 'delete') await requestDelete();
      else if (action === 'private') {
        await togglePrivate(button.dataset.id, button.dataset.next === '1');
      }
    } catch (err) {
      status(err.message || 'Something went wrong.', 'bad');
      button.disabled = false;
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
        const input = form.querySelector('input[type="email"]');
        await signIn(input.value);
      } else if (form.dataset.form === 'claim') {
        const input = form.querySelector('input[name="keyId"]');
        const secret = form.querySelector('input[name="secret"]');
        await claim(input.value.trim(), secret ? secret.value.trim() : '');
      } else if (form.dataset.form === 'name') {
        const input = form.querySelector('input[name="displayName"]');
        await saveName(input.value);
      } else if (form.dataset.form === 'github') {
        const input = form.querySelector('input[name="githubLogin"]');
        await saveGithub(input.value.trim());
      }
    } catch (err) {
      status(err.message || 'Something went wrong.', 'bad');
    } finally {
      if (button) button.disabled = false;
    }
  });

  if (state === 'pending') {
    const registerButton = document.querySelector('[data-action="register"]');
    if (registerButton) registerButton.hidden = false;
  }
})();
