'use strict';

// The one outgoing message. Brevo's transactional endpoint, sender fixed, no
// template engine. The token only lives in the link, never in a log line.

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';
const SENDER = 'hello@mando.works';
const TIMEOUT_MS = 5000;

function textBody(link) {
  return [
    'Sign in to your Roostr account',
    '',
    'Open this link within 15 minutes. It works once.',
    '',
    link,
    '',
    'If you did not ask for this, ignore the message.',
  ].join('\n');
}

function htmlBody(link) {
  return [
    '<p>Sign in to your Roostr account.</p>',
    '<p>Open this link within 15 minutes. It works once.</p>',
    `<p><a href="${link}">${link}</a></p>`,
    '<p>If you did not ask for this, ignore the message.</p>',
  ].join('');
}

// Resolves `{ sent, reason }` and never throws, so a mail outage cannot turn a
// sign-in request into a 500. The caller still answers 200.
async function sendMagicLink({ apiKey, to, link, fetchImpl = fetch, nowMs = Date.now() }) {
  if (!apiKey) return { sent: false, reason: 'no-key' };
  const payload = {
    sender: { email: SENDER, name: 'Roostr' },
    to: [{ email: to }],
    subject: 'Your Roostr sign-in link',
    textContent: textBody(link),
    htmlContent: htmlBody(link),
  };
  try {
    const res = await fetchImpl(BREVO_URL, {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { sent: false, reason: `status-${res.status}` };
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err && err.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

module.exports = {
  BREVO_URL,
  SENDER,
  sendMagicLink,
  textBody,
  htmlBody,
};
