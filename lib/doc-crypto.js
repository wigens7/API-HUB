// Encrypts identity documents at rest (AES-256-GCM). The key is derived from KYC_DOCUMENT_KEY, or from JWT_SECRET when that is not set.
// Changing the key makes previously stored documents unreadable, so set KYC_DOCUMENT_KEY once and keep it.
const crypto = require('crypto');
const keyMaterial = () => process.env.KYC_DOCUMENT_KEY || process.env.JWT_SECRET || '';
const key = () => { const m = keyMaterial(); if (!m) throw new Error('No key available to protect identity documents.'); return Buffer.from(crypto.hkdfSync('sha256', m, 'zytrelix-kyc-documents', 'aes-256-gcm', 32)); };
function encryptDoc(buf) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(), iv); const enc = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), enc]); }
function decryptDoc(blob) { const d = crypto.createDecipheriv('aes-256-gcm', key(), blob.subarray(0, 12)); d.setAuthTag(blob.subarray(12, 28)); return Buffer.concat([d.update(blob.subarray(28)), d.final()]); }
function sniffMime(buf) { if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'; if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'; return null; }
module.exports = { encryptDoc, decryptDoc, sniffMime };
