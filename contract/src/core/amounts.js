'use strict';

// All value in the connector is integer smallest units (e.g. drops: 1 XAH/XRP = 1_000_000 drops,
// or IOU micro-units at assetScale), carried as BigInt inside a round and as decimal strings in
// persisted state. Never use Number for money or FX conversion: ILP amounts are uint64 and JS
// Numbers lose precision above 2^53.

const MAX_UINT64 = (1n << 64n) - 1n;
// Fixed-point precision for FX rates: 1e12 represents 1.0 whole unit of base asset per 1.0 whole
// unit of the quoted asset (e.g. "4000000000000" = 4.0 XAH per 1.0 XRP).
const RATE_SCALE = 1_000_000_000_000n;

function toBig(v, name = 'amount') {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${name}: not a safe non-negative integer`);
    return BigInt(v);
  }
  if (typeof v === 'string' && /^[0-9]{1,20}$/.test(v)) {
    const b = BigInt(v);
    if (b > MAX_UINT64) throw new Error(`${name}: exceeds uint64`);
    return b;
  }
  throw new Error(`${name}: invalid amount ${JSON.stringify(v)}`);
}

// Non-negative arbitrary-precision BigInt (for scaled FX rates > 2^64 if ever needed).
function toPosBig(v, name = 'rate') {
  if (typeof v === 'bigint') {
    if (v <= 0n) throw new Error(`${name}: must be positive`);
    return v;
  }
  if (typeof v === 'string' && /^[0-9]{1,30}$/.test(v)) {
    const b = BigInt(v);
    if (b <= 0n) throw new Error(`${name}: must be positive`);
    return b;
  }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  throw new Error(`${name}: invalid positive integer ${JSON.stringify(v)}`);
}

function str(b) {
  return toBig(b).toString(10);
}

// Signed variants for peer balances, which may dip slightly below zero (probe credit).
function toSigned(v, name = 'balance') {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && /^-?[0-9]{1,20}$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  throw new Error(`${name}: invalid signed amount ${JSON.stringify(v)}`);
}
function sstr(b) {
  return toSigned(b).toString(10);
}

function max(a, b) { return a > b ? a : b; }
function min(a, b) { return a < b ? a : b; }

// ceil(amount * bps / 10000)
function bpsOf(amount, bps) {
  const a = toBig(amount);
  const n = a * BigInt(bps);
  return (n + 9999n) / 10000n;
}

// Pure BigInt cross-asset conversion with fee deduction:
//   1. Deduct fee in input smallest units: fee = ceil(amount * feeBps / 10000) + feeFlat (for amount > 0).
//   2. Convert netIn from (fromRate, fromScale) to (toRate, toScale), flooring to favor the connector:
//      outAmount = floor(netIn * fromRate * 10^toScale / (toRate * 10^fromScale))
// When fromRate === toRate && fromScale === toScale, outAmount === netIn (exact identity).
function convertAmount({ amount, fromScale = 6, toScale = 6, fromRate = RATE_SCALE, toRate = RATE_SCALE, feeBps = 0, feeFlat = 0n }) {
  const inp = toBig(amount);
  const fee = inp > 0n ? bpsOf(inp, feeBps) + toBig(feeFlat) : 0n;
  const netIn = inp > fee ? inp - fee : 0n;
  if (netIn === 0n) return { outAmount: 0n, fee, netIn: 0n };
  const fr = toPosBig(fromRate, 'fromRate');
  const tr = toPosBig(toRate, 'toRate');
  const fs = Number(fromScale);
  const ts = Number(toScale);
  if (fr === tr && fs === ts) return { outAmount: netIn, fee, netIn };
  let num = netIn * fr;
  let den = tr;
  if (ts > fs) num *= 10n ** BigInt(ts - fs);
  else if (fs > ts) den *= 10n ** BigInt(fs - ts);
  const outAmount = num / den;
  if (outAmount > MAX_UINT64) throw new Error('converted amount exceeds uint64');
  return { outAmount, fee, netIn };
}

// Exact BigInt inverse of convertAmount: largest input amount <= maxCap whose outAmount <= maxOut.
function maxInputForOutput({ maxOut, fromScale = 6, toScale = 6, fromRate = RATE_SCALE, toRate = RATE_SCALE, feeBps = 0, feeFlat = 0n, maxCap = MAX_UINT64 }) {
  const mo = toBig(maxOut);
  const cap = toBig(maxCap);
  if (mo === 0n || cap === 0n) return 0n;
  const fr = toPosBig(fromRate, 'fromRate');
  const tr = toPosBig(toRate, 'toRate');
  const bps = BigInt(feeBps || 0);
  if (bps >= 10000n) return 0n;
  const fs = Number(fromScale);
  const ts = Number(toScale);
  // Compute a generous upper bound for binary search.
  let num = (mo + 1n) * tr * 10000n;
  let den = fr * (10000n - bps);
  if (fs > ts) num *= 10n ** BigInt(fs - ts);
  else if (ts > fs) den *= 10n ** BigInt(ts - fs);
  let hi = (num / den) + toBig(feeFlat) + 16n;
  if (hi > cap) hi = cap;
  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) >> 1n;
    const { outAmount } = convertAmount({ amount: mid, fromScale: fs, toScale: ts, fromRate: fr, toRate: tr, feeBps: Number(bps), feeFlat });
    if (outAmount <= mo) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

// Pure BigInt formatting of integer smallest units at `scale` to an XRPL/Xahau decimal IOU value string.
function unitsToIouValue(units, scale = 6) {
  const u = toBig(units);
  const sc = Number(scale);
  if (!Number.isInteger(sc) || sc < 0 || sc > 18) throw new Error(`invalid scale: ${scale}`);
  if (u === 0n) return '0';
  if (sc === 0) return u.toString(10);
  const s = u.toString(10).padStart(sc + 1, '0');
  const intPart = s.slice(0, -sc);
  const fracPart = s.slice(-sc).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

// Pure BigInt parsing of an XRPL/Xahau decimal or scientific-notation IOU value string into integer
// smallest units at `scale` (truncating sub-scale digits so the connector never over-credits).
function iouValueToUnits(valueStr, scale = 6) {
  const sc = Number(scale);
  if (!Number.isInteger(sc) || sc < 0 || sc > 18) throw new Error(`invalid scale: ${scale}`);
  const raw = String(valueStr === undefined || valueStr === null ? '' : valueStr).trim();
  const m = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
  if (!m) throw new Error(`invalid IOU value: ${JSON.stringify(valueStr)}`);
  const intDigits = m[1];
  const fracDigits = m[2] || '';
  const exp = m[3] ? Number(m[3]) : 0;
  const digits = `${intDigits}${fracDigits}`.replace(/^0+/, '');
  if (!digits) return 0n;
  const shift = sc + exp - fracDigits.length;
  let val;
  if (shift >= 0) {
    val = BigInt(digits) * (10n ** BigInt(shift));
  } else {
    val = BigInt(digits) / (10n ** BigInt(-shift));
  }
  if (val > MAX_UINT64) throw new Error(`IOU value exceeds uint64 at scale ${sc}`);
  return val;
}

// XRPL/Xahau currency code encoding: 3-char ASCII codes (USD, EUR, EVR) stay verbatim;
// 4..20-char ASCII codes (e.g. RLUSD) encode to 40-char uppercase hex right-padded with zeros.
function xrplCurrencyCode(code) {
  const s = String(code || '').trim();
  if (/^[0-9A-Fa-f]{40}$/.test(s)) return s.toUpperCase();
  if (s.length === 3 && /^[\x21-\x7e]{3}$/.test(s)) return s;
  if (s.length >= 4 && s.length <= 20 && /^[\x21-\x7e]+$/.test(s)) {
    const buf = Buffer.alloc(20, 0);
    buf.write(s, 'ascii');
    return buf.toString('hex').toUpperCase();
  }
  throw new Error(`invalid XRPL/Xahau currency code: ${JSON.stringify(code)}`);
}

function decodeXrplCurrencyCode(code) {
  const s = String(code || '').trim();
  if (!/^[0-9A-Fa-f]{40}$/.test(s)) return s;
  const buf = Buffer.from(s, 'hex');
  const trimmed = buf.toString('ascii').replace(/\0+$/, '');
  return /^[\x21-\x7e]{1,20}$/.test(trimmed) ? trimmed : s.toUpperCase();
}

module.exports = {
  toBig, toPosBig, str, toSigned, sstr, max, min, bpsOf,
  MAX_UINT64, RATE_SCALE, convertAmount, maxInputForOutput,
  unitsToIouValue, iouValueToUnits, xrplCurrencyCode, decodeXrplCurrencyCode,
};
