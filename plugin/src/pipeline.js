'use strict';

// Windowed concurrent STREAM packet pipelining over Everlink / HotPocketPlugin.
//
// Standard `ilp-protocol-stream` sends strictly one packet per round-trip inside
// `Connection.startSendLoop()`. Because Everlink's connector supports hundreds of
// in-flight Prepares per peer and coalesces inter-cluster claims within each consensus
// round, opening a sliding window of `concurrency` packets in flight multiplies
// multi-packet throughput and slashes latency without changing the wire protocol or
// requiring extra STREAM credentials.

const { decodeStreamReceipt } = require('./receipts');

function receiptTotalBigInt(receipt) {
  if (!receipt) return -1n;
  try {
    return BigInt(decodeStreamReceipt(receipt).totalReceived);
  } catch (e) {
    return -1n;
  }
}

// Guard against out-of-order receipt arrival when multiple packets fulfill in the same round:
// always retain the RFC-39 receipt carrying the highest cumulative totalReceived.
function patchMonotonicStreamReceipts(stream) {
  if (!stream || stream.__everlinkMonotonicReceipts) return stream;
  const origSet = typeof stream._setReceipt === 'function' ? stream._setReceipt.bind(stream) : null;
  stream._setReceipt = function setMonotonicReceipt(receipt) {
    if (!receipt) return;
    const prevTotal = receiptTotalBigInt(this._receipt);
    const nextTotal = receiptTotalBigInt(receipt);
    if (nextTotal >= prevTotal) {
      if (origSet) origSet(receipt);
      else this._receipt = receipt;
    }
  };
  stream.__everlinkMonotonicReceipts = true;
  return stream;
}

function streamHasPendingWork(stream) {
  if (!stream || stream.closed || stream._sentEnd) return false;
  if (typeof stream._getAmountAvailableToSend === 'function') {
    const avail = stream._getAmountAvailableToSend();
    if (avail && typeof avail.greaterThan === 'function' && avail.greaterThan(0)) return true;
  }
  if (stream._outgoingData && typeof stream._outgoingData.byteLength === 'function' && stream._outgoingData.byteLength() > 0) {
    return true;
  }
  if (Array.isArray(stream._outgoingDataToRetry) && stream._outgoingDataToRetry.length > 0) {
    return true;
  }
  return false;
}

function connectionHasPendingWork(conn) {
  if (!conn) return false;
  if (conn.closed && conn.remoteState === 1) return true; // send final ConnectionClose frame
  if (Array.isArray(conn.queuedFrames) && conn.queuedFrames.length > 0) return true;
  if (conn.streams && typeof conn.streams.values === 'function') {
    for (const s of conn.streams.values()) {
      if (streamHasPendingWork(s)) return true;
    }
  }
  return false;
}

// Enable sliding-window concurrent packet pipelining on an `ilp-protocol-stream` Connection.
function enableConnectionPipelining(connection, { concurrency = 4 } = {}) {
  if (!connection) throw new Error('connection is required');
  const limit = Math.max(1, Math.min(32, Number(concurrency) || 4));

  // Patch any streams already open and all future streams created on this connection.
  if (connection.streams && typeof connection.streams.values === 'function') {
    for (const s of connection.streams.values()) patchMonotonicStreamReceipts(s);
  }
  if (!connection.__everlinkStreamPatched && typeof connection.createStream === 'function') {
    const origCreateStream = connection.createStream.bind(connection);
    connection.createStream = function createMonotonicStream(...args) {
      return patchMonotonicStreamReceipts(origCreateStream(...args));
    };
    connection.__everlinkStreamPatched = true;
  }

  if (limit <= 1) return connection;

  connection._everlinkPipelineConcurrency = limit;
  if (connection.looping && !connection._everlinkLoopActive) {
    connection.sending = false;
  }
  connection.startSendLoop = async function pipelinedStartSendLoop() {
    if (this._everlinkLoopActive) {
      this.sending = true;
      return;
    }
    if (this.looping) {
      this.sending = false;
      if (this._everlinkWaitingHandover) return;
      this._everlinkWaitingHandover = true;
      await new Promise((resolve) => this.once('_send_loop_finished', resolve));
      this._everlinkWaitingHandover = false;
      if (this._everlinkLoopActive) {
        this.sending = true;
        return;
      }
    }
    if (this.remoteState === 3) { // RemoteState.Closed
      this.safeEmit('_send_loop_finished');
      return;
    }
    if (!this._destinationAccount) {
      this.safeEmit('_send_loop_finished');
      return;
    }
    this._everlinkLoopActive = true;
    this.looping = true;
    this.sending = true;
    const inFlight = new Set();
    let loopError = null;
    try {
      while (this.sending || inFlight.size > 0) {
        if (!this.connected) {
          await this.setupExchangeRate();
          this.connected = true;
          continue;
        }

        // Fill the sliding window up to `limit` concurrent loadAndSendPacket() calls.
        // Each call yields on its initial setTimeout(resolve) before synchronously reserving
        // its hold via stream._holdOutgoing(), so waiting one tick between spawns ensures
        // atomic, non-overlapping chunk slicing across the window.
        while (this.sending && !loopError && inFlight.size < limit) {
          if (!connectionHasPendingWork(this)) {
            if (inFlight.size === 0) this.sending = false;
            break;
          }
          const p = Promise.resolve()
            .then(() => this.loadAndSendPacket())
            .catch((err) => { if (!loopError) loopError = err; })
            .finally(() => { inFlight.delete(p); });
          inFlight.add(p);
          if (inFlight.size < limit) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }

        if (inFlight.size > 0) {
          await Promise.race(inFlight);
          if (loopError) {
            await Promise.allSettled([...inFlight]);
            throw loopError;
          }
          // A rejected packet (e.g. T04/F08) cancels its hold and restores sendable balance.
          if (!this.closed && connectionHasPendingWork(this)) {
            this.sending = true;
          } else if (inFlight.size === 0) {
            this.sending = false;
          }
        } else {
          if (!this.closed && connectionHasPendingWork(this)) {
            this.sending = true;
          } else {
            this.sending = false;
          }
        }
      }
      this.looping = false;
      this._everlinkLoopActive = false;
    } catch (err) {
      this.looping = false;
      this._everlinkLoopActive = false;
      return this.destroy(err instanceof Error ? err : new Error(String(err)));
    }
    this.safeEmit('_send_loop_finished');
    if (this.streams && typeof this.streams.values === 'function') {
      for (const stream of this.streams.values()) {
        stream.emit('_send_loop_finished');
      }
    }
  };

  return connection;
}

// High-level helper: send `amount` over a pipelined ILP/STREAM connection with `concurrency`
// packets in flight per consensus round, returning totals + verified monotonic RFC-39 receipt.
async function sendStreamPipelined({
  plugin, destinationAccount, sharedSecret, amount, concurrency = 4,
  maximumPacketAmount = null, slippage = 0.02, getExpiry = null,
  connectionOpts = {}, closeConnection = true,
}) {
  if (!plugin) throw new Error('plugin is required');
  if (!destinationAccount) throw new Error('destinationAccount is required');
  if (!sharedSecret) throw new Error('sharedSecret is required');
  const totalBig = BigInt(String(amount));
  if (totalBig <= 0n) throw new Error('amount must be a positive integer string');

  const { createConnection } = require('ilp-protocol-stream');
  const limit = Math.max(1, Math.min(32, Number(concurrency) || 4));
  const secretBuf = Buffer.isBuffer(sharedSecret)
    ? sharedSecret
    : (sharedSecret instanceof Uint8Array
      ? Buffer.from(sharedSecret)
      : Buffer.from(String(sharedSecret), 'base64'));

  let effectiveMaxPacket = maximumPacketAmount !== null && maximumPacketAmount !== undefined
    ? String(maximumPacketAmount)
    : null;
  if (!effectiveMaxPacket && limit > 1 && totalBig >= BigInt(limit)) {
    effectiveMaxPacket = ((totalBig + BigInt(limit) - 1n) / BigInt(limit)).toString(10);
  }

  const conn = await createConnection({
    plugin,
    destinationAccount,
    sharedSecret: secretBuf,
    slippage,
    ...(effectiveMaxPacket ? { maximumPacketAmount: effectiveMaxPacket } : {}),
    ...(typeof getExpiry === 'function' ? { getExpiry } : {}),
    ...connectionOpts,
  });
  enableConnectionPipelining(conn, { concurrency: limit });

  const stream = conn.createStream();
  try {
    await stream.sendTotal(totalBig.toString(10));
    const result = {
      totalSent: stream.totalSent,
      totalDelivered: conn.totalDelivered,
      receipt: stream.receipt ? Buffer.from(stream.receipt) : null,
      concurrency: limit,
      maximumPacketAmount: effectiveMaxPacket,
    };
    if (closeConnection) {
      await conn.end();
    }
    return result;
  } catch (err) {
    if (closeConnection) {
      await conn.destroy().catch(() => {});
    }
    throw err;
  }
}

module.exports = {
  patchMonotonicStreamReceipts,
  enableConnectionPipelining,
  sendStreamPipelined,
};
