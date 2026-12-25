'use strict';

// Sends errors to a Discord channel through a webhook (DISCORD_WEBHOOK_URL).
// Never throws, so a Discord problem cannot break a conversion.

function redact(text) {
  let out = String(text);
  for (const name of ['ROBLOX_API_KEY', 'DATABASE_URL', 'DISCORD_WEBHOOK_URL']) {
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

module.exports = { notifyError };
