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
module.exports = { assertConfigured, sendOtp };
