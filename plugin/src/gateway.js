'use strict';

// Stateless, zero-custody Edge Gateway for Everlink clusters.
//
// Bridges standard Interledger edge protocols into autonomous Everlink HotPocket BFT clusters
// with ZERO wallet seeds, ZERO channel keys, and ZERO custodied user balances:
//   * GET  /health                  — cluster quorum, FROST key, unlFused & health inspection
//   * GET  /.well-known/pay         — SPSP v4 (application/spsp4+json) with RFC-39 receipts
//   * GET  /spsp[/:tag]             — tagged SPSP v4 credentials
//   * POST /incoming-payments       — Open Payments-compatible incoming payment creation
//   * GET  /incoming-payments/:id   — Open Payments incoming payment status & receivedAmount
//   * POST /ilp                     — RFC-35 ILP-over-HTTP (binary IlpPrepare -> Fulfill/Reject)
//   * WS   /btp                     — RFC-23 BTP 2.0 over WebSocket (Dassie / Rafiki / moneyd)
//
// Also exports standard `HttpIlpClientPlugin` and `BtpClientPlugin` so any `ilp-protocol-stream`
// client can route through an Everlink mesh with zero HotPocket SDK on the client.

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const EventEmitter = require('events');
const IlpPacket = require('ilp-packet');
const { WebSocketServer, WebSocket } = require('ws');

// ---- RFC-23 BTP 2.0 Binary OER Framing ------------------------------------------------------

const BTP_RESPONSE = 1;
const BTP_ERROR = 2;
const BTP_MESSAGE = 6;
const BTP_TRANSFER = 7;

const MIME_APPLICATION_OCTET_STREAM = 0;
const MIME_TEXT_PLAIN_UTF8 = 1;
const MIME_APPLICATION_JSON = 2;

function writeVarUint(value) {
  let n = BigInt(value);
  if (n < 0n) throw new Error('varuint must be non-negative');
  if (n < 128n) return Buffer.from([Number(n)]);
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function readVarUint(buf, offset) {
  if (offset >= buf.length) throw new Error('unexpected EOF reading varuint');
  const first = buf[offset];
  if ((first & 0x80) === 0) return { value: first, nextOffset: offset + 1 };
  const len = first & 0x7f;
  if (len === 0 || offset + 1 + len > buf.length) throw new Error('malformed varuint length');
  let n = 0n;
  for (let i = 0; i < len; i++) n = (n << 8n) | BigInt(buf[offset + 1 + i]);
  return { value: Number(n), nextOffset: offset + 1 + len };
}

function writeVarOctetString(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([writeVarUint(b.length), b]);
}

function readVarOctetString(buf, offset) {
  const { value: len, nextOffset } = readVarUint(buf, offset);
  if (nextOffset + len > buf.length) throw new Error('unexpected EOF reading varOctetString');
  return { value: Buffer.from(buf.subarray(nextOffset, nextOffset + len)), nextOffset: nextOffset + len };
}

function encodeProtocolData(list) {
  const arr = Array.isArray(list) ? list : [];
  const parts = [writeVarUint(arr.length)];
  for (const pd of arr) {
    const nameBuf = Buffer.from(String(pd.protocolName || ''), 'ascii');
    const dataBuf = Buffer.isBuffer(pd.data) ? pd.data : Buffer.from(String(pd.data || ''), 'utf8');
    parts.push(writeVarOctetString(nameBuf));
    parts.push(Buffer.from([Number(pd.contentType || 0) & 0xff]));
    parts.push(writeVarOctetString(dataBuf));
  }
  return Buffer.concat(parts);
}

function decodeProtocolData(buf, offset) {
  const { value: count, nextOffset } = readVarUint(buf, offset);
  let cur = nextOffset;
  const out = [];
  for (let i = 0; i < count; i++) {
    const name = readVarOctetString(buf, cur); cur = name.nextOffset;
    if (cur >= buf.length) throw new Error('unexpected EOF reading protocolData contentType');
    const contentType = buf[cur++];
    const data = readVarOctetString(buf, cur); cur = data.nextOffset;
    out.push({ protocolName: name.value.toString('ascii'), contentType, data: data.value });
  }
  return { protocolData: out, nextOffset: cur };
}

function encodeBtpPacket({ type, requestId, data = {} }) {
  let body;
  if (type === BTP_MESSAGE || type === BTP_RESPONSE) {
    body = encodeProtocolData(data.protocolData);
  } else if (type === BTP_TRANSFER) {
    const amtBuf = Buffer.alloc(8);
    amtBuf.writeBigUInt64BE(BigInt(data.amount || 0));
    body = Buffer.concat([amtBuf, encodeProtocolData(data.protocolData)]);
  } else if (type === BTP_ERROR) {
    const code = Buffer.from(String(data.code || 'F00').slice(0, 3).padEnd(3, '0'), 'ascii');
    const name = writeVarOctetString(Buffer.from(String(data.name || 'Error'), 'utf8'));
    const triggeredAt = writeVarOctetString(Buffer.from(String(data.triggeredAt || new Date().toISOString()), 'ascii'));
    const errData = writeVarOctetString(Buffer.from(String(data.data || ''), 'utf8'));
    body = Buffer.concat([code, name, triggeredAt, errData, encodeProtocolData(data.protocolData)]);
  } else {
    throw new Error(`unsupported BTP packet type: ${type}`);
  }
  const header = Buffer.alloc(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(Number(requestId) >>> 0, 1);
  return Buffer.concat([header, writeVarOctetString(body)]);
}

function decodeBtpPacket(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < 6) throw new Error('BTP packet too short');
  const type = buf.readUInt8(0);
  const requestId = buf.readUInt32BE(1);
  const { value: body } = readVarOctetString(buf, 5);
  if (type === BTP_MESSAGE || type === BTP_RESPONSE) {
    const { protocolData } = decodeProtocolData(body, 0);
    return { type, requestId, data: { protocolData } };
  }
  if (type === BTP_TRANSFER) {
    if (body.length < 8) throw new Error('BTP transfer body too short');
    const amount = body.readBigUInt64BE(0).toString(10);
    const { protocolData } = decodeProtocolData(body, 8);
    return { type, requestId, data: { amount, protocolData } };
  }
  if (type === BTP_ERROR) {
    if (body.length < 3) throw new Error('BTP error body too short');
    const code = body.subarray(0, 3).toString('ascii');
    let cur = 3;
    const name = readVarOctetString(body, cur); cur = name.nextOffset;
    const triggeredAt = readVarOctetString(body, cur); cur = triggeredAt.nextOffset;
    const errData = readVarOctetString(body, cur); cur = errData.nextOffset;
    const { protocolData } = cur < body.length ? decodeProtocolData(body, cur) : { protocolData: [] };
    return {
      type,
      requestId,
      data: {
        code,
        name: name.value.toString('utf8'),
        triggeredAt: triggeredAt.value.toString('ascii'),
        data: errData.value.toString('utf8'),
        protocolData,
      },
    };
  }
  throw new Error(`unknown BTP packet type: ${type}`);
}

// ---- Helpers --------------------------------------------------------------------------------

function sha256Buf(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function localReject(code, message, triggeredBy = 'local.gateway') {
  return IlpPacket.serializeIlpReject({
    code,
    triggeredBy,
    message: String(message || ''),
    data: Buffer.alloc(0),
  });
}

function serializeIldcpResponse({ clientAddress, assetCode, assetScale }) {
  const addrBuf = Buffer.from(String(clientAddress), 'ascii');
  const codeBuf = Buffer.from(String(assetCode), 'ascii');
  const payload = Buffer.concat([
    writeVarOctetString(addrBuf),
    Buffer.from([Number(assetScale) & 0xff]),
    writeVarOctetString(codeBuf),
  ]);
  return IlpPacket.serializeIlpFulfill({
    fulfillment: Buffer.alloc(32),
    data: payload,
  });
}

function readHttpBody(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, obj, contentType = 'application/json') {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ---- Standard Zero-HotPocket Client Plugins (ILP-over-HTTP & BTP 2.0) -----------------------

class HttpIlpClientPlugin extends EventEmitter {
  constructor({ url, token, timeoutMs = 30000 } = {}) {
    super();
    if (!url) throw new Error('url is required');
    this._url = new URL(url);
    this._token = token || '';
    this._timeoutMs = timeoutMs;
    this._connected = false;
    this._dataHandler = null;
  }

  async connect() {
    this._connected = true;
    this.emit('connect');
  }

  async disconnect() {
    this._connected = false;
    this.emit('disconnect');
  }

  isConnected() { return this._connected; }
  registerDataHandler(handler) {
    if (this._dataHandler) throw new Error('data handler already registered');
    this._dataHandler = handler;
  }
  deregisterDataHandler() { this._dataHandler = null; }
  registerMoneyHandler() {}
  deregisterMoneyHandler() {}
  async sendMoney() {}

  async sendData(buffer) {
    if (!this._connected) throw new Error('plugin not connected');
    const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const mod = this._url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request({
        protocol: this._url.protocol,
        hostname: this._url.hostname,
        port: this._url.port || (this._url.protocol === 'https:' ? 443 : 80),
        path: `${this._url.pathname}${this._url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          ...(this._token ? { Authorization: `Bearer ${this._token}` } : {}),
          Connection: 'close',
        },
        timeout: this._timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const out = Buffer.concat(chunks);
          if (res.statusCode === 200 && out.length > 0) return resolve(out);
          if (res.statusCode === 503) {
            return resolve(localReject('T01', out.toString('utf8') || 'gateway upstream unavailable', 'http.gateway'));
          }
          if (res.statusCode === 401 || res.statusCode === 403) {
            return resolve(localReject('F00', 'gateway unauthorized', 'http.gateway'));
          }
          return resolve(localReject('T00', `HTTP ${res.statusCode}: ${out.toString('utf8').slice(0, 160)}`, 'http.gateway'));
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('HTTP ILP request timed out'));
      });
      req.on('error', (err) => {
        if (!this._connected) resolve(localReject('T00', 'plugin disconnected', 'http.gateway'));
        else reject(err);
      });
      req.write(body);
      req.end();
    });
  }
}

class BtpClientPlugin extends EventEmitter {
  constructor({ url, token, timeoutMs = 30000 } = {}) {
    super();
    if (!url) throw new Error('url is required');
    this._url = url;
    this._token = token || '';
    this._timeoutMs = timeoutMs;
    this._ws = null;
    this._connected = false;
    this._dataHandler = null;
    this._reqSeq = 1;
    this._pending = new Map();
  }

  isConnected() { return this._connected; }
  registerDataHandler(handler) {
    if (this._dataHandler) throw new Error('data handler already registered');
    this._dataHandler = handler;
  }
  deregisterDataHandler() { this._dataHandler = null; }
  registerMoneyHandler() {}
  deregisterMoneyHandler() {}
  async sendMoney() {}

  async connect() {
    if (this._connected) return;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this._url);
      this._ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.terminate(); } catch (e) { /* ignore */ }
          reject(new Error('BTP WebSocket connect timed out'));
        }
      }, this._timeoutMs);

      ws.once('error', (err) => {
        clearTimeout(timer);
        if (!settled) { settled = true; reject(err); }
      });

      ws.once('open', async () => {
        ws.on('message', (raw) => this._onFrame(raw));
        ws.on('close', () => this._onClose());
        try {
          await this._callBtp(BTP_MESSAGE, {
            protocolData: [
              { protocolName: 'auth', contentType: MIME_APPLICATION_OCTET_STREAM, data: Buffer.alloc(0) },
              { protocolName: 'auth_token', contentType: MIME_TEXT_PLAIN_UTF8, data: Buffer.from(this._token, 'utf8') },
            ],
          });
          clearTimeout(timer);
          this._connected = true;
          if (!settled) { settled = true; resolve(); }
          this.emit('connect');
        } catch (err) {
          clearTimeout(timer);
          try { ws.close(); } catch (e) { /* ignore */ }
          if (!settled) { settled = true; reject(err); }
        }
      });
    });
  }

  async disconnect() {
    if (!this._ws) {
      this._connected = false;
      return;
    }
    this._connected = false;
    const ws = this._ws;
    this._ws = null;
    this._failAllPending('BTP plugin disconnected');
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { ws.terminate(); } catch (e) { /* ignore */ } resolve(); }, 1000);
        ws.once('close', () => { clearTimeout(t); resolve(); });
        try { ws.close(); } catch (e) { clearTimeout(t); resolve(); }
      });
    }
    this.emit('disconnect');
  }

  async sendData(buffer) {
    if (!this._connected || !this._ws || this._ws.readyState !== WebSocket.OPEN) {
      throw new Error('BTP plugin not connected');
    }
    const resp = await this._callBtp(BTP_MESSAGE, {
      protocolData: [{ protocolName: 'ilp', contentType: MIME_APPLICATION_OCTET_STREAM, data: Buffer.from(buffer) }],
    });
    const ilpEntry = (resp.data && resp.data.protocolData || []).find((p) => p.protocolName === 'ilp');
    if (!ilpEntry) return localReject('F00', 'BTP response missing ilp payload', 'btp.client');
    return ilpEntry.data;
  }

  _callBtp(type, data) {
    const requestId = (this._reqSeq++) >>> 0;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(requestId)) reject(new Error('BTP request timed out'));
      }, this._timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer });
      try {
        this._ws.send(encodeBtpPacket({ type, requestId, data }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(err);
      }
    });
  }

  async _onFrame(raw) {
    let pkt;
    try { pkt = decodeBtpPacket(raw); } catch (e) { return; }
    if (pkt.type === BTP_RESPONSE || pkt.type === BTP_ERROR) {
      const w = this._pending.get(pkt.requestId);
      if (!w) return;
      clearTimeout(w.timer);
      this._pending.delete(pkt.requestId);
      if (pkt.type === BTP_ERROR) {
        w.reject(new Error(`BTP ${pkt.data.code} ${pkt.data.name}: ${pkt.data.data}`));
      } else {
        w.resolve(pkt);
      }
      return;
    }
    if (pkt.type === BTP_MESSAGE || pkt.type === BTP_TRANSFER) {
      const ilpEntry = (pkt.data && pkt.data.protocolData || []).find((p) => p.protocolName === 'ilp');
      if (!ilpEntry) return;
      let reply;
      try {
        reply = this._dataHandler
          ? await this._dataHandler(ilpEntry.data)
          : localReject('F02', 'no BTP data handler registered', 'btp.client');
      } catch (err) {
        reply = localReject('F00', String(err && err.message ? err.message : err), 'btp.client');
      }
      if (this._ws && this._ws.readyState === WebSocket.OPEN) {
        this._ws.send(encodeBtpPacket({
          type: BTP_RESPONSE,
          requestId: pkt.requestId,
          data: { protocolData: [{ protocolName: 'ilp', contentType: MIME_APPLICATION_OCTET_STREAM, data: reply }] },
        }));
      }
    }
  }

  _onClose() {
    this._connected = false;
    this._failAllPending('BTP socket closed');
    this.emit('disconnect');
  }

  _failAllPending(reason) {
    for (const [id, w] of this._pending) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
      this._pending.delete(id);
    }
  }
}

// ---- Stateless Everlink Edge Gateway --------------------------------------------------------

class EverlinkEdgeGateway extends EventEmitter {
  constructor({
    senderPlugin = null,
    receiverPlugin = null,
    pluginFactory = null,
    bearerTokens = [],
    receiptSeed = null,
    requireTrustedQuorum = true,
    quorumCheckTtlMs = 5000,
    host = '127.0.0.1',
    port = 0,
    publicBaseUrl = null,
    log = () => {},
  } = {}) {
    super();
    this._senderPlugin = senderPlugin;
    this._receiverPlugin = receiverPlugin;
    this._pluginFactory = typeof pluginFactory === 'function' ? pluginFactory : null;
    this._requireTrustedQuorum = requireTrustedQuorum;
    this._quorumCheckTtlMs = Math.max(0, Number(quorumCheckTtlMs) || 5000);
    this._host = host;
    this._port = port;
    this._publicBaseUrl = publicBaseUrl;
    this._log = log;

    // Constant-time Bearer / BTP token table: map raw token -> SHA-256 digest (and optional custom plugin)
    this._tokenEntries = [];
    if (bearerTokens instanceof Map) {
      for (const [tok, meta] of bearerTokens.entries()) {
        if (typeof tok === 'string' && tok.length > 0) {
          this._tokenEntries.push({ token: tok, digest: sha256Buf(tok), plugin: meta && meta.plugin ? meta.plugin : null });
        }
      }
    } else if (Array.isArray(bearerTokens)) {
      for (const tok of bearerTokens) {
        if (typeof tok === 'string' && tok.length > 0) {
          this._tokenEntries.push({ token: tok, digest: sha256Buf(tok), plugin: null });
        }
      }
    } else if (typeof bearerTokens === 'string' && bearerTokens.length > 0) {
      this._tokenEntries.push({ token: bearerTokens, digest: sha256Buf(bearerTokens), plugin: null });
    }

    this.receiptSeed = receiptSeed
      ? (Buffer.isBuffer(receiptSeed) ? Buffer.from(receiptSeed) : Buffer.from(String(receiptSeed), 'hex'))
      : crypto.randomBytes(32);

    this._server = null;
    this._wss = null;
    this._streamServer = null;
    this._incomingPayments = new Map(); // id -> Open Payments record
    this._cachedInfo = null;
    this._cachedInfoAt = 0;
    this._baseUrl = null;
    this._btpUrl = null;
    this._sockets = new Set();
    this._wsClients = new Set();
  }

  get baseUrl() { return this._baseUrl; }
  get btpUrl() { return this._btpUrl; }
  get streamServer() { return this._streamServer; }

  _verifyToken(candidate) {
    if (!this._tokenEntries.length) return { ok: true, token: candidate || '', plugin: this._senderPlugin };
    if (typeof candidate !== 'string' || !candidate.length) return { ok: false };
    const candDigest = sha256Buf(candidate);
    let matched = null;
    for (const entry of this._tokenEntries) {
      if (crypto.timingSafeEqual(candDigest, entry.digest)) matched = entry;
    }
    if (!matched) return { ok: false };
    return { ok: true, token: matched.token, plugin: matched.plugin || this._senderPlugin };
  }

  async _resolvePlugin(auth) {
    if (auth && auth.plugin) return auth.plugin;
    if (this._pluginFactory) return this._pluginFactory(auth ? auth.token : '');
    return this._senderPlugin;
  }

  _infoPlugin() {
    return this._senderPlugin || this._receiverPlugin || (this._tokenEntries[0] && this._tokenEntries[0].plugin) || null;
  }

  async _checkUpstreamHealth({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._cachedInfo && (now - this._cachedInfoAt) <= this._quorumCheckTtlMs) {
      return this._cachedInfo;
    }
    const plugin = this._infoPlugin();
    if (!plugin || typeof plugin.getInfo !== 'function') {
      const res = { ok: false, reason: 'no upstream Everlink plugin configured', info: null };
      this._cachedInfo = res;
      this._cachedInfoAt = now;
      return res;
    }
    try {
      const info = await plugin.getInfo();
      let reason = null;
      if (!info || typeof info !== 'object') {
        reason = 'upstream Everlink cluster did not answer info';
      } else if (info.winding) {
        reason = 'upstream Everlink cluster is winding down (last will active)';
      } else if (this._requireTrustedQuorum === 'strict' && (!info.quorum || info.quorum.trusted !== true)) {
        reason = `upstream Everlink cluster quorum not verified trusted${info.quorum && info.quorum.issues ? ': ' + info.quorum.issues.join('; ') : ''}`;
      } else if (this._requireTrustedQuorum && info.enforceQuorumTrust && info.quorum && info.quorum.trusted === false) {
        reason = `upstream Everlink cluster quorum untrusted: ${(info.quorum.issues || ['untrusted quorum']).join('; ')}`;
      }
      const res = { ok: !reason, reason, info };
      this._cachedInfo = res;
      this._cachedInfoAt = now;
      return res;
    } catch (err) {
      const res = { ok: false, reason: String(err && err.message ? err.message : err), info: null };
      this._cachedInfo = res;
      this._cachedInfoAt = now;
      return res;
    }
  }

  invalidateHealthCache() {
    this._cachedInfo = null;
    this._cachedInfoAt = 0;
  }

  async _forwardIlpPacket(plugin, packetBuf) {
    const health = await this._checkUpstreamHealth();
    if (!health.ok) {
      return { blocked: true, reason: health.reason, packet: localReject('T01', health.reason, 'everlink.gateway') };
    }
    if (!plugin) {
      return { blocked: false, packet: localReject('T01', 'no upstream sender plugin configured', 'everlink.gateway') };
    }
    let decoded;
    try {
      decoded = IlpPacket.deserializeIlpPacket(packetBuf);
    } catch (e) {
      return { blocked: false, packet: localReject('F00', 'malformed ILP packet', 'everlink.gateway') };
    }
    if (decoded.type !== IlpPacket.Type.TYPE_ILP_PREPARE) {
      return { blocked: false, packet: localReject('F00', 'expected ILP Prepare', 'everlink.gateway') };
    }
    // Answer peer.config (ILDCP) directly from the upstream Everlink cluster info (saves a consensus round).
    if (decoded.data.destination === 'peer.config') {
      const info = health.info || (typeof plugin.getInfo === 'function' ? await plugin.getInfo() : null);
      if (info && info.ilpAddress && info.assetCode !== undefined && info.assetScale !== undefined) {
        return {
          blocked: false,
          packet: serializeIldcpResponse({
            clientAddress: info.ilpAddress,
            assetCode: info.assetCode,
            assetScale: info.assetScale,
          }),
        };
      }
    }
    const reply = await plugin.sendData(packetBuf);
    return { blocked: false, packet: reply };
  }

  _generateStreamCredentials(connectionTag = '') {
    if (!this._streamServer) throw new Error('gateway receiver stream server is not configured');
    const receiptNonce = crypto.randomBytes(16);
    const receiptSecret = crypto.createHmac('sha256', this.receiptSeed).update(receiptNonce).digest();
    const creds = this._streamServer.generateAddressAndSecret({
      connectionTag: String(connectionTag || ''),
      receiptNonce,
      receiptSecret,
    });
    return {
      destinationAccount: creds.destinationAccount,
      sharedSecret: creds.sharedSecret,
      receiptNonce,
      receiptSecret,
    };
  }

  async _handleHttp(req, res) {
    try {
      const reqUrl = new URL(req.url || '/', this._baseUrl || `http://${this._host}`);
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        const health = await this._checkUpstreamHealth({ force: true });
        const info = health.info || {};
        return sendJson(res, health.ok ? 200 : 503, {
          ok: health.ok,
          custody: 'none',
          reason: health.reason || null,
          connectorAddress: info.connectorAddress || null,
          masterAddress: info.masterAddress || null,
          xrplAddress: info.xrplAddress || null,
          assetCode: info.assetCode || null,
          assetScale: info.assetScale !== undefined ? info.assetScale : null,
          quorum: info.quorum || null,
          thresholdKey: info.thresholdKey || null,
          unlFused: !!info.unlFused,
          winding: !!info.winding,
          rounds: info.rounds || 0,
        });
      }

      if (req.method === 'GET' && (pathname === '/.well-known/pay' || pathname === '/spsp' || pathname.startsWith('/spsp/'))) {
        const health = await this._checkUpstreamHealth();
        if (!health.ok) return sendJson(res, 503, { error: health.reason });
        if (!this._streamServer) return sendJson(res, 501, { error: 'SPSP receiver not enabled on this gateway' });
        const tag = pathname.startsWith('/spsp/') ? decodeURIComponent(pathname.slice('/spsp/'.length)) : '';
        const creds = this._generateStreamCredentials(tag);
        return sendJson(res, 200, {
          destination_account: creds.destinationAccount,
          shared_secret: creds.sharedSecret.toString('base64'),
          receipts_enabled: true,
        }, 'application/spsp4+json');
      }

      if (req.method === 'POST' && pathname === '/incoming-payments') {
        const health = await this._checkUpstreamHealth();
        if (!health.ok) return sendJson(res, 503, { error: health.reason });
        if (!this._streamServer) return sendJson(res, 501, { error: 'incoming payments receiver not enabled on this gateway' });
        const raw = await readHttpBody(req, 65536);
        let body = {};
        if (raw.length) {
          try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return sendJson(res, 400, { error: 'invalid JSON body' }); }
        }
        const id = crypto.randomBytes(12).toString('hex');
        const info = health.info || {};
        const assetCode = (body.incomingAmount && body.incomingAmount.assetCode) || this._streamServer.assetCode || info.assetCode || 'XAH';
        const assetScale = (body.incomingAmount && body.incomingAmount.assetScale !== undefined)
          ? Number(body.incomingAmount.assetScale)
          : (this._streamServer.assetScale !== undefined ? this._streamServer.assetScale : (info.assetScale || 6));
        const maxVal = body.incomingAmount && body.incomingAmount.value !== undefined ? String(body.incomingAmount.value) : null;
        if (maxVal !== null && !/^[0-9]+$/.test(maxVal)) return sendJson(res, 400, { error: 'incomingAmount.value must be an unsigned integer string' });

        const creds = this._generateStreamCredentials(`op:${id}`);
        const base = this._publicBaseUrl || this._baseUrl;
        const rec = {
          id: `${base}/incoming-payments/${id}`,
          shortId: id,
          incomingAmount: maxVal !== null ? { value: maxVal, assetCode, assetScale } : null,
          receivedAmount: { value: '0', assetCode, assetScale },
          completed: false,
          createdAt: new Date().toISOString(),
          expiresAt: body.expiresAt || null,
          metadata: body.metadata || null,
          ilpStreamConnection: {
            ilpAddress: creds.destinationAccount,
            sharedSecret: creds.sharedSecret.toString('base64'),
            assetCode,
            assetScale,
          },
          receiptNonce: creds.receiptNonce.toString('base64'),
        };
        this._incomingPayments.set(id, rec);
        return sendJson(res, 201, rec);
      }

      if (req.method === 'GET' && pathname.startsWith('/incoming-payments/')) {
        const id = decodeURIComponent(pathname.slice('/incoming-payments/'.length));
        const rec = this._incomingPayments.get(id);
        if (!rec) return sendJson(res, 404, { error: 'incoming payment not found' });
        return sendJson(res, 200, rec);
      }

      if (req.method === 'POST' && pathname === '/ilp') {
        const authHeader = String(req.headers.authorization || '');
        const token = /^Bearer\s+(.+)$/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
        const auth = this._verifyToken(token);
        if (!auth.ok) return sendJson(res, 401, { error: 'unauthorized' });

        const packetBuf = await readHttpBody(req, 131072);
        const plugin = await this._resolvePlugin(auth);
        const out = await this._forwardIlpPacket(plugin, packetBuf);
        if (out.blocked) {
          res.writeHead(503, {
            'Content-Type': 'application/json',
            'X-Everlink-Error': 'T01',
          });
          res.end(JSON.stringify({ error: out.reason }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': out.packet.length,
          'Cache-Control': 'no-store',
        });
        res.end(out.packet);
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      this._log('gateway HTTP error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
    }
  }

  _handleBtpConnection(ws) {
    this._wsClients.add(ws);
    let authed = this._tokenEntries.length === 0;
    let boundPlugin = authed ? this._senderPlugin : null;

    ws.on('close', () => {
      this._wsClients.delete(ws);
    });

    ws.on('message', async (raw) => {
      let pkt;
      try {
        pkt = decodeBtpPacket(raw);
      } catch (e) {
        ws.send(encodeBtpPacket({
          type: BTP_ERROR,
          requestId: 0,
          data: { code: 'F00', name: 'InvalidPacketError', data: 'malformed BTP frame' },
        }));
        return;
      }

      if (pkt.type !== BTP_MESSAGE && pkt.type !== BTP_TRANSFER) return;
      const pds = (pkt.data && pkt.data.protocolData) || [];
      const first = pds[0];

      // BTP auth handshake
      if (first && first.protocolName === 'auth') {
        const tokenEntry = pds.find((p) => p.protocolName === 'auth_token');
        const tokenStr = tokenEntry ? tokenEntry.data.toString('utf8') : '';
        const auth = this._verifyToken(tokenStr);
        if (!auth.ok) {
          ws.send(encodeBtpPacket({
            type: BTP_ERROR,
            requestId: pkt.requestId,
            data: { code: 'F00', name: 'NotAcceptedError', data: 'invalid BTP auth_token' },
          }));
          try { ws.close(1008, 'unauthorized'); } catch (e) { /* ignore */ }
          return;
        }
        authed = true;
        boundPlugin = await this._resolvePlugin(auth);
        ws.send(encodeBtpPacket({
          type: BTP_RESPONSE,
          requestId: pkt.requestId,
          data: { protocolData: [] },
        }));
        return;
      }

      if (!authed) {
        ws.send(encodeBtpPacket({
          type: BTP_ERROR,
          requestId: pkt.requestId,
          data: { code: 'F00', name: 'NotAcceptedError', data: 'BTP connection not authenticated' },
        }));
        return;
      }

      const ilpEntry = pds.find((p) => p.protocolName === 'ilp');
      if (!ilpEntry) {
        ws.send(encodeBtpPacket({
          type: BTP_RESPONSE,
          requestId: pkt.requestId,
          data: { protocolData: [] },
        }));
        return;
      }

      try {
        const out = await this._forwardIlpPacket(boundPlugin, ilpEntry.data);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeBtpPacket({
            type: BTP_RESPONSE,
            requestId: pkt.requestId,
            data: { protocolData: [{ protocolName: 'ilp', contentType: MIME_APPLICATION_OCTET_STREAM, data: out.packet }] },
          }));
        }
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeBtpPacket({
            type: BTP_RESPONSE,
            requestId: pkt.requestId,
            data: {
              protocolData: [{
                protocolName: 'ilp',
                contentType: MIME_APPLICATION_OCTET_STREAM,
                data: localReject('T00', String(err && err.message ? err.message : err), 'everlink.gateway'),
              }],
            },
          }));
        }
      }
    });
  }

  async start() {
    if (this._server) return { port: this._port, baseUrl: this._baseUrl, btpUrl: this._btpUrl };

    if (this._senderPlugin && !this._senderPlugin.isConnected()) {
      await this._senderPlugin.connect();
    }

    if (this._receiverPlugin) {
      if (!this._receiverPlugin.isConnected()) await this._receiverPlugin.connect();
      const { createServer } = require('ilp-protocol-stream');
      this._streamServer = await createServer({
        plugin: this._receiverPlugin,
        serverSecret: crypto.randomBytes(32),
      });
      this._streamServer.on('connection', (conn) => {
        const tag = String(conn.connectionTag || '');
        const opId = tag.startsWith('op:') ? tag.slice(3) : null;
        const opRec = opId ? this._incomingPayments.get(opId) : null;
        conn.on('stream', (stream) => {
          if (opRec && opRec.incomingAmount) {
            const remaining = BigInt(opRec.incomingAmount.value) - BigInt(opRec.receivedAmount.value);
            stream.setReceiveMax(remaining > 0n ? remaining.toString(10) : '0');
          } else {
            stream.setReceiveMax(Infinity);
          }
          stream.on('money', (amtStr) => {
            const delta = BigInt(String(amtStr || '0'));
            if (opRec && delta > 0n) {
              const next = BigInt(opRec.receivedAmount.value) + delta;
              opRec.receivedAmount.value = next.toString(10);
              if (opRec.incomingAmount && next >= BigInt(opRec.incomingAmount.value)) {
                opRec.completed = true;
              }
            }
            this.emit('money', { tag, incomingPaymentId: opId, amount: String(amtStr) });
          });
        });
      });
    }

    this._server = http.createServer((req, res) => this._handleHttp(req, res));
    this._server.on('connection', (sock) => {
      this._sockets.add(sock);
      sock.on('close', () => this._sockets.delete(sock));
    });

    this._wss = new WebSocketServer({ noServer: true });
    this._wss.on('connection', (ws) => this._handleBtpConnection(ws));
    this._server.on('upgrade', (req, socket, head) => {
      const reqUrl = new URL(req.url || '/', `http://${this._host}`);
      if (reqUrl.pathname === '/btp' || reqUrl.pathname === '/') {
        this._wss.handleUpgrade(req, socket, head, (ws) => {
          this._wss.emit('connection', ws, req);
        });
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      }
    });

    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(this._port, this._host, () => {
        this._server.off('error', reject);
        resolve();
      });
    });

    const addr = this._server.address();
    this._port = addr.port;
    const hostFmt = this._host.includes(':') ? `[${this._host}]` : this._host;
    this._baseUrl = this._publicBaseUrl || `http://${hostFmt}:${this._port}`;
    this._btpUrl = `ws://${hostFmt}:${this._port}/btp`;
    return { port: this._port, baseUrl: this._baseUrl, btpUrl: this._btpUrl };
  }

  async stop() {
    for (const ws of this._wsClients) {
      try { ws.terminate(); } catch (e) { /* ignore */ }
    }
    this._wsClients.clear();
    if (this._wss) {
      await new Promise((resolve) => this._wss.close(() => resolve()));
      this._wss = null;
    }
    if (this._streamServer) {
      await this._streamServer.close().catch(() => {});
      this._streamServer = null;
    }
    for (const sock of this._sockets) {
      try { sock.destroy(); } catch (e) { /* ignore */ }
    }
    this._sockets.clear();
    if (this._server) {
      await new Promise((resolve) => this._server.close(() => resolve()));
      this._server = null;
    }
  }
}

module.exports = {
  BTP_RESPONSE,
  BTP_ERROR,
  BTP_MESSAGE,
  BTP_TRANSFER,
  MIME_APPLICATION_OCTET_STREAM,
  MIME_TEXT_PLAIN_UTF8,
  MIME_APPLICATION_JSON,
  encodeBtpPacket,
  decodeBtpPacket,
  HttpIlpClientPlugin,
  BtpClientPlugin,
  EverlinkEdgeGateway,
};
