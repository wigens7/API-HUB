// Resend credentials remain server-side. Never log request headers, bodies or OTPs.
const FROM_DEFAULT = 'Zytrelix <no-reply@zytrelix.com>';
function assertConfigured() {
 const key = String(process.env.RESEND_API_KEY || process.env.RESEND_API || '').trim();
 const from = String(process.env.RESEND_FROM_EMAIL || FROM_DEFAULT).trim();
 if (!key || !from || /[\r\n]/.test(from)) throw Object.assign(new Error('Email verification is not configured. Please contact support.'), { status: 503 });
 return { key, from };
}
async function sendOtp({ email, code, purpose, challengeId, sendNumber }) {
 const { key, from } = assertConfigured();
 const action = purpose === 'register' ? 'verify your email address' : 'complete your sign-in';
 let response;
 try {
  response = await fetch('https://api.resend.com/emails', {
   method: 'POST',
   headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': `otp:${challengeId}:${sendNumber}` },
   body: JSON.stringify({
    from, to: [email], subject: 'Your Zytrelix verification code',
    text: `Your Zytrelix verification code is ${code}. Use it to ${action}. It expires in 10 minutes. Never share this code. If you did not request it, ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:32px;color:#17243b"><h2>ZYTRELIX</h2><p>Use this code to ${action}:</p><p style="font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p>This code expires in 10 minutes. Never share it.</p><p>If you did not request this code, ignore this email.</p></div>`
   }),
   signal: AbortSignal.timeout(10000)
  });
 } catch {
  throw Object.assign(new Error('We could not send your verification email. Try signing in again or contact support.'), { status: 503 });
 }
 if (!response.ok) {
  console.warn('OTP email delivery rejected; HTTP status:', response.status);
  throw Object.assign(new Error('We could not send your verification email. Try signing in again or contact support.'), { status: 503 });
 }
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Tell a customer their wallet balance changed. Best effort: returns true when Resend accepted it. */
async function sendBalanceUpdate({ email, amount, before, after, reason, ref }) {
 try {
  const { key, from } = assertConfigured();
  const up = Number(amount) > 0, abs = Math.abs(Number(amount)).toFixed(2);
  const subject = up ? 'Your Zytrelix balance was increased' : 'Your Zytrelix balance was adjusted';
  const line = `${up ? 'Added' : 'Removed'}: $${abs} USD. Previous balance: $${before}. New balance: $${after}.`;
  const response = await fetch('https://api.resend.com/emails', {
   method: 'POST',
   headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': 'balance:' + ref },
   body: JSON.stringify({ from, to: [email], subject,
    text: `${line}\nReason: ${reason}\nSign in to your Zytrelix dashboard to see your wallet. If you did not expect this change, contact support.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:32px;color:#17243b"><h2>ZYTRELIX</h2><p>Your wallet balance was ${up ? 'increased' : 'adjusted'} by Zytrelix support.</p><table style="width:100%;border-collapse:collapse;font-size:15px"><tr><td style="padding:6px 0;color:#5d6b82">${up ? 'Added' : 'Removed'}</td><td style="text-align:right"><b>$${abs} USD</b></td></tr><tr><td style="padding:6px 0;color:#5d6b82">Previous balance</td><td style="text-align:right">$${esc(before)}</td></tr><tr><td style="padding:6px 0;color:#5d6b82">New balance</td><td style="text-align:right"><b>$${esc(after)}</b></td></tr></table><p style="color:#5d6b82">Reason: ${esc(reason)}</p><p style="color:#5d6b82;font-size:13px">If you did not expect this change, contact support from your dashboard.</p></div>` }),
   signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) console.warn('Balance email rejected; HTTP status:', response.status);
  return response.ok;
 } catch { return false; }
}
module.exports = { assertConfigured, sendOtp, sendBalanceUpdate };
