'use strict';

// ILP RFC-39 STREAM Receipt decoder and verifier (58-byte binary format matching ilp-protocol-stream):
//   version (1 byte, = 1) || nonce (16 bytes) || streamId (1 byte) || totalReceived (8 bytes uint64 BE) || hmac (32 bytes)
// HMAC-SHA256 is computed over the first 26 bytes using the 32-byte receipt secret (or HMAC(seed, nonce)
// when verifying statelessly with a server receipt seed).

const crypto = require('crypto');

const STREAM_RECEIPT_VERSION = 1;
const STREAM_RECEIPT_LENGTH = 58;

function toReceiptBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') return Buffer.from(input, 'base64');
  return null;
}

function decodeStreamReceipt(receipt) {
  const buf = toReceiptBuffer(receipt);
  if (!buf || buf.length !== STREAM_RECEIPT_LENGTH) throw new Error('receipt malformed: expected 58 bytes');
  const version = buf.readUInt8(0);
  const nonce = Buffer.from(buf.subarray(1, 17));
  const streamId = buf.readUInt8(17);
  const totalReceived = buf.readBigUInt64BE(18).toString(10);
  const hmac = Buffer.from(buf.subarray(26, 58));
  return { version, nonce, streamId, totalReceived, hmac };
}

function verifyStreamReceipt({ receipt, secret = null, seed = null }) {
  const buf = toReceiptBuffer(receipt);
  if (!buf || buf.length !== STREAM_RECEIPT_LENGTH) return { valid: false, reason: 'receipt malformed: expected 58 bytes' };
  const decoded = decodeStreamReceipt(buf);
  if (decoded.version !== STREAM_RECEIPT_VERSION) return { valid: false, reason: `unsupported receipt version: ${decoded.version}` };
  let keyBuf = null;
  if (typeof secret === 'function') {
    const resolved = secret(decoded);
    keyBuf = Buffer.isBuffer(resolved) ? resolved : Buffer.from(resolved);
  } else if (secret !== null && secret !== undefined) {
    keyBuf = Buffer.isBuffer(secret) ? secret : (secret instanceof Uint8Array ? Buffer.from(secret) : Buffer.from(String(secret), /^[0-9a-fA-F]{64}$/.test(String(secret)) ? 'hex' : 'base64'));
  } else if (seed !== null && seed !== undefined) {
    const seedBuf = Buffer.isBuffer(seed) ? seed : (seed instanceof Uint8Array ? Buffer.from(seed) : Buffer.from(String(seed), /^[0-9a-fA-F]{64}$/.test(String(seed)) ? 'hex' : 'base64'));
    keyBuf = crypto.createHmac('sha256', seedBuf).update(decoded.nonce).digest();
  }
  if (!keyBuf || keyBuf.length === 0) return { valid: false, reason: 'receipt secret or seed required' };
  const expected = crypto.createHmac('sha256', keyBuf).update(buf.subarray(0, 26)).digest();
  if (decoded.hmac.length !== expected.length || !crypto.timingSafeEqual(decoded.hmac, expected)) {
    return { valid: false, reason: 'invalid hmac' };
  }
  return { valid: true, ...decoded };
}

module.exports = {
  STREAM_RECEIPT_VERSION,
  STREAM_RECEIPT_LENGTH,
  decodeStreamReceipt,
  verifyStreamReceipt,
};
