// Admin notifications via Telegram. Never throws and never blocks the request; no-op when not configured.
const esc = v => String(v ?? '—').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function notify(title, fields = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  const lines = [`<b>${esc(title)}</b>`, ...Object.entries(fields).map(([k, v]) => `${esc(k)}: ${esc(v)}`)];
  fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ chat_id: chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true })
  }).then(r => { if (!r.ok) console.error('telegram notify failed', r.status); }).catch(e => console.error('telegram notify error:', e.name));
}
module.exports = { notify };
