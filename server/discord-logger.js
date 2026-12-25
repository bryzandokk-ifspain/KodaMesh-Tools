'use strict';

// Sends errors to a Discord channel through a webhook (DISCORD_WEBHOOK_URL).
// Never throws, so a Discord problem cannot break a conversion.

function redact(text) {
  let out = String(text);
  for (const name of ['ROBLOX_API_KEY', 'DATABASE_URL', 'DISCORD_WEBHOOK_URL', 'DISCORD_API_WEBHOOK_URL']) {
    const secret = String(process.env[name] || '').trim();
    if (secret) out = out.split(secret).join('[hidden]');
  }
  return out
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[hidden]')
    .replace(/https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s'"]+/gi, '[hidden]')
    .replace(/```/g, "'''");
}

function describe(error) {
  const status = error?.response?.status;
  let text = String(error?.message || error || 'Unknown error');
  if (status) {
    const data = error.response.data;
    const detail = data ? (typeof data === 'string' ? data : JSON.stringify(data)) : '';
    text = `Roblox error (${status}): ${text}${detail ? `\n${detail}` : ''}`;
  }
  return text;
}

// Green "KodaMesh info!" message, sent to DISCORD_API_WEBHOOK_URL.
// `ports` is left out for uses that are not a conversion (Studio).
async function notifyUsage({ ports, total }) {
  const url = String(process.env.DISCORD_API_WEBHOOK_URL || '').trim();
  if (!url) return;
  const field = (name, value) => ({ name, value: `\`\`\`\n${value}\n\`\`\``, inline: true });
  const fields = [field('Current Api Usage', total)];
  if (ports !== undefined) fields.unshift(field('Ports', ports));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [{ title: 'KodaMesh info!', color: 0x2ea043, fields }] }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) console.warn('[DISCORD] API webhook rejected the message:', res.status);
  } catch (sendError) {
    console.warn('[DISCORD] Could not send usage:', sendError.message);
  }
}

async function notifyError(error, context = '') {
  const url = String(process.env.DISCORD_WEBHOOK_URL || '').trim();
  if (!url) return;
  try {
    const body = redact(`${context ? `${context}\n` : ''}${describe(error)}`).slice(0, 3900);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{
          title: 'An Error Occured!',
          description: `\`\`\`\n${body}\n\`\`\``,
          color: 0xff0000,
          timestamp: new Date().toISOString()
        }]
      }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) console.warn('[DISCORD] Webhook rejected the message:', res.status);
  } catch (sendError) {
    console.warn('[DISCORD] Could not send:', sendError.message);
  }
}

// Express middleware: reports every API response with an HTTP error status,
// including the ones sent by the rate limiters (429).
const recent = new Map();

function httpErrorNotifier(req, res, next) {
  let body;
  const json = res.json.bind(res);
  res.json = data => { body = data; return json(data); };

  res.on('finish', () => {
    if (res.statusCode < 400 || res.locals?.notified) return;
    const path = String(req.originalUrl || '').split('?')[0];
    if (!path.startsWith('/api/')) return;

    const message = String(body?.error || body?.message || 'Request failed');
    // The same error is sent once per minute, so a loop cannot flood the channel.
    const key = `${res.statusCode} ${req.method} ${path} ${message}`;
    const now = Date.now();
    for (const [old, time] of recent) if (now - time > 60000) recent.delete(old);
    if (recent.has(key)) return;
    recent.set(key, now);

    notifyError(`HTTP ${res.statusCode}: ${message}`, `${req.method} ${path}`);
  });
  next();
}

console.log(process.env.DISCORD_WEBHOOK_URL ? '[DISCORD] Webhook configured.' : '[DISCORD] DISCORD_WEBHOOK_URL is not set.');

module.exports = { notifyError, notifyUsage, httpErrorNotifier };
