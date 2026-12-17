'use strict';

// Glue between a HotPocket contract context (real, or the in-process simulator — both
// expose the same shape as hotpocket-nodejs-contract) and the deterministic core.
//
// Order of a round:
//   1. read the agreed user inputs (users sorted by public key, inputs in submission order)
//   2. bridge.observe(): the cluster's agreed view of the Xahau ledger, if any this round
//   3. processRound(): pure state transition -> outputs + intents
//   4. bridge.submit(): multisign & submit the intents (everpocket votes on the result)
//   5. deliver outputs to connected users, persist state
//
// A `bridge` is { observe(ctx, state, { stateDir }) -> facts|null, submit(ctx, intents, { stateDir }) -> results, afterRound?(ctx, state) }.
//
// Diagnostics: with `diagFile` set (index.js points it outside the consensus state directory)
// every round appends its timings, facts summary, intents, results and errors to that per-node
// file, and the read request {"t":"diag"} returns it, optionally with connectivity probes
// ({"t":"diag","probe":true}). Per node, never part of consensus.

const fs = require('fs');
const dns = require('dns');
const net = require('net');
const path = require('path');
const { processRound, handleReadRequest } = require('./core/connector');
const stateStore = require('./core/state');

// A node that cannot reach the ledger must not hold up the round: observations and the Nomad
// housekeeping are abandoned after these limits (the core then sees no facts this round).
// Submissions are never abandoned mid-way by these timeouts (a payout that did go out must not be
// recorded as failed); the state is saved before they start, so a process that dies during them
// (index.js's watchdog, HotPocket's execution limit) leaves the planned payouts on record for the
// bridge to reconcile against the ledger by their memos.
const OBSERVE_TIMEOUT_MS = 35000;
// The housekeeping phase (everpocket's prune/grow: a node acquisition is a multisign election
// of its own) may take a while; lease renewals no longer run in it (they are intents, submitted
// with the rest and never cut off by this).
const AFTER_TIMEOUT_MS = 90000;
const DIAG_KEEP = 8;
const DIAG_EVENTS_DEFAULT = 60;
const DIAG_EVENTS_MAX = 2000;

function withTimeout(promise, ms, label) {
  let timer;
  const gate = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: abandoned after ${ms} ms`)), ms); });
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer));
}

// Append-only progress marks (one line each) so a hung round can be located from another
// process: {"t":"diag"} returns the tail of this file too.
// HotPocket runs read requests from a read-only view of the state, so the marks are written
// wherever they can be (next to the diag file, and /tmp as a fallback shared by every
// execution in the instance) and read back from all of those places.
function eventFiles(file) {
  const base = file.replace(/\.json$/, '') + '-events.log';
  return [base, path.join(require('os').tmpdir(), 'everlink-diag-events.log')];
}
// The events log is the node's history of record now (a renewal's whole story is in it), and
// it is append-only: past this size the current file becomes `.1` (one generation kept) so the
// disk is never the thing that kills a node. Checked every hundred marks, not every mark.
const DIAG_EVENTS_ROTATE_BYTES = 20 * 1024 * 1024;
let diagMarks = 0;
function diagMark(file, text) {
  if (!file) return;
  const line = `${new Date().toISOString()} pid ${process.pid} ${text}\n`;
  const rotate = (++diagMarks % 100) === 0;
  for (const f of eventFiles(file)) {
    try {
      if (rotate) { const st = fs.statSync(f); if (st.size > DIAG_EVENTS_ROTATE_BYTES) fs.renameSync(f, `${f}.1`); }
    } catch (e) { /* no file yet */ }
    try { fs.appendFileSync(f, line); } catch (e) { /* best effort */ }
  }
}
// The last `count` event lines, optionally only those containing one of the `filter` words
// ("|"-separated, case-insensitive, plain text — not a pattern, so a read request cannot make
// the node spin): {"t":"diag","events":500,"filter":"lease|nomad"} reads a day of housekeeping.
function diagEvents(file, count = DIAG_EVENTS_DEFAULT, filter = null) {
  const seen = new Set(); const out = [];
  const words = filter ? String(filter).slice(0, 200).toLowerCase().split('|').map((w) => w.trim()).filter(Boolean) : [];
  const wanted = (l) => !words.length || words.some((w) => l.toLowerCase().includes(w));
  for (const f of eventFiles(file).flatMap((x) => [`${x}.1`, x])) {
    try { for (const l of fs.readFileSync(f, 'utf8').trim().split('\n')) if (l && !seen.has(l) && wanted(l)) { seen.add(l); out.push(l); } } catch (e) { /* absent */ }
  }
  const n = Math.max(1, Math.min(DIAG_EVENTS_MAX, Number(count) || DIAG_EVENTS_DEFAULT));
  return out.sort().slice(-n);
}

function diagLoad(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { rounds: [] }; }
}
function diagSave(file, d) {
  try { fs.writeFileSync(file, JSON.stringify(d, null, 1)); } catch (e) { /* diagnostics are best effort */ }
}

async function collectInputs(ctx, bridge = null) {
  const users = ctx.users.list().slice().sort((a, b) => (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0));
  const inputs = [];
  for (const user of users) {
    for (const input of user.inputs || []) {
      const raw = await ctx.users.read(input);
      // Cluster-management messages (everpocket) share the user channel; let the bridge take them.
      if (bridge && bridge.consumeInput && await bridge.consumeInput(ctx, user, raw)) continue;
      inputs.push({ peer: user.publicKey, raw });
    }
  }
  return { users, inputs };
}

// Outbound connectivity as seen from this node (read requests only): name resolution and TCP
// reachability of the ledger, GitHub (evernode definitions) and the other cluster nodes' peer ports.
async function probeConnectivity(stateDir, targets = []) {
  const tcp = (host, port) => new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host, port });
    const done = (r) => { try { s.destroy(); } catch (e) { /* ignore */ } resolve(`${r} ${Date.now() - t0}ms`); };
    s.setTimeout(4000, () => done('timeout'));
    s.on('connect', () => done('open'));
    s.on('error', (e) => done(e.code || 'error'));
  });
  const list = [['xahau.network', 443], ['raw.githubusercontent.com', 443], ...targets];
  try {
    const cluster = JSON.parse(fs.readFileSync(path.join(stateDir, 'cluster.json'), 'utf8'));
    for (const n of cluster.nodes || []) if (n.domain && n.peerPort) list.push([n.domain, n.peerPort]);
  } catch (e) { /* no cluster.json (local run) */ }
  const out = {};
  await Promise.all(list.map(async ([host, port]) => {
    let ip = null;
    try { ip = (await dns.promises.lookup(host)).address; } catch (e) { ip = `dns ${e.code || e.message}`; }
    out[`${host}:${port}`] = `${ip} ${await tcp(host, port)}`;
  }));
  return out;
}

// Layer-by-layer connectivity to the ledger (read requests only): DNS, TCP, TLS, raw
// WebSocket, xrpl.js client, evernode XrplApi. Runs in a child process (this same bundle,
// started with EVERLINK_PROBE=layers) so that a step which blocks the event loop cannot take the
// read request down with it: each step prints its line as soon as it finishes and the child
// is killed after a wall-clock limit, whatever it is stuck in.
async function probeLayersInline(server, master) {
  const url = new URL(server);
  const host = url.hostname; const port = Number(url.port || 443);
  const t = () => Date.now();
  const step = async (name, fn, ms = 5000) => {
    const t0 = t();
    let line;
    try { const r = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]); line = `${name}: ${r} ${t() - t0}ms`; }
    catch (e) { line = `${name}: ERR ${e && (e.code || e.message || e)} ${t() - t0}ms`; }
    process.stdout.write(line + '\n');
  };
  process.stdout.write(`node ${process.version} pid ${process.pid} uid ${typeof process.getuid === 'function' ? process.getuid() : '?'} cwd ${process.cwd()}\n`);
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8').split('\n').filter((l) => /^(Seccomp|NoNewPrivs|CapEff|Threads|VmRSS|VmHWM):/.test(l)).join(', ');
    const limits = fs.readFileSync('/proc/self/limits', 'utf8').split('\n').filter((l) => /(open files|address space|cpu time|processes|Max resident)/i.test(l)).map((l) => l.replace(/\s+/g, ' ')).join('; ');
    const env = Object.keys(process.env).filter((k) => /proxy|NODE_|HOME|PATH|SSL|CERT/i.test(k)).map((k) => `${k}=${String(process.env[k]).slice(0, 60)}`).join(' ');
    process.stdout.write(`proc: ${status}\nlimits: ${limits}\nenv: ${env}\n`);
    process.stdout.write(`resolv: ${fs.readFileSync('/etc/resolv.conf', 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).join(' | ')}\n`);
  } catch (e) { process.stdout.write(`proc info: ${e.message}\n`); }
  await step('dns', async () => (await dns.promises.lookup(host)).address);
  await step('tcp', () => new Promise((res, rej) => { const s = net.connect({ host, port }); s.once('connect', () => { s.destroy(); res('open'); }); s.once('error', rej); }));
  await step('random', async () => { const c = require('crypto'); const t0 = t(); c.randomBytes(32); return `ok ${t() - t0}ms`; });
  await step('tls', () => new Promise((res, rej) => { const tls = require('tls'); const s = tls.connect({ host, port, servername: host }, () => { const ok = s.authorized; const err = s.authorizationError; s.destroy(); res(ok ? 'authorized' : `unauthorized ${err}`); }); s.once('error', rej); }));
  await step('ws', () => new Promise((res, rej) => { const WebSocket = require('ws'); const w = new WebSocket(server); w.once('open', () => { w.close(); res('open'); }); w.once('error', rej); }), 8000);
  await step('xrpl.Client', async () => { const xrpl = require('xrpl'); const c = new xrpl.Client(server, { connectionTimeout: 6000 }); await c.connect(); const r = await c.request({ command: 'server_state' }); await c.disconnect(); return `server_state ${r.result.state.server_state} ledger ${r.result.state.validated_ledger && r.result.state.validated_ledger.seq}`; }, 9000);
  await step('evernode.XrplApi', async () => { const evernode = require('evernode-js-client'); const api = new evernode.XrplApi(server, { autoReconnect: false }); await api.connect(); const acc = new evernode.XrplAccount(master, null, { xrplApi: api }); const info = await acc.getInfo(); await api.disconnect(); return `balance ${info.Balance} ledger ${api.ledgerIndex}`; }, 9000);
}

function probeLayers(server, master, entry = process.argv[1], limitMs = 45000) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    const out = []; let child;
    try {
      child = spawn(process.execPath, [entry], { env: { ...process.env, EVERLINK_PROBE: 'layers', EVERLINK_PROBE_SERVER: server, EVERLINK_PROBE_MASTER: master }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ error: `spawn: ${e.message}` }); return; }
    const timer = setTimeout(() => { out.push('KILLED after wall-clock limit'); try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } }, limitMs);
    child.stdout.on('data', (d) => out.push(...d.toString().split('\n').filter(Boolean)));
    child.stderr.on('data', (d) => out.push(...d.toString().split('\n').filter(Boolean).map((l) => `stderr: ${l}`)));
    child.on('error', (e) => { out.push(`child error: ${e.message}`); });
    child.on('exit', (code, signal) => { clearTimeout(timer); out.push(`child exit ${code} ${signal || ''}`); resolve(out); });
  });
}

function ensureClusterPeers(ctx, stateDir, { force = false } = {}) {
  if (!ctx || typeof ctx.updatePeers !== 'function') return Promise.resolve({ skipped: true, reason: 'no_updatePeers' });
  const clusterPath = path.join(stateDir, 'cluster.json');
  let cluster = null;
  try { cluster = JSON.parse(fs.readFileSync(clusterPath, 'utf8')); } catch (e) { return Promise.resolve({ skipped: true, reason: 'no_cluster_json' }); }
  const myPk = String(ctx.publicKey || '').trim().toLowerCase();
  const knownPeers = Array.from(new Set(
    (cluster.nodes || [])
      .filter((n) => n && n.domain && n.peerPort && String(n.pubkey || '').trim().toLowerCase() !== myPk)
      .map((n) => `${String(n.domain).trim()}:${Number(n.peerPort)}`),
  )).sort();
  if (!knownPeers.length) return Promise.resolve({ skipped: true, reason: 'no_peers' });
  const cachePath = path.join(stateDir, '..', 'everlink-peers-synced.json');
  if (!force) {
    try {
      const prev = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const prevPeers = Array.isArray(prev && prev.knownPeers) ? prev.knownPeers.slice().sort() : [];
      if (prev && prev.pubkey === myPk && prevPeers.length === knownPeers.length && prevPeers.every((p, i) => p === knownPeers[i])) {
        return Promise.resolve({ updated: false, alreadySynced: true, knownPeers });
      }
    } catch (e) { /* not cached yet */ }
  }
  return Promise.resolve(ctx.updatePeers(knownPeers, []))
    .then(() => {
      try { fs.writeFileSync(cachePath, JSON.stringify({ pubkey: myPk, knownPeers, at: new Date().toISOString() })); } catch (e) { /* best effort */ }
      return { updated: true, knownPeers };
    })
    .catch((e) => ({ updated: false, error: String(e && e.message ? e.message : e), knownPeers }));
}

function writePatchCfg(stateDir, { unl, threshold, roundtime }) {
  const patchPath = path.join(stateDir, '..', 'patch.cfg');
  if (!fs.existsSync(patchPath)) return false;
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(patchPath, 'utf8')) || {}; } catch (e) { existing = {}; }
  const sortedUnl = Array.from(new Set((unl || []).map((k) => String(k || '').trim().toLowerCase()).filter((k) => /^ed[0-9a-f]{64}$/.test(k)))).sort();
  if (!sortedUnl.length) return false;
  const nextPatch = {
    ...existing,
    unl: sortedUnl,
    consensus: {
      ...(existing.consensus || {}),
      mode: (existing.consensus && existing.consensus.mode) || 'public',
      roundtime: Number(roundtime || (existing.consensus && existing.consensus.roundtime) || 3000),
      stage_slice: Number((existing.consensus && existing.consensus.stage_slice) || 25),
      threshold: Number(threshold),
    },
  };
  fs.writeFileSync(patchPath, JSON.stringify(nextPatch, null, 2) + '\n');
  return true;
}

function isPatchBftLocked(stateDir, config) {
  const candidates = [path.join(stateDir, '..', 'patch.cfg'), path.join(stateDir, 'patch.cfg')];
  const patchPath = candidates.find((p) => fs.existsSync(p));
  if (!patchPath) return false;
  try {
    const patch = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
    const unlLen = Array.isArray(patch && patch.unl) ? patch.unl.length : 0;
    const thr = Number(patch && patch.consensus && patch.consensus.threshold);
    const minQ = Math.max(2, Number(config && config.minQuorum) || 2);
    return unlLen >= minQ && Number.isFinite(thr) && thr >= 66;
  } catch (e) {
    return false;
  }
}

function isUnlBootstrapPending(ctx, stateDir, state, config) {
  if (state && state.unlLadder) return true;
  const minQ = Number(config && config.minQuorum) || 0;
  if (minQ > 1 && ctx && ctx.unl && typeof ctx.unl.list === 'function') {
    const unlLen = (ctx.unl.list() || []).length;
    if (unlLen > 0 && unlLen < minQ) return true;
  }
  const patchPath = path.join(stateDir, '..', 'patch.cfg');
  if (minQ >= 5 && fs.existsSync(patchPath)) {
    try {
      const patch = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
      const unlLen = Array.isArray(patch && patch.unl) ? patch.unl.length : 0;
      const thr = Number(patch && patch.consensus && patch.consensus.threshold);
      if (unlLen < minQ || (Number.isFinite(thr) && thr > 0 && thr < 66)) return true;
    } catch (e) { /* ignore malformed patch.cfg */ }
  }
  return false;
}

async function runRound(ctx, { stateDir, config, bridge = null, logger = null, diagFile = null, timeouts = {} }) {
  const observeTimeout = timeouts.observe || OBSERVE_TIMEOUT_MS;
  const afterTimeout = timeouts.after || AFTER_TIMEOUT_MS;
  const log = (...a) => logger && logger(...a);
  const state = stateStore.load(stateDir);

  if (ctx.readonly) {
    // Read requests: answer from the current state, never mutate, never persist.
    for (const user of ctx.users.list()) {
      for (const input of user.inputs || []) {
        const raw = await ctx.users.read(input);
        let req = null;
        try { req = JSON.parse(raw.toString()); } catch (e) { req = null; }
        if (req && req.t === 'sync_peers') {
          const res = await ensureClusterPeers(ctx, stateDir, { force: true });
          await user.send(JSON.stringify({ t: 'sync_peers', ok: !res.error, pubkey: String(ctx.publicKey || '').toLowerCase(), ...res }));
          continue;
        }
        if (req && req.t === 'diag') {
          const d = diagFile ? diagLoad(diagFile) : { rounds: [] };
          d.now = new Date().toISOString();
          d.state = { rounds: state.rounds, lastLcl: state.lastLcl, peers: Object.keys(state.peers || {}).length, channels: Object.keys(state.channels || {}).length, payouts: Object.keys(state.payouts || {}).length, treasury: state.treasury, lastWill: state.lastWill || null, unlFused: !!state.unlFused };
          if (req.probe) d.probe = await probeConnectivity(stateDir);
          if (req.layers && bridge) d.layers = await probeLayers(bridge.rippleServer || 'wss://xahau.network', bridge.master).catch((e) => ({ error: String(e && e.message ? e.message : e) }));
          if (req.ledger && bridge && bridge.probeLedger) d.ledger = await bridge.probeLedger().catch((e) => ({ error: String(e && e.message ? e.message : e) }));
          if (diagFile) d.events = diagEvents(diagFile, req.events, req.filter);
          d.process = { node: process.version, pid: process.pid, rssMb: Math.round(process.memoryUsage().rss / 1048576), uptimeS: Math.round(process.uptime()), cwd: process.cwd(), uid: typeof process.getuid === 'function' ? process.getuid() : null };
          try { d.dirs = { state: fs.readdirSync(stateDir).slice(0, 40), parent: fs.readdirSync(path.join(stateDir, '..')).slice(0, 40), tmp: fs.readdirSync(require('os').tmpdir()).filter((f) => f.startsWith('nomad')) }; } catch (e) { d.dirs = { error: e.message }; }
          try { const patch = JSON.parse(fs.readFileSync(fs.existsSync(path.join(stateDir, '..', 'patch.cfg')) ? path.join(stateDir, '..', 'patch.cfg') : path.join(stateDir, 'patch.cfg'), 'utf8')); d.patch = { consensus: patch.consensus, round_limits: patch.round_limits, npl: patch.npl, unl: (patch.unl || []).length, version: patch.version }; } catch (e) { d.patch = null; }
          await user.send(JSON.stringify({ t: 'diag', ...d }));
          continue;
        }
        await user.send(handleReadRequest(state, config, user.publicKey, raw));
      }
    }
    return { state, outputs: [], intents: [] };
  }

  await ensureClusterPeers(ctx, stateDir).catch(() => {});

  const diag = { lcl: ctx.lclSeqNo, ts: ctx.timestamp, startedAt: new Date().toISOString(), phases: {}, errors: [] };
  const clock = () => Date.now();
  const mark = (text) => diagMark(diagFile, `lcl ${ctx.lclSeqNo} ${text}`);
  mark('round start');
  let t = clock();
  const { users, inputs: rawInputs } = await collectInputs(ctx, bridge);
  if (!state.unlFused && !state.unlLadder && isPatchBftLocked(stateDir, config)) {
    state.unlFused = true;
    state.unlFusedAtLcl = ctx.lclSeqNo;
    mark(`unlFused: permanently locked at lcl ${ctx.lclSeqNo}`);
  }
  const adminOutputs = [];
  const inputs = [];
  for (const inp of rawInputs) {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.isBuffer(inp.raw) ? inp.raw.toString('utf8') : String(inp.raw)); } catch (e) { parsed = null; }
    if (parsed && parsed.t === 'activate_unl') {
      const steward = config.stewardKey && String(config.stewardKey).toLowerCase();
      if (!steward || String(inp.peer || '').toLowerCase() !== steward) {
        adminOutputs.push({ peer: inp.peer, msg: JSON.stringify({ t: 'activate_unl', ok: false, error: 'only steward may activate UNL' }) });
        continue;
      }
      if (state.unlFused || (!state.unlLadder && isPatchBftLocked(stateDir, config))) {
        if (!state.unlFused) {
          state.unlFused = true;
          state.unlFusedAtLcl = ctx.lclSeqNo;
        }
        mark('activate_unl: rejected (UNL permanently fused after BFT lock)');
        adminOutputs.push({ peer: inp.peer, msg: JSON.stringify({ t: 'activate_unl', ok: false, fused: true, error: 'UNL is permanently fused after BFT lock' }) });
        continue;
      }
      const sortedUnl = Array.from(new Set((Array.isArray(parsed.unl) ? parsed.unl : []).map((k) => String(k || '').trim().toLowerCase()).filter((k) => /^ed[0-9a-f]{64}$/.test(k)))).sort();
      if (sortedUnl.length < 2) {
        adminOutputs.push({ peer: inp.peer, msg: JSON.stringify({ t: 'activate_unl', ok: false, error: 'unl must have >= 2 valid keys' }) });
        continue;
      }
      const tempThreshold = Math.max(10, Math.min(100, Number(parsed.tempThreshold || 20)));
      const midThreshold = Math.max(tempThreshold, Math.min(100, Number(parsed.midThreshold || 55)));
      const finalThreshold = Math.max(midThreshold, Math.min(100, Number(parsed.finalThreshold || 67)));
      const roundtime = Math.max(500, Number(parsed.roundtime || 3000));
      const midAtLcl = ctx.lclSeqNo + Math.max(2, Number(parsed.midAfterLedgers || 6));
      const finalAtLcl = ctx.lclSeqNo + Math.max(4, Number(parsed.finalizeAfterLedgers || 14));
      writePatchCfg(stateDir, { unl: sortedUnl, threshold: tempThreshold, roundtime });
      state.unlLadder = { unl: sortedUnl, roundtime, midThreshold, midAtLcl, midApplied: false, finalThreshold, finalAtLcl };
      mark(`activate_unl: unl=${sortedUnl.length} temp=${tempThreshold}% mid=${midThreshold}%@${midAtLcl} final=${finalThreshold}%@${finalAtLcl}`);
      adminOutputs.push({ peer: inp.peer, msg: JSON.stringify({ t: 'activate_unl', ok: true, unlSize: sortedUnl.length, tempThreshold, midThreshold, midAtLcl, finalThreshold, finalAtLcl }) });
      continue;
    }
    inputs.push(inp);
  }
  if (state.unlLadder) {
    const ld = state.unlLadder;
    if (!ld.midApplied && ctx.lclSeqNo >= ld.midAtLcl) {
      writePatchCfg(stateDir, { unl: ld.unl, threshold: ld.midThreshold, roundtime: ld.roundtime });
      ld.midApplied = true;
      mark(`unlLadder: stepped threshold -> ${ld.midThreshold}% at lcl ${ctx.lclSeqNo}`);
    }
    if (ctx.lclSeqNo >= ld.finalAtLcl) {
      writePatchCfg(stateDir, { unl: ld.unl, threshold: ld.finalThreshold, roundtime: ld.roundtime });
      mark(`unlLadder: finalized threshold -> ${ld.finalThreshold}% at lcl ${ctx.lclSeqNo}`);
      delete state.unlLadder;
      const minQ = Math.max(2, Number(config && config.minQuorum) || 2);
      if (ld.finalThreshold >= 66 && Array.isArray(ld.unl) && ld.unl.length >= minQ) {
        state.unlFused = true;
        state.unlFusedAtLcl = ctx.lclSeqNo;
        mark(`unlFused: permanently locked after UNL ladder finalization at lcl ${ctx.lclSeqNo}`);
      }
    }
  }
  mark(`inputs collected: ${inputs.length} from ${users.length} users`);
  const connected = new Set(users.map((u) => u.publicKey));
  diag.inputs = inputs.length; diag.connected = connected.size; diag.phases.inputs = clock() - t;

  const bootstrapPending = isUnlBootstrapPending(ctx, stateDir, state, config);
  let facts = null;
  if (bridge && !bootstrapPending) {
    t = clock();
    mark('observe start');
    try { facts = await withTimeout(bridge.observe(ctx, state, { stateDir }), observeTimeout, 'observe'); } catch (e) {
      const msg = String(e && e.message ? e.message : e); log('observe failed', msg); diag.errors.push(`observe: ${msg}`);
    }
    diag.phases.observe = clock() - t;
    diag.facts = facts ? { ledgerIndex: facts.ledgerIndex, masterBalance: facts.masterBalance, evrBalance: facts.evrBalance, channels: (facts.channels || []).length, validated: (facts.validatedTxs || []).length, failed: (facts.failedTxs || []).length, lease: facts.lease || null } : null;
  } else if (bridge && bootstrapPending) {
    mark('observe skipped: unl bootstrap pending');
  }

  mark(`observe done: ${facts ? 'facts' : 'no facts'}`);
  t = clock();
  const rc = processRound(state, config, {
    timestamp: ctx.timestamp, lclSeqNo: ctx.lclSeqNo, connected, inputs, facts,
  });
  diag.phases.core = clock() - t;
  mark(`core done: ${rc.intents.length} intents, ${rc.outputs.length} outputs`);
  diag.intents = rc.intents.map((i) => `${i.kind || i.tx.TransactionType}:${i.id}`);

  if (rc.intents.length && bridge) {
    // Persist before submitting: should this process die while the transactions are out, the
    // saved state still shows what was planned (balances debited, payouts "planned"), and the
    // next round reconciles it against the ledger instead of paying again. The submissions
    // themselves are never abandoned mid-way by a timeout here.
    stateStore.save(stateDir, state);
    mark('state saved before submit');
    t = clock();
    let results = [];
    try { results = await bridge.submit(ctx, rc.intents, { stateDir }); } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      log('submit failed', msg); diag.errors.push(`submit: ${msg}`);
      results = rc.intents.map((i) => ({ id: i.id, ok: false, error: msg }));
    }
    rc.applyIntentResults(results);
    // Saved again before the outputs go out: a payout by claim is settled by the signature that
    // is about to be handed to the peer, and must be on record before the peer can hold it.
    stateStore.save(stateDir, state);
    diag.phases.submit = clock() - t;
    diag.results = results;
    mark(`submit done: ${JSON.stringify(results)}`);
  }

  const allOutputs = adminOutputs.length ? adminOutputs.concat(rc.outputs) : rc.outputs;
  for (const { peer, msg } of allOutputs) {
    const user = ctx.users.find(peer);
    if (user) await user.send(msg); // disconnected peers simply miss the output
  }
  for (const line of rc.log) log(line);
  diag.outputs = allOutputs.length; diag.log = rc.log.slice(-5);

  stateStore.save(stateDir, state);
  mark('outputs sent, state saved');
  if (bridge && bridge.afterRound && !bootstrapPending) {
    t = clock();
    try { await withTimeout(bridge.afterRound(ctx, state, { stateDir }), afterTimeout, 'afterRound'); } catch (e) {
      const msg = String(e && e.message ? e.message : e); log('afterRound failed', msg); diag.errors.push(`afterRound: ${msg}`);
    }
    diag.phases.after = clock() - t;
  }
  diag.finishedAt = new Date().toISOString();
  diag.totalMs = Object.values(diag.phases).reduce((a, b) => a + b, 0);
  mark(`round done in ${diag.totalMs} ms${diag.errors.length ? ' errors: ' + diag.errors.join(' | ') : ''}`);
  if (diagFile) {
    const d = diagLoad(diagFile);
    d.rounds = (d.rounds || []).concat([diag]).slice(-DIAG_KEEP);
    d.last = diag;
    diagSave(diagFile, d);
  }
  return { state, outputs: allOutputs, intents: rc.intents };
}

module.exports = { runRound, collectInputs, probeConnectivity, probeLayers, probeLayersInline, diagMark, ensureClusterPeers, writePatchCfg, isPatchBftLocked, isUnlBootstrapPending };
