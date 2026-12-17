#!/usr/bin/env node
'use strict';

// Everlink 3-Cluster 5-of-7 FROST BFT Multi-Hop Xahau Mainnet Runner
//
// Orchestrates:
//   Alice (XAH) -> Cluster A (5-of-7) -> Cluster B (5-of-7) -> Cluster C (5-of-7) -> Bob (XAH)
// across 21 strictly distinct, inbound-verified Evernode Mainnet hosts funded from one staging wallet.
//
// Uses direct evernode.TenantClient provisioning + staged K_7 HotPocket UNL activation
// (1-node hpfs sync -> full K_7 updatePeers -> steward activate_unl 20% -> 55% -> 67% BFT lock),
// eliminating evdevkit's duplicate-host leasing, parallel-extend collisions, and UNL 1->7 deadlocks.
//
// Usage:
//   node deploy/testnet/multihop-mainnet.js --stage <init|watch-funding|fund|reset-leases|deploy|prove|all|status|sweep>

const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const BSON = require('bson');
const evernode = require('evernode-js-client');
const HotPocket = require('hotpocket-js-client');
const IlpPacket = require('ilp-packet');
const { createConnection, createServer } = require('ilp-protocol-stream');
const kp = require('ripple-keypairs');
const xrpl = require('xrpl');
const { HotPocketPlugin, hotPocketClientFactory, verifyStreamReceipt } = require('../../plugin/src');
const { operatorDomainOf, subnet24Of } = require('../../contract/src/adapters/xahau-bridge');
const { Tracer } = require('./trace-lib');
const L = require('./lib');

const ROOT = path.resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'out');
const CLUSTERS_DIR = path.join(HERE, 'clusters');
const DIST = path.join(ROOT, 'contract', 'dist');
const MANIFEST_PATH = path.join(HERE, 'multihop.mainnet.json');

const XAHAU_MAINNET = 'wss://xahau.network';
const EVR_ISSUER = 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8';
const SASHIMONO_IMAGE = 'evernode/sashimono:hp.latest-ubt.20.04-njs.20';
const CLUSTER_SIZE = 7;
const CLUSTER_QUORUM = 5;
const CLUSTER_THRESHOLD_PCT = 67; // ceil(0.67 * 7) = 5-of-7 strict BFT
const CLUSTER_ROUNDTIME_MS = 3000;
const LEASE_MOMENTS = 6;

const TARGETS = {
  clusters: {
    A: { xah: 7.8, evr: 0.12, maxClusterPeers: 1 },
    B: { xah: 9.5, evr: 0.12, maxClusterPeers: 2 },
    C: { xah: 8.5, evr: 0.12, maxClusterPeers: 1 },
  },
  peers: {
    alice: { xah: 3.4 },
    bob: { xah: 1.3 },
  },
};

const XAH = (drops) => `${(Number(drops) / 1e6).toFixed(6)} XAH`;
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (u) => Buffer.from(u).toString('hex');

// --- Zero-dependency deterministic ZIP builder (preserves Unix 0755 bits for Sashimono /usr/bin/unzip) ---
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZipBuffer(entries) {
  const sorted = (entries || [])
    .map((e) => ({
      name: String(e.name || '').replace(/^\/+/, '').replace(/\\/g, '/'),
      data: Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8'),
      mode: Number(e.mode ?? 0o644),
    }))
    .filter((e) => e.name.length > 0)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 6 });
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(uncompressed);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    const unixAttr = ((0o100000 | (entry.mode & 0o777)) << 16) >>> 0;
    cdh.writeUInt32LE(unixAttr, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function collectDirEntries(dirPath, prefix = '', exclude = new Set()) {
  const out = [];
  for (const name of fs.readdirSync(dirPath).sort()) {
    if (exclude.has(name)) continue;
    const full = path.join(dirPath, name);
    const st = fs.statSync(full);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (st.isDirectory()) out.push(...collectDirEntries(full, rel, exclude));
    else if (st.isFile()) out.push({ name: rel, data: fs.readFileSync(full), mode: st.mode & 0o777 || 0o644 });
  }
  return out;
}

function parseArgs(argv) {
  const opts = {
    stage: 'init',
    amount: '600000',
    moments: LEASE_MOMENTS,
    timeoutMin: 45,
    to: null,
    cluster: null,
    burnKeys: false,
    confirmIrreversible: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if ((a === '-s' || a === '--stage') && argv[i + 1]) opts.stage = argv[++i].toLowerCase();
    else if (a === '--amount' && argv[i + 1]) opts.amount = argv[++i];
    else if (a === '--moments' && argv[i + 1]) opts.moments = Number(argv[++i]);
    else if (a === '--timeout-min' && argv[i + 1]) opts.timeoutMin = Number(argv[++i]);
    else if (a === '--to' && argv[i + 1]) opts.to = argv[++i];
    else if (a === '--cluster' && argv[i + 1]) opts.cluster = argv[++i].toUpperCase();
    else if (a === '--burn-keys') opts.burnKeys = true;
    else if (a === '--confirm-irreversible') opts.confirmIrreversible = true;
    else if (!a.startsWith('-')) opts.stage = a.toLowerCase();
  }
  return opts;
}

function genXahauAccount() {
  const seed = kp.generateSeed({ algorithm: 'ecdsa-secp256k1' });
  const pair = kp.deriveKeypair(seed);
  return { address: kp.deriveAddress(pair.publicKey), seed };
}

function walletFromSeed(seed) {
  return xrpl.Wallet.fromSeed(seed, { algorithm: 'ecdsa-secp256k1' });
}

async function genHpKeypair() {
  const keys = await HotPocket.generateKeys();
  return { privateKey: hex(keys.privateKey), publicKey: hex(keys.publicKey) };
}

function saveManifest(m) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(m, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(MANIFEST_PATH, 0o600); } catch (e) { /* ignore */ }
}

async function loadOrCreateManifest() {
  if (fs.existsSync(MANIFEST_PATH)) {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  }
  const m = {
    network: 'mainnet',
    server: XAHAU_MAINNET,
    evrIssuer: EVR_ISSUER,
    createdAt: new Date().toISOString(),
    staging: genXahauAccount(),
    steward: await genHpKeypair(),
    clusters: {
      A: { ...genXahauAccount(), maxClusterPeers: TARGETS.clusters.A.maxClusterPeers },
      B: { ...genXahauAccount(), maxClusterPeers: TARGETS.clusters.B.maxClusterPeers },
      C: { ...genXahauAccount(), maxClusterPeers: TARGETS.clusters.C.maxClusterPeers },
    },
    peers: {
      alice: { ...genXahauAccount(), hp: await genHpKeypair() },
      bob: { ...genXahauAccount(), hp: await genHpKeypair() },
      relay: { hp: await genHpKeypair() },
    },
    txLog: [],
  };
  saveManifest(m);
  return m;
}

async function getXahBalance(client, address) {
  try {
    if (!client.isConnected()) await client.connect();
    const res = await client.request({ command: 'account_info', account: address, ledger_index: 'validated' });
    return Number(res.result.account_data.Balance) / 1e6;
  } catch (e) {
    return 0;
  }
}

async function getEvrLine(client, address) {
  try {
    if (!client.isConnected()) await client.connect();
    const res = await client.request({ command: 'account_lines', account: address, peer: EVR_ISSUER, ledger_index: 'validated' });
    const line = (res.result.lines || []).find((l) => l.currency === 'EVR' && l.account === EVR_ISSUER);
    return line ? { exists: true, balance: Number(line.balance || 0) } : { exists: false, balance: 0 };
  } catch (e) {
    return { exists: false, balance: 0 };
  }
}

async function submitXahau(client, wallet, tx) {
  if (!client.isConnected()) await client.connect();
  const prepared = await client.autofill(tx);
  const signed = wallet.sign(prepared);
  const res = await client.submitAndWait(signed.tx_blob);
  const code = res.result.meta && res.result.meta.TransactionResult;
  if (code !== 'tesSUCCESS') {
    throw new Error(`${tx.TransactionType} from ${wallet.classicAddress} failed: ${code}`);
  }
  return res.result;
}

async function ensureEvrTrustLine(client, acct, label, manifest) {
  const line = await getEvrLine(client, acct.address);
  if (line.exists) return null;
  const wallet = walletFromSeed(acct.seed);
  say(`setting EVR trustline on ${label} (${acct.address}) ...`);
  const res = await submitXahau(client, wallet, {
    TransactionType: 'TrustSet',
    Account: wallet.classicAddress,
    LimitAmount: { currency: 'EVR', issuer: EVR_ISSUER, value: '99999999999999' },
  });
  say(`  TrustSet ${label} confirmed: ${res.hash} (ledger ${res.ledger_index})`);
  manifest.txLog.push({ at: new Date().toISOString(), role: `trustline:${label}`, hash: res.hash, ledger: res.ledger_index });
  saveManifest(manifest);
  return res.hash;
}

async function sendXah(client, fromAcct, toAddress, amountXah, label, manifest) {
  const drops = String(Math.round(amountXah * 1e6));
  const wallet = walletFromSeed(fromAcct.seed);
  say(`sending ${amountXah.toFixed(6)} XAH -> ${label} (${toAddress}) ...`);
  const res = await submitXahau(client, wallet, {
    TransactionType: 'Payment',
    Account: wallet.classicAddress,
    Destination: toAddress,
    Amount: drops,
  });
  say(`  XAH Payment ${label} confirmed: ${res.hash} (ledger ${res.ledger_index})`);
  manifest.txLog.push({ at: new Date().toISOString(), role: `fund-xah:${label}`, to: toAddress, amountXah, hash: res.hash, ledger: res.ledger_index });
  saveManifest(manifest);
  return res.hash;
}

async function sendEvr(client, fromAcct, toAddress, amountEvr, label, manifest) {
  const val = Number(amountEvr.toFixed(6)).toString();
  const wallet = walletFromSeed(fromAcct.seed);
  say(`sending ${val} EVR -> ${label} (${toAddress}) ...`);
  const res = await submitXahau(client, wallet, {
    TransactionType: 'Payment',
    Account: wallet.classicAddress,
    Destination: toAddress,
    Amount: { currency: 'EVR', issuer: EVR_ISSUER, value: val },
  });
  say(`  EVR Payment ${label} confirmed: ${res.hash} (ledger ${res.ledger_index})`);
  manifest.txLog.push({ at: new Date().toISOString(), role: `fund-evr:${label}`, to: toAddress, amountEvr: Number(val), hash: res.hash, ledger: res.ledger_index });
  saveManifest(manifest);
  return res.hash;
}

function tcpProbe(host, port, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (r) => { try { s.destroy(); } catch (e) { /* ignore */ } resolve(r); };
    s.setTimeout(timeoutMs, () => done('timeout'));
    s.on('connect', () => done('open'));
    s.on('error', (e) => done(e.code === 'ECONNREFUSED' ? 'refused' : 'error'));
  });
}

async function checkHostPortsReachable(host, ports, { retries = 2, delayMs = 2000, timeoutMs = 5000 } = {}) {
  for (let a = 1; a <= retries; a++) {
    const res = await Promise.all(ports.map(async (p) => ({ port: Number(p), r: await tcpProbe(host, Number(p), timeoutMs) })));
    if (res.every((x) => x.r === 'open')) return { ok: true, res };
    if (a < retries) await sleep(delayMs);
    else return { ok: false, res };
  }
  return { ok: false, res: [] };
}

async function probeHost(domain) {
  if (!domain || /\s|\(/.test(domain)) return { open: 0, ip: null };
  let ip = null;
  try {
    ip = (await dns.lookup(domain, { family: 4 })).address;
  } catch (e) {
    return { open: 0, ip: null };
  }
  const ports = Array.from({ length: 40 }, (_, i) => 26201 + i);
  const res = await Promise.all(ports.map((p) => tcpProbe(domain, p)));
  return { open: res.filter((r) => r === 'open').length, ip };
}

async function discoverDiverseHostPools({ excludeAddresses = new Set(), poolCount = 3, perPool = 18, maxLeaseEvr = 0.015 } = {}) {
  await evernode.Defaults.useNetwork('mainnet');
  const api = new evernode.XrplApi(XAHAU_MAINNET, { autoReconnect: false });
  await api.connect();
  evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });
  const reg = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
  await reg.connect();

  try {
    const everyHost = await reg.getAllHostsFromLedger(false);
    const active = everyHost.filter((h) => h.active);
    const free = active
      .filter((h) => !excludeAddresses.has(h.address) && (h.maxInstances - h.activeInstances) > 0 && Number(h.leaseAmount) > 0 && Number(h.leaseAmount) <= maxLeaseEvr)
      .map((h) => ({
        address: h.address,
        country: h.countryCode || '--',
        version: h.version || '?',
        activeInstances: Number(h.activeInstances || 0),
        freeSlots: h.maxInstances - h.activeInstances,
        totalSlots: h.maxInstances,
        leaseEvr: Number(h.leaseAmount),
        reputation: Number(h.hostReputation || 0),
        ramMb: Number(h.ramMb || 0),
        cpuCores: Number(h.cpuCount || 0),
      }))
      .sort((a, b) => (b.activeInstances > 0 ? 1 : 0) - (a.activeInstances > 0 ? 1 : 0) || b.reputation - a.reputation || a.leaseEvr - b.leaseEvr || b.freeSlots - a.freeSlots);

    say(`Evernode Mainnet registry: ${everyHost.length} registered, ${active.length} active, ${free.length} with free slots (<= ${maxLeaseEvr} EVR/mo)`);

    const buckets = new Map();
    for (const h of free) {
      const sig = `${h.country}|${h.leaseEvr}|${h.ramMb}|${h.cpuCores}`;
      if (!buckets.has(sig)) buckets.set(sig, []);
      buckets.get(sig).push(h);
    }
    const bucketLists = [...buckets.values()].sort((a, b) =>
      (b[0].activeInstances > 0 ? 1 : 0) - (a[0].activeInstances > 0 ? 1 : 0)
      || a[0].leaseEvr - b[0].leaseEvr
      || b[0].reputation - a[0].reputation,
    );
    const interleaved = [];
    for (let pass = 0; interleaved.length < free.length; pass++) {
      let added = false;
      for (const list of bucketLists) {
        if (pass < list.length) { interleaved.push(list[pass]); added = true; }
      }
      if (!added) break;
    }

    const farmKey = (d) => {
      const op = operatorDomainOf(d);
      if (!op) return null;
      return op.replace(/\d+-\d+(?=\.)/, 'N').replace(/\d+(?=\.)/, 'N');
    };
    const wantDiverse = Math.max(90, poolCount * perPool * 2 + 24);
    const domainCounts = new Map();
    const diverseToProbe = [];
    const maxLookups = Math.min(interleaved.length, 360);
    say(`sampling diverse hosts across ${bucketLists.length} country/hardware/price buckets (target ${wantDiverse} unique-operator candidates) ...`);
    for (let i = 0; i < maxLookups && diverseToProbe.length < wantDiverse; i += 25) {
      const batch = interleaved.slice(i, i + 25);
      await Promise.all(batch.map(async (h) => {
        try { h.domain = await new evernode.XrplAccount(h.address, null, { xrplApi: api }).getDomain(); } catch (e) { h.domain = null; }
      }));
      for (const h of batch) {
        if (!h.domain || /\s|\(/.test(h.domain)) continue;
        if (/^(mu-th-ur\.redlava\.org|host2\.evrnode\.fun)$/i.test(String(h.domain).trim()) || /brittec|grosdarz\.fr/i.test(String(h.domain))) continue;
        const fk = farmKey(h.domain);
        if (!fk) continue;
        const cnt = domainCounts.get(fk) || 0;
        if (cnt >= Math.max(2, poolCount)) continue;
        domainCounts.set(fk, cnt + 1);
        diverseToProbe.push(h);
      }
    }

    say(`probing ${diverseToProbe.length} diverse-operator hosts for IPv4 + open HotPocket instance ports (26201-26240) ...`);
    for (let i = 0; i < diverseToProbe.length; i += 24) {
      await Promise.all(diverseToProbe.slice(i, i + 24).map(async (h) => {
        const r = await probeHost(h.domain);
        h.ip = r.ip;
        h.openPorts = r.open;
        h.operatorDomain = operatorDomainOf(h.domain);
        h.subnet24 = subnet24Of(r.ip);
      }));
    }

    const valid = diverseToProbe.filter((h) => h.ip && h.operatorDomain && h.subnet24);
    const reachable = valid.filter((h) => h.openPorts > 0);
    const dnsOnly = valid.filter((h) => h.openPorts === 0);
    say(`probed ${valid.length} DNS-valid hosts: ${reachable.length} verified TCP-reachable, ${dnsOnly.length} DNS-only`);

    const ordered = [
      ...reachable.sort((a, b) => a.leaseEvr - b.leaseEvr || b.reputation - a.reputation || b.openPorts - a.openPorts),
      ...dnsOnly.sort((a, b) => a.leaseEvr - b.leaseEvr || b.reputation - a.reputation),
    ];

    const pools = Array.from({ length: poolCount }, () => ({ hosts: [], domains: new Set(), subnets: new Set() }));
    const usedAddrs = new Set();

    for (const h of ordered) {
      if (usedAddrs.has(h.address)) continue;
      const candidates = pools
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => p.hosts.length < perPool && !p.domains.has(h.operatorDomain) && !p.subnets.has(h.subnet24))
        .sort((a, b) => a.p.hosts.length - b.p.hosts.length);
      if (candidates.length) {
        const { p } = candidates[0];
        p.hosts.push(h);
        p.domains.add(h.operatorDomain);
        p.subnets.add(h.subnet24);
        usedAddrs.add(h.address);
      }
      if (pools.every((p) => p.hosts.length >= perPool)) break;
    }

    const meta = {};
    for (const h of ordered) meta[h.address] = { domain: h.domain, ip: h.ip, country: h.country };
    return {
      pools: pools.map((p) => p.hosts),
      meta,
      stats: { registered: everyHost.length, active: active.length, freeCount: free.length, reachableCount: reachable.length },
    };
  } finally {
    await reg.disconnect().catch(() => {});
    await api.disconnect().catch(() => {});
  }
}

// --- Direct HotPocket & Sashimono Bootstrap Helpers ---

async function queryNodeStatus(node, timeoutMs = 8000) {
  HotPocket.setLogLevel(1);
  const keys = await HotPocket.generateKeys();
  const hpc = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], keys, {
    protocol: HotPocket.protocols.bson,
    connectionTimeoutMs: timeoutMs,
    ...(node.pubkey ? { trustedServerKeys: [node.pubkey] } : {}),
  });
  try {
    const ok = await Promise.race([hpc.connect(), sleep(timeoutMs).then(() => false)]);
    if (!ok) return null;
    const st = await Promise.race([hpc.getStatus(), sleep(timeoutMs).then(() => null)]);
    if (!st) return null;
    const peerList = Array.isArray(st.peers) ? st.peers.map((p) => String(p).trim()).filter(Boolean) : [];
    return {
      ledgerSeqNo: Number(st.ledgerSeqNo || 0),
      peerList,
      peersCount: peerList.length,
      unlCount: Array.isArray(st.currentUnl) ? st.currentUnl.length : 0,
      voteStatus: String(st.voteStatus || 'unknown'),
    };
  } catch (e) {
    return null;
  } finally {
    await hpc.close().catch(() => {});
  }
}

async function readContractJson(node, reqObj, timeoutMs = 7000) {
  HotPocket.setLogLevel(1);
  const keys = await HotPocket.generateKeys();
  const hpc = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], keys, {
    protocol: HotPocket.protocols.json,
    connectionTimeoutMs: timeoutMs,
  });
  try {
    const ok = await Promise.race([hpc.connect(), sleep(timeoutMs).then(() => false)]);
    if (!ok) return null;
    const raw = await Promise.race([
      hpc.submitContractReadRequest(JSON.stringify(reqObj)),
      sleep(timeoutMs).then(() => null),
    ]);
    if (!raw) return null;
    return typeof raw === 'object' && !Buffer.isBuffer(raw) ? raw : JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch (e) {
    return null;
  } finally {
    await hpc.close().catch(() => {});
  }
}

function peerListMatchesNode(peerList, target) {
  if (!Array.isArray(peerList) || !target) return false;
  const port = Number(target.peerPort);
  const wants = new Set([
    target.ip ? `${String(target.ip).toLowerCase()}:${port}` : '',
    target.domain ? `${String(target.domain).toLowerCase()}:${port}` : '',
  ].filter(Boolean));
  return peerList.some((p) => wants.has(String(p || '').trim().toLowerCase()));
}

function computeBidirectionalPeerDegrees(nodes, peerListsByIdx) {
  const epToIdx = new Map();
  nodes.forEach((n, idx) => {
    const p = Number(n.peerPort);
    if (n.ip && p) epToIdx.set(`${String(n.ip).toLowerCase()}:${p}`, idx);
    if (n.domain && p) epToIdx.set(`${String(n.domain).toLowerCase()}:${p}`, idx);
  });
  const edges = new Set();
  const adj = new Map(nodes.map((_, i) => [i, new Set()]));
  for (const [rawIdx, list] of Object.entries(peerListsByIdx)) {
    const idx = Number(rawIdx);
    for (const rawPeer of list || []) {
      const targetIdx = epToIdx.get(String(rawPeer || '').trim().toLowerCase());
      if (targetIdx === undefined || targetIdx === idx) continue;
      const a = Math.min(idx, targetIdx);
      const b = Math.max(idx, targetIdx);
      edges.add(`${a}-${b}`);
      adj.get(idx).add(targetIdx);
      adj.get(targetIdx).add(idx);
    }
  }
  const degrees = {};
  for (const [idx, s] of adj.entries()) degrees[idx] = s.size;
  return { edgeCount: edges.size, maxEdges: (nodes.length * (nodes.length - 1)) / 2, degrees };
}

async function uploadBootstrapZip({ node, ownerPrivateKeyHex, zipBuffer, expectPostExecFail = false, timeoutMs = 45000 }) {
  HotPocket.setLogLevel(1);
  const hpKeys = await HotPocket.generateKeys(ownerPrivateKeyHex);
  const hpc = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], hpKeys, {
    protocol: HotPocket.protocols.bson,
    connectionTimeoutMs: 15000,
    ...(node.contractId ? { contractId: node.contractId } : {}),
    ...(node.pubkey ? { trustedServerKeys: [node.pubkey] } : {}),
  });
  const connected = await hpc.connect();
  if (!connected) throw new Error(`Could not connect to bootstrap_contract on ${node.domain}:${node.userPort}`);

  try {
    return await new Promise(async (resolve, reject) => {
      let settled = false;
      let accepted = false;
      let postAcceptTimer = null;

      const cleanup = () => {
        clearTimeout(hardTimer);
        if (postAcceptTimer) clearTimeout(postAcceptTimer);
        if (hpc.removeListener) {
          hpc.removeListener(HotPocket.events.contractOutput, onOut);
          hpc.removeListener(HotPocket.events.unlChange, onUnlChange);
        }
      };
      const doneOk = (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } };
      const doneErr = (e) => { if (!settled) { settled = true; cleanup(); reject(e); } };
      const hardTimer = setTimeout(() => doneErr(new Error(`bootstrap upload timeout on ${node.domain}:${node.userPort}`)), timeoutMs);

      const onUnlChange = () => { if (accepted) doneOk({ status: 'ok', via: 'unlChange' }); };
      const onOut = (r) => {
        for (const rawOut of r.outputs || []) {
          try {
            const parsed = Buffer.isBuffer(rawOut) || rawOut instanceof Uint8Array ? BSON.deserialize(rawOut) : rawOut;
            if (parsed && parsed.type === 'uploadResult') {
              if (expectPostExecFail) {
                // install.sh exited 1 intentionally after moving ../<MASTER>.key
                doneOk(parsed);
                return;
              }
              if (parsed.status === 'ok') doneOk(parsed);
              else doneErr(new Error(`bootstrap upload failed on ${node.domain}: ${JSON.stringify(parsed)}`));
              return;
            }
          } catch (e) { /* ignore non-BSON */ }
        }
      };

      hpc.on(HotPocket.events.contractOutput, onOut);
      hpc.on(HotPocket.events.unlChange, onUnlChange);

      try {
        const payload = Buffer.from(BSON.serialize({ type: 'upload', content: new BSON.Binary(zipBuffer) }));
        const input = await hpc.submitContractInput(payload, null, 10, true);
        const st = await input.submissionStatus;
        if (!st || st.status !== 'accepted') {
          doneErr(new Error(`bootstrap upload rejected on ${node.domain}: ${JSON.stringify(st)}`));
          return;
        }
        accepted = true;
        postAcceptTimer = setTimeout(() => doneOk({ status: 'accepted_transitioning' }), 15000);
      } catch (e) {
        doneErr(e);
      }
    });
  } finally {
    await hpc.close().catch(() => {});
  }
}

async function safeExtendLease(tenant, hostAddress, extraMoments, leaseAmountEvr, tokenId) {
  const rawProduct = String(extraMoments * leaseAmountEvr);
  const hasDust = rawProduct.includes('e-') || (rawProduct.split('.')[1] || '').length > 10;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (!hasDust) {
        const res = await tenant.extendLease(hostAddress, extraMoments, tokenId);
        if (res && Number(res.expiryMoment) > 0) return res;
      }
      const exactAmount = Number((extraMoments * leaseAmountEvr).toFixed(8));
      const minLedger = tenant.xrplApi.ledgerIndex;
      const tx = await tenant.extendLeaseSubmit(hostAddress, exactAmount, tokenId);
      const res = await tenant.watchExtendResponse(tx, minLedger);
      if (!res || !(Number(res.expiryMoment) > 0)) throw new Error(`invalid extendLease response: ${JSON.stringify(res)}`);
      return res;
    } catch (e) {
      lastErr = e;
      const errStr = e && e.message ? e.message : JSON.stringify(e);
      say(`  [warn] extendLease attempt ${attempt}/3 failed on ${hostAddress}: ${errStr}`);
      if (/DisconnectedError|NotConnectedError|WebSocket/i.test(errStr)) {
        await tenant.xrplApi.connect().catch(() => {});
        await tenant.connect().catch(() => {});
      }
      if (attempt < 3) await sleep(4000);
    }
  }
  throw lastErr;
}

// --- Stages ---

async function stageInit(opts) {
  const m = await loadOrCreateManifest();
  const client = await L.connect(m.server);
  let xah = 0; let evr = { exists: false, balance: 0 };
  try {
    xah = await getXahBalance(client, m.staging.address);
    evr = await getEvrLine(client, m.staging.address);
    if (xah >= 2.0 && !evr.exists) {
      await ensureEvrTrustLine(client, m.staging, 'staging', m);
      evr = await getEvrLine(client, m.staging.address);
    }
  } finally {
    await client.disconnect().catch(() => {});
  }

  say('running live 21-host Evernode Mainnet diversity & reachability preflight ...');
  const disc = await discoverDiverseHostPools({ poolCount: 3, perPool: 12 });
  const labels = ['A', 'B', 'C'];
  let totalEstEvr = 0;
  const preflight = {
    at: new Date().toISOString(),
    stagingAddress: m.staging.address,
    stagingXah: xah,
    stagingEvr: evr.balance,
    stagingTrustLine: evr.exists,
    stats: disc.stats,
    clusters: {},
  };

  for (let i = 0; i < 3; i++) {
    const lbl = labels[i];
    const list = disc.pools[i];
    const top7 = list.slice(0, CLUSTER_SIZE);
    const est = top7.reduce((s, h) => s + h.leaseEvr, 0) * opts.moments;
    totalEstEvr += est;
    preflight.clusters[lbl] = {
      account: m.clusters[lbl].address,
      candidates: list.length,
      reachableInTop7: top7.filter((h) => h.openPorts > 0).length,
      uniqueDomains: new Set(list.map((h) => h.operatorDomain)).size,
      uniqueSubnets24: new Set(list.map((h) => h.subnet24)).size,
      estEvrForMoments: Number(est.toFixed(6)),
      top7: top7.map((h) => ({ address: h.address, domain: h.domain, ip: h.ip, country: h.country, leaseEvr: h.leaseEvr, rep: h.reputation, openPorts: h.openPorts })),
    };
  }
  preflight.totalEstEvr21Hosts = Number(totalEstEvr.toFixed(6));
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'multihop-preflight.json'), JSON.stringify(preflight, null, 2) + '\n');
  say(`Staging ${m.staging.address}: ${xah.toFixed(6)} XAH, ${evr.balance} EVR | est 21-host ${opts.moments}mo cost: ${totalEstEvr.toFixed(6)} EVR`);
}

async function computeEffectiveFunding(client, m) {
  const stXah = await getXahBalance(client, m.staging.address);
  const stEvr = await getEvrLine(client, m.staging.address);
  let xahShortfall = 0;
  let evrShortfall = 0;
  for (const lbl of ['A', 'B', 'C']) {
    const curX = await getXahBalance(client, m.clusters[lbl].address);
    const curE = (await getEvrLine(client, m.clusters[lbl].address)).balance;
    xahShortfall += Math.max(0, TARGETS.clusters[lbl].xah - curX);
    evrShortfall += Math.max(0, TARGETS.clusters[lbl].evr - curE);
  }
  for (const p of ['alice', 'bob']) {
    const curX = await getXahBalance(client, m.peers[p].address);
    xahShortfall += Math.max(0, TARGETS.peers[p].xah - curX);
  }
  const neededInStagingXah = xahShortfall > 0 ? xahShortfall + 1.35 : 0;
  const neededInStagingEvr = evrShortfall;
  return {
    stXah,
    stEvr,
    neededInStagingXah,
    neededInStagingEvr,
    ready: stXah + 0.01 >= neededInStagingXah && stEvr.balance + 0.0001 >= neededInStagingEvr && (xahShortfall === 0 || stXah >= 2),
  };
}

async function stageWatchFunding(opts) {
  const m = await loadOrCreateManifest();
  const client = await L.connect(m.server);
  const deadline = Date.now() + opts.timeoutMin * 60_000;
  say(`watching Xahau Mainnet staging address ${m.staging.address} (timeout ${opts.timeoutMin} min) ...`);
  let lastReport = '';
  try {
    while (Date.now() < deadline) {
      const f = await computeEffectiveFunding(client, m);
      if (f.stXah >= 2.0 && !f.stEvr.exists) {
        await ensureEvrTrustLine(client, m.staging, 'staging', m);
        say(`EVR TRUSTLINE READY on ${m.staging.address} — you can now send 0.5 EVR!`);
        continue;
      }
      const report = `staging=${f.stXah.toFixed(4)} XAH (need ${f.neededInStagingXah.toFixed(2)}), EVR=${f.stEvr.balance} (need ${f.neededInStagingEvr.toFixed(2)}), trustline=${f.stEvr.exists}`;
      if (report !== lastReport) { say(report); lastReport = report; }
      if (f.ready) { say(`FUNDING_READY: ${report}`); return; }
      await sleep(5000);
    }
    throw new Error(`Timed out after ${opts.timeoutMin} minutes waiting for funding on ${m.staging.address}`);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function stageFund() {
  const m = await loadOrCreateManifest();
  const client = await L.connect(m.server);
  try {
    const stXah = await getXahBalance(client, m.staging.address);
    if (stXah >= 2.0) await ensureEvrTrustLine(client, m.staging, 'staging', m);
    const f = await computeEffectiveFunding(client, m);
    if (!f.ready) {
      throw new Error(`Staging ${m.staging.address} has ${f.stXah.toFixed(4)} XAH (need ${f.neededInStagingXah.toFixed(2)}) and ${f.stEvr.balance} EVR (need ${f.neededInStagingEvr.toFixed(2)}).`);
    }
    for (const lbl of ['A', 'B', 'C']) {
      const acct = m.clusters[lbl];
      const cur = await getXahBalance(client, acct.address);
      const delta = TARGETS.clusters[lbl].xah - cur;
      if (delta > 0.05) await sendXah(client, m.staging, acct.address, Number(delta.toFixed(6)), `cluster${lbl}`, m);
      else say(`cluster${lbl} (${acct.address}) already has ${cur.toFixed(6)} XAH`);
    }
    for (const p of ['alice', 'bob']) {
      const acct = m.peers[p];
      const cur = await getXahBalance(client, acct.address);
      const delta = TARGETS.peers[p].xah - cur;
      if (delta > 0.05) await sendXah(client, m.staging, acct.address, Number(delta.toFixed(6)), p, m);
      else say(`${p} (${acct.address}) already has ${cur.toFixed(6)} XAH`);
    }
    for (const lbl of ['A', 'B', 'C']) {
      const acct = m.clusters[lbl];
      await ensureEvrTrustLine(client, acct, `cluster${lbl}`, m);
      const curE = (await getEvrLine(client, acct.address)).balance;
      const deltaE = TARGETS.clusters[lbl].evr - curE;
      if (deltaE > 0.005) await sendEvr(client, m.staging, acct.address, Number(deltaE.toFixed(6)), `cluster${lbl}`, m);
      else say(`cluster${lbl} (${acct.address}) already has ${curE} EVR`);
    }
    say('All 3 cluster accounts and Alice/Bob are funded and ready for deployment.');
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function stageResetLeases(opts = {}) {
  const m = await loadOrCreateManifest();
  const targets = opts && opts.cluster ? [opts.cluster] : ['A', 'B', 'C'];
  for (const lbl of targets) {
    if (!['A', 'B', 'C'].includes(lbl)) throw new Error(`Invalid --cluster ${lbl} (expected A, B, or C)`);
  }

  // Close open payment channels involving target clusters immediately via destination-side tfClose
  // and clear stale Xahau Domain fields so fresh deployments start cleanly.
  const xrplClient = await L.connect(m.server);
  try {
    const targetSet = new Set(targets);
    const accts = [
      { key: 'alice', cluster: null, acct: m.peers.alice },
      { key: 'A', cluster: 'A', acct: m.clusters.A },
      { key: 'B', cluster: 'B', acct: m.clusters.B },
      { key: 'C', cluster: 'C', acct: m.clusters.C },
    ];
    for (const src of accts) {
      for (const dst of accts) {
        if (src.key === dst.key) continue;
        if (!((src.cluster && targetSet.has(src.cluster)) || (dst.cluster && targetSet.has(dst.cluster)))) continue;
        const chans = await L.accountChannels(xrplClient, src.acct.address, dst.acct.address);
        for (const ch of chans) {
          say(`closing open channel ${src.key} -> ${dst.key} (${ch.channel_id.slice(0, 14)}..., ${XAH(ch.amount)}) via destination tfClose ...`);
          try {
            const cr = await submitXahau(xrplClient, walletFromSeed(dst.acct.seed), {
              TransactionType: 'PaymentChannelClaim',
              Account: dst.acct.address,
              Channel: ch.channel_id,
              Flags: 0x00020000,
            });
            say(`  closed ${ch.channel_id.slice(0, 14)}... (tx ${cr.hash})`);
          } catch (e) {
            say(`  [warn] close ${ch.channel_id.slice(0, 14)}...: ${e.message}`);
          }
          await sleep(1500);
        }
      }
    }
    for (const lbl of targets) {
      const acct = m.clusters[lbl];
      try {
        const ai = await xrplClient.request({ command: 'account_info', account: acct.address, ledger_index: 'validated' });
        if (ai.result && ai.result.account_data && ai.result.account_data.Domain) {
          say(`clearing stale Xahau Domain on Cluster ${lbl} (${acct.address}) ...`);
          const dr = await submitXahau(xrplClient, walletFromSeed(acct.seed), {
            TransactionType: 'AccountSet',
            Account: acct.address,
            Domain: '',
          });
          say(`  Domain cleared on Cluster ${lbl} (tx ${dr.hash})`);
        }
      } catch (e) {
        say(`  [warn] clear Domain on Cluster ${lbl}: ${e.message}`);
      }
    }
    if (targets.length === 3) {
      const aliceXah = await getXahBalance(xrplClient, m.peers.alice.address);
      const bXah = await getXahBalance(xrplClient, m.clusters.B.address);
      if (aliceXah < 3.05 && bXah > 8.6) {
        const topUp = Number(Math.min(3.10 - aliceXah, bXah - 8.2).toFixed(6));
        if (topUp > 0.05) {
          say(`rebalancing Alice (${aliceXah.toFixed(6)} XAH) +${topUp} XAH from Cluster B (${bXah.toFixed(6)} XAH) ...`);
          await sendXah(xrplClient, m.clusters.B, m.peers.alice.address, topUp, 'rebalance:alice', m);
        }
      }
    }
  } finally {
    await xrplClient.disconnect().catch(() => {});
  }

  await evernode.Defaults.useNetwork('mainnet');
  const api = new evernode.XrplApi(XAHAU_MAINNET, { autoReconnect: true });
  await api.connect();
  evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });

  try {
    for (const lbl of targets) {
      const acct = m.clusters[lbl];
      say(`\n=== Reclaiming leases on Cluster ${lbl} (${acct.address}) ===`);
      const tenant = new evernode.TenantClient(acct.address, acct.seed, { xrplApi: api });
      await tenant.connect();
      try {
        const tokens = (await tenant.xrplAcc.getURITokens()) || [];
        say(`  found ${tokens.length} URIToken lease(s) on Cluster ${lbl}`);
        for (const tok of tokens) {
          const id = tok.index;
          try {
            say(`  terminating lease ${id.slice(0, 16)}...`);
            await tenant.terminateLease(id);
            say(`    terminated ${id.slice(0, 16)}...`);
          } catch (e) {
            say(`    [warn] terminateLease ${id.slice(0, 16)}...: ${e.message || JSON.stringify(e)}`);
          }
          await sleep(2500);
        }
        const info = await tenant.xrplAcc.getInfo();
        say(`  Cluster ${lbl} post-cleanup: ${(Number(info.Balance) / 1e6).toFixed(6)} XAH, OwnerCount=${info.OwnerCount}`);
      } finally {
        await tenant.disconnect().catch(() => {});
      }
      const saved = path.join(CLUSTERS_DIR, `cluster${lbl}`, 'cluster.json');
      if (fs.existsSync(saved)) {
        fs.rmSync(saved, { force: true });
        say(`  removed stale ${saved}`);
      }
    }
  } finally {
    await api.disconnect().catch(() => {});
  }
  say('Lease, channel, and Domain cleanup complete — XAH reserves restored.');
}

function buildClusterConfig({ clusterAcct, maxClusterPeers, stewardPub, hosts, hostMetadata }) {
  const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'everlink.config.testnet.json'), 'utf8'));
  cfg.connector.ilpAddress = 'g.everlink';
  cfg.connector.masterAddress = clusterAcct.address;
  cfg.connector.evrIssuer = EVR_ISSUER;
  cfg.connector.stewardKey = stewardPub.toLowerCase();
  cfg.connector.predecessorAddress = null;
  cfg.connector.minQuorum = CLUSTER_QUORUM;
  cfg.connector.enforceQuorumTrust = true;
  cfg.connector.maxClusterPeers = maxClusterPeers;
  cfg.connector.maxRouteHops = 4;
  cfg.connector.reserveDrops = '5000000';
  cfg.connector.evrReserve = '0.01';
  cfg.connector.evrTopUpXahDrops = '1000000';
  cfg.connector.evrTopUpMinEvr = '1';
  cfg.connector.lpMaxPoolDrops = '20000000';
  cfg.connector.outChannelDrops = '1500000';
  cfg.connector.maxOutChannels = 4;
  cfg.connector.neighbourBalanceCapDrops = '250000';
  cfg.connector.payoutThresholdDrops = '500000';
  cfg.connector.minExpiryWindowMs = 8000;
  cfg.connector.clusterHopWindowMs = 12000;
  cfg.connector.maxHoldMs = 300000;
  cfg.xahau.enabled = true;
  cfg.xahau.network = 'mainnet';
  cfg.xahau.rippleServer = XAHAU_MAINNET;
  cfg.xahau.factsEvery = 3;
  cfg.nomad.targetNodeCount = CLUSTER_SIZE;
  cfg.nomad.preferredHosts = hosts;
  cfg.nomad.hostMetadata = hostMetadata;
  return cfg;
}

async function recoverLiveClusterNodesFromLedger({ lbl, acct, m }) {
  await evernode.Defaults.useNetwork('mainnet');
  const api = new evernode.XrplApi(XAHAU_MAINNET, { autoReconnect: false });
  await api.connect();
  evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });
  const tenant = new evernode.TenantClient(acct.address, acct.seed, { xrplApi: api });
  try {
    await tenant.connect();
    const toks = (await tenant.xrplAcc.getURITokens()) || [];
    if (toks.length !== CLUSTER_SIZE) return null;
    const active = new Set(toks.map((t) => t.index));
    const txs = (await tenant.xrplAcc.getAccountTrx(27890000)) || [];
    const byName = new Map();
    for (const t of txs) {
      const txObj = Object.assign({}, t.tx || t.tx_json || {});
      txObj.Memos = evernode.TransactionHelper.deserializeMemos(txObj.Memos);
      txObj.HookParameters = evernode.TransactionHelper.deserializeHookParams(txObj.HookParameters);
      const res = await tenant.extractEvernodeEvent(txObj).catch(() => null);
      if (res && res.name === evernode.TenantEvents.AcquireSuccess) {
        const inst = res.data && res.data.payload && res.data.payload.content;
        if (inst && active.has(inst.name) && !byName.has(inst.name)) {
          byName.set(inst.name, { ledger: Number(txObj.ledger_index || t.ledger_index || 0), host: txObj.Account, inst });
        }
      }
    }
    const found = Array.from(byName.values()).sort((a, b) => a.ledger - b.ledger);
    if (found.length !== CLUSTER_SIZE) return null;
    const latestSl = [...(m.txLog || [])].reverse().find((e) => e.role === `signerlist:cluster${lbl}`);
    const nodes = [];
    for (let idx = 0; idx < found.length; idx++) {
      const f = found[idx];
      const inst = f.inst;
      const ip = inst.outbound_ip || (await dns.lookup(inst.domain).then((r) => r.address).catch(() => null));
      nodes.push({
        contractId: inst.contract_id,
        status: 'Acquired',
        host: f.host,
        domain: inst.domain,
        ip,
        name: inst.name,
        peerPort: Number(inst.peer_port),
        pubkey: inst.pubkey,
        userPort: Number(inst.user_port),
        isUnl: true,
        isQuorum: true,
        lifeMoments: LEASE_MOMENTS,
        maxLifeMoments: 0,
        targetLifeMoments: LEASE_MOMENTS,
        createdOnTimestamp: Number(inst.created_timestamp || Date.now()),
        owner: m.steward.publicKey,
        signerAddress: latestSl && latestSl.signers ? latestSl.signers[idx] : null,
      });
    }
    return nodes;
  } finally {
    await tenant.disconnect().catch(() => {});
    await api.disconnect().catch(() => {});
  }
}

async function submitActivateUnl({ targetNode, stewardKeys, unl, tempThreshold, midThreshold, midAfterLedgers, finalThreshold, finalizeAfterLedgers, roundtime }) {
  const actClient = await HotPocket.createClient([`wss://${targetNode.domain}:${targetNode.userPort}`], stewardKeys, {
    protocol: HotPocket.protocols.json,
    connectionTimeoutMs: 12000,
  });
  try {
    if (!(await actClient.connect())) throw new Error(`steward could not connect to ${targetNode.domain}:${targetNode.userPort}`);
    const req = JSON.stringify({
      t: 'activate_unl',
      unl,
      tempThreshold,
      midThreshold,
      midAfterLedgers,
      finalThreshold,
      finalizeAfterLedgers,
      roundtime,
    });
    return await new Promise(async (resolve, reject) => {
      let done = false;
      const fin = (err, v) => { if (!done) { done = true; clearTimeout(t); err ? reject(err) : resolve(v); } };
      const t = setTimeout(() => fin(null, { via: 'timeout_after_accept' }), 20000);
      actClient.on(HotPocket.events.contractOutput, (r) => {
        for (const o of r.outputs || []) {
          try {
            const p = typeof o === 'string' ? JSON.parse(o) : o;
            if (p && p.t === 'activate_unl') return fin(p.ok ? null : new Error(p.error || 'activate_unl failed'), p);
          } catch (e) { /* ignore */ }
        }
      });
      actClient.on(HotPocket.events.unlChange, () => fin(null, { ok: true, via: 'unlChange' }));
      try {
        const inp = await actClient.submitContractInput(req, null, 10, true);
        const st = await inp.submissionStatus;
        if (!st || st.status !== 'accepted') fin(new Error(`activate_unl rejected: ${JSON.stringify(st)}`));
      } catch (e) { fin(e); }
    });
  } finally {
    await actClient.close().catch(() => {});
  }
}

async function finalizeClusterBftConsensus({ lbl, acct, m, nodes, savedClusterJson, clusterJsonObj }) {
  for (const n of nodes) {
    if (!n.ip && n.domain) {
      n.ip = await dns.lookup(n.domain).then((r) => r.address).catch(() => null);
    }
  }

  // Verify ../<MASTER_ADDRESS>.key persisted outside /state on Primary (plan re-plan guard!)
  const diag0 = await readContractJson(nodes[0], { t: 'diag' }, 8000);
  const parentFiles = (diag0 && diag0.dirs && diag0.dirs.parent) || [];
  const hasKeyFile = parentFiles.includes(`${acct.address}.key`);
  say(`  [Signer Key Audit] Primary dirs.parent contains ${acct.address}.key: ${hasKeyFile} (parent=${JSON.stringify(parentFiles)})`);
  if (!hasKeyFile) {
    throw new Error(`SIGNER_KEY_MISSING_ON_EXIT1: ${acct.address}.key not found in dirs.parent on Primary ${nodes[0].domain}`);
  }

  // 2e-Phase A.5: Trigger full K_7 updatePeers on all 7 nodes and verify bidirectional degree >= 5
  say(`  [Phase A.5] syncing full K_7 HotPocket P2P peer mesh across all 7 nodes ...`);
  await Promise.all(nodes.map((n) => readContractJson(n, { t: 'sync_peers' }, 6000)));
  const meshEnd = Date.now() + 60000;
  let meshOk = false;
  let lastSync = Date.now();
  while (Date.now() < meshEnd) {
    await sleep(4000);
    const sts = await Promise.all(nodes.map((n) => queryNodeStatus(n, 6000)));
    const lists = Object.fromEntries(sts.map((s, i) => [i, (s && s.peerList) || []]));
    const g = computeBidirectionalPeerDegrees(nodes, lists);
    say(`    [phase-A.5] edges=${g.edgeCount}/${g.maxEdges} | ` + nodes.map((_, i) => `n${i}:deg=${g.degrees[i] || 0}/6(out=${(lists[i] || []).length})`).join(' '));
    const minDeg = Math.min(...Object.values(g.degrees));
    if (minDeg >= 5 || g.edgeCount >= 19) {
      meshOk = true;
      break;
    }
    if (Date.now() - lastSync >= 12000) {
      lastSync = Date.now();
      await Promise.all(nodes.map((n) => readContractJson(n, { t: 'sync_peers' }, 6000)));
    }
  }
  if (!meshOk) say(`  [warn] K_7 mesh below minDeg=5 after 60s; proceeding to staged UNL ladder (20% -> 55% -> 67%).`);

  // 2e-Phase B: Steward submits activate_unl (1 -> 7, tempThreshold 20% -> mid 55% @ +5 -> final 67% @ +11)
  const sortedUnl = nodes.map((n) => n.pubkey).sort();
  const stewardKeys = await HotPocket.generateKeys(m.steward.privateKey);
  const sts0 = await queryNodeStatus(nodes[0], 6000);
  const d0Pre = await readContractJson(nodes[0], { t: 'diag' }, 6000);
  const alreadyAtUnl7 = sts0 && sts0.unlCount === CLUSTER_SIZE;
  const alreadyAtFinal = alreadyAtUnl7 && d0Pre && d0Pre.patch && d0Pre.patch.consensus && Number(d0Pre.patch.consensus.threshold) === CLUSTER_THRESHOLD_PCT;
  if (!alreadyAtUnl7) {
    // Wait for all 7 nodes to sit inside the same 100-ledger hpfs shard with Primary in [12..82]
    // so UNL 1->7 and its +11 ledger ladder never straddle a % 100 === 0 hpfs shard boundary!
    const shardWaitEnd = Date.now() + 130000;
    while (Date.now() < shardWaitEnd) {
      const preSts = await Promise.all(nodes.map((n) => queryNodeStatus(n, 6000)));
      const s0 = preSts[0];
      const mod100 = s0 ? (s0.ledgerSeqNo % 100) : -1;
      const shard0 = s0 ? Math.floor(s0.ledgerSeqNo / 100) : -1;
      const sameShardCount = preSts.slice(1).filter((s) => s && Math.floor(s.ledgerSeqNo / 100) === shard0 && Math.abs(s.ledgerSeqNo - s0.ledgerSeqNo) <= 10).length;
      const sameShard = s0 && mod100 >= 12 && mod100 <= 82 && sameShardCount >= CLUSTER_QUORUM;
      if (sameShard) break;
      say(`    [pre-phase-B shard guard] waiting for safe shard window [12..82] & follower shard alignment (` + preSts.map((s, i) => s ? `n${i}:#${s.ledgerSeqNo}` : `n${i}:err`).join(' ') + `) ...`);
      await sleep(4000);
    }
    say(`  [Phase B] steward activating UNL 1 -> 7 (20% -> 55% @ +5 -> 67% [5-of-7 BFT] @ +11) ...`);
    const actRes = await submitActivateUnl({
      targetNode: nodes[0],
      stewardKeys,
      unl: sortedUnl,
      tempThreshold: 20,
      midThreshold: 55,
      midAfterLedgers: 5,
      finalThreshold: CLUSTER_THRESHOLD_PCT,
      finalizeAfterLedgers: 11,
      roundtime: CLUSTER_ROUNDTIME_MS,
    });
    say(`    Phase B activate_unl result: ${JSON.stringify(actRes)}`);
  } else if (!alreadyAtFinal) {
    say(`  [Phase B] Primary already at UNL=${CLUSTER_SIZE} with threshold=${d0Pre && d0Pre.patch && d0Pre.patch.consensus ? d0Pre.patch.consensus.threshold : '?'}% — stepping threshold in Phase C.`);
  } else {
    say(`  [Phase B] Primary already at UNL=${CLUSTER_SIZE}, threshold=${CLUSTER_THRESHOLD_PCT}% — skipping activate_unl.`);
  }

  // 2e-Phase C: Wait for all 7 nodes to converge at UNL=7, voteStatus=synced, threshold=67%, advancing rounds.
  // Once >=5/7 nodes are synced at UNL=7, if threshold is still < 67% (e.g. because n1..n6 outvoted n0's
  // UNL=1 connector-state.json during the 1->7 handover), re-submit activate_unl now that all 7 nodes are
  // in UNL=7 consensus so every node applies 55% -> 67% deterministically together.
  say(`  [Phase C] waiting for Cluster ${lbl} to lock UNL=7, threshold=67% (5-of-7 BFT), voteStatus=synced ...`);
  const phaseCEnd = Date.now() + 180000;
  let prevRound = null;
  let locked = false;
  let consensusStepSent = false;
  let consensusStepAt = 0;
  while (Date.now() < phaseCEnd) {
    await sleep(6000);
    let [sts, infos, d0] = await Promise.all([
      Promise.all(nodes.map((n) => queryNodeStatus(n, 6000))),
      Promise.all(nodes.map((n) => readContractJson(n, { t: 'info' }, 6000))),
      readContractJson(nodes[0], { t: 'diag' }, 6000),
    ]);
    if (!d0 && nodes[1]) d0 = await readContractJson(nodes[1], { t: 'diag' }, 6000);
    const patchThr = d0 && d0.patch && d0.patch.consensus ? d0.patch.consensus.threshold : '?';
    const syncedCount = sts.filter((s) => s && s.unlCount === CLUSTER_SIZE && s.voteStatus === 'synced').length;
    const maxR = Math.max(...infos.map((inf) => (inf && Number(inf.rounds)) || 0));
    say(`    [phase-C] synced=${syncedCount}/7 patchThr=${patchThr}% maxRound=${maxR} | ` + sts.map((s, i) => s ? `n${i}:#${s.ledgerSeqNo}(u=${s.unlCount},${s.voteStatus})` : `n${i}:err`).join(' '));
    // Trigger consensus activate_unl strictly while patchThr < 50% (never re-trigger once already stepping at 55%!).
    if (syncedCount >= CLUSTER_QUORUM && Number(patchThr) < 50 && (!consensusStepSent || Date.now() - consensusStepAt > 45000)) {
      const targetIdx = (sts[0] && sts[0].unlCount === CLUSTER_SIZE && sts[0].voteStatus === 'synced')
        ? 0
        : sts.findIndex((s) => s && s.unlCount === CLUSTER_SIZE && s.voteStatus === 'synced');
      if (targetIdx >= 0) {
        consensusStepSent = true;
        consensusStepAt = Date.now();
        say(`    [phase-C] UNL=7 synced (${syncedCount}/7) at ${patchThr}% — submitting consensus activate_unl (55% -> ${CLUSTER_THRESHOLD_PCT}% @ +5) via n${targetIdx} (${nodes[targetIdx].domain}) ...`);
        try {
          const stepRes = await submitActivateUnl({
            targetNode: nodes[targetIdx],
            stewardKeys,
            unl: sortedUnl,
            tempThreshold: 55,
            midThreshold: CLUSTER_THRESHOLD_PCT,
            midAfterLedgers: 3,
            finalThreshold: CLUSTER_THRESHOLD_PCT,
            finalizeAfterLedgers: 5,
            roundtime: CLUSTER_ROUNDTIME_MS,
          });
          say(`    [phase-C] consensus activate_unl result: ${JSON.stringify(stepRes)}`);
        } catch (e) {
          say(`    [phase-C] [warn] consensus activate_unl via n${targetIdx} failed: ${e.message}`);
        }
      }
    }
    if (syncedCount >= CLUSTER_QUORUM && Number(patchThr) === CLUSTER_THRESHOLD_PCT && prevRound !== null && maxR > prevRound) {
      locked = true;
      break;
    }
    if (syncedCount >= CLUSTER_QUORUM && Number(patchThr) === CLUSTER_THRESHOLD_PCT) prevRound = maxR;
  }
  if (!locked) {
    throw new Error(`Cluster ${lbl} failed to lock 5-of-7 BFT consensus (UNL=7, threshold=67%, synced & advancing) within 180s.`);
  }

  fs.writeFileSync(savedClusterJson, JSON.stringify(clusterJsonObj, null, 2) + '\n');
  say(`Cluster ${lbl} LIVE & LOCKED at 5-of-7 BFT across 7 distinct Evernode Mainnet hosts! Saved ${savedClusterJson}`);
  return clusterJsonObj;
}

async function uploadBundleAndFinalizeCluster({ lbl, acct, m, nodes, savedClusterJson }) {
  for (const n of nodes) {
    if (!n.ip && n.domain) n.ip = await dns.lookup(n.domain).then((r) => r.address).catch(() => null);
  }

  // Build atomic cluster bundle.zip keeping contract.unl = [nodes[0].pubkey] during hpfs /state sync!
  const cleanNodes = nodes.map(({ contractId, status, host, domain, name, peerPort, pubkey, userPort, isUnl, isQuorum, lifeMoments, maxLifeMoments, targetLifeMoments, createdOnTimestamp, owner, signerAddress }) => ({
    contractId, status, host, domain, name, peerPort, pubkey, userPort, isUnl, isQuorum, lifeMoments, maxLifeMoments, targetLifeMoments, createdOnTimestamp, owner, signerAddress,
  }));
  const clusterJsonObj = { initialized: true, nodes: cleanNodes, pendingNodes: [] };
  fs.writeFileSync(savedClusterJson, JSON.stringify(clusterJsonObj, null, 2) + '\n');
  const clusterMeta = {};
  for (const n of nodes) {
    clusterMeta[n.host] = { domain: n.domain, ip: n.ip, ...(n.country ? { country: n.country } : {}) };
  }

  const cfg = buildClusterConfig({
    clusterAcct: acct,
    maxClusterPeers: TARGETS.clusters[lbl].maxClusterPeers,
    stewardPub: m.steward.publicKey,
    hosts: nodes.map((n) => n.host),
    hostMetadata: clusterMeta,
  });

  const hpCfgOverride = {
    contract: {
      bin_path: '/usr/bin/node',
      bin_args: 'index.js',
      unl: [nodes[0].pubkey],
      max_input_ledger_offset: 10,
      consensus: { mode: 'public', roundtime: CLUSTER_ROUNDTIME_MS, stage_slice: 25, threshold: CLUSTER_THRESHOLD_PCT },
      npl: { mode: 'private' },
      round_limits: { user_input_bytes: 4194304, user_output_bytes: 4194304, npl_output_bytes: 4194304 },
    },
    mesh: {
      known_peers: nodes.slice(1).map((n) => `${n.domain}:${n.peerPort}`),
      msg_forwarding: true,
      peer_discovery: { enabled: false },
    },
  };

  const distEntries = collectDirEntries(DIST, '', new Set(['hp.cfg.override', 'everlink.config.json', 'cluster.json', 'multisig']));
  const bundleZip = buildZipBuffer([
    ...distEntries,
    { name: 'hp.cfg.override', data: JSON.stringify(hpCfgOverride, null, 2) + '\n', mode: 0o644 },
    { name: 'everlink.config.json', data: JSON.stringify(cfg, null, 2) + '\n', mode: 0o644 },
    { name: 'cluster.json', data: JSON.stringify(clusterJsonObj, null, 2) + '\n', mode: 0o644 },
    { name: 'multisig', data: 'MULTISIG', mode: 0o644 },
  ]);

  say(`  uploading atomic Everlink bundle.zip (${(bundleZip.length / 1024).toFixed(0)} KB, UNL=[primary]) to Primary ${nodes[0].domain}:${nodes[0].userPort} ...`);
  let uploaded = false;
  for (let attempt = 1; attempt <= 3 && !uploaded; attempt++) {
    try {
      const ur = await uploadBootstrapZip({ node: nodes[0], ownerPrivateKeyHex: m.steward.privateKey, zipBuffer: bundleZip, expectPostExecFail: false, timeoutMs: 60000 });
      say(`    Primary bundle upload response: ${JSON.stringify(ur)}`);
      uploaded = true;
    } catch (e) {
      say(`    [warn] Primary upload attempt ${attempt}/3 failed: ${e.message}`);
      await sleep(4000);
    }
  }
  if (!uploaded) throw new Error(`Cluster ${lbl}: failed uploading bundle.zip to Primary ${nodes[0].domain}`);

  // 2e-Phase A: Wait for 7/7 nodes (or >=6/7 including Primary after 90s) to finish hpfs /state sync and answer {"t":"info"}
  say(`  [Phase A] waiting for all 7/7 nodes to hpfs-sync /state and run Everlink ...`);
  const phaseAStart = Date.now();
  const phaseAEnd = phaseAStart + 240000;
  let allInfoReady = false;
  while (Date.now() < phaseAEnd) {
    const infos = await Promise.all(nodes.map((n) => readContractJson(n, { t: 'info' }, 6000)));
    const okCount = infos.filter((inf) => inf && inf.masterAddress === acct.address && String(inf.connectorAddress || '').startsWith('g.everlink')).length;
    const primOk = !!(infos[0] && infos[0].masterAddress === acct.address && String(infos[0].connectorAddress || '').startsWith('g.everlink'));
    say('    [phase-A]', infos.map((inf, i) => inf && inf.connectorAddress ? `n${i}:OK(r=${inf.rounds})` : `n${i}:syncing`).join(' | '));
    if (okCount === CLUSTER_SIZE || (primOk && okCount >= CLUSTER_SIZE - 1 && Date.now() - phaseAStart >= 90000)) {
      if (okCount < CLUSTER_SIZE) say(`    [phase-A] ${okCount}/${CLUSTER_SIZE} nodes synced Everlink after 90s (strictly above 5-of-7 quorum) — proceeding.`);
      allInfoReady = true;
      break;
    }
    await sleep(5000);
  }
  if (!allInfoReady) throw new Error(`Cluster ${lbl}: not enough nodes synced Everlink contract in Phase A within 240s.`);

  return await finalizeClusterBftConsensus({ lbl, acct, m, nodes, savedClusterJson, clusterJsonObj });
}

async function deploySingleClusterDirect({ lbl, m, opts, usedHostAddresses, xrplClient }) {
  const acct = m.clusters[lbl];
  const cDir = path.join(CLUSTERS_DIR, `cluster${lbl}`);
  const savedClusterJson = path.join(cDir, 'cluster.json');
  fs.mkdirSync(cDir, { recursive: true });

  let existingNodes = null;
  if (fs.existsSync(savedClusterJson)) {
    const existing = JSON.parse(fs.readFileSync(savedClusterJson, 'utf8'));
    if (Array.isArray(existing.nodes) && existing.nodes.length === CLUSTER_SIZE) {
      existingNodes = existing.nodes;
    }
  }
  if (!existingNodes) {
    existingNodes = await recoverLiveClusterNodesFromLedger({ lbl, acct, m }).catch(() => null);
    if (existingNodes) {
      say(`Cluster ${lbl}: recovered ${existingNodes.length} active URIToken leases from Xahau Mainnet (${existingNodes[0].domain} ...)`);
    }
  }
  if (existingNodes && existingNodes.length === CLUSTER_SIZE) {
    for (const n of existingNodes) {
      if (!n.ip && n.domain) n.ip = await dns.lookup(n.domain).then((r) => r.address).catch(() => null);
    }
    const [sts, infos, d0] = await Promise.all([
      Promise.all(existingNodes.map((n) => queryNodeStatus(n, 6000))),
      Promise.all(existingNodes.map((n) => readContractJson(n, { t: 'info' }, 6000))),
      readContractJson(existingNodes[0], { t: 'diag' }, 6000),
    ]);
    const everlinkCount = infos.filter((inf) => inf && inf.masterAddress === acct.address && String(inf.connectorAddress || '').startsWith('g.everlink')).length;
    const syncedQuorum = sts.filter((s) => s && s.unlCount >= CLUSTER_QUORUM && s.voteStatus === 'synced').length;
    const patchThr = d0 && d0.patch && d0.patch.consensus ? Number(d0.patch.consensus.threshold) : 0;
    if (everlinkCount >= CLUSTER_QUORUM) {
      for (const n of existingNodes) if (n.host) usedHostAddresses.add(n.host);
      const cleanNodes = existingNodes.map(({ contractId, status, host, domain, name, peerPort, pubkey, userPort, isUnl, isQuorum, lifeMoments, maxLifeMoments, targetLifeMoments, createdOnTimestamp, owner, signerAddress }) => ({
        contractId, status, host, domain, name, peerPort, pubkey, userPort, isUnl, isQuorum, lifeMoments, maxLifeMoments, targetLifeMoments, createdOnTimestamp, owner, signerAddress,
      }));
      const clusterJsonObj = { initialized: true, nodes: cleanNodes, pendingNodes: [] };
      fs.writeFileSync(savedClusterJson, JSON.stringify(clusterJsonObj, null, 2) + '\n');
      if (syncedQuorum >= CLUSTER_QUORUM && patchThr === CLUSTER_THRESHOLD_PCT) {
        say(`Cluster ${lbl} already live & locked at 5-of-7 BFT (${syncedQuorum}/${CLUSTER_SIZE} synced, threshold=${patchThr}%) — skipping.`);
        return clusterJsonObj;
      }
      say(`Resuming live Everlink-synced Cluster ${lbl} from Signer Key Audit + Phase A.5/B/C (synced=${syncedQuorum}/7, patchThr=${patchThr}%) ...`);
      return await finalizeClusterBftConsensus({ lbl, acct, m, nodes: existingNodes, savedClusterJson, clusterJsonObj });
    }
    const followersCaughtUp = sts.slice(1).filter((s) => s && s.unlCount === 1 && s.peersCount >= 1 && s.ledgerSeqNo >= 2 && Math.abs(s.ledgerSeqNo - (sts[0] ? sts[0].ledgerSeqNo : 0)) <= 80).length;
    const readyForBundle = existingNodes.every((n) => n.signerAddress)
      && sts[0] && sts[0].unlCount === 1 && sts[0].voteStatus === 'synced' && sts[0].ledgerSeqNo >= 2
      && followersCaughtUp >= CLUSTER_QUORUM;
    if (readyForBundle) {
      for (const n of existingNodes) if (n.host) usedHostAddresses.add(n.host);
      say(`Resuming live bootstrap-provisioned Cluster ${lbl} directly at bundle.zip upload (Primary ${existingNodes[0].domain} #${sts[0].ledgerSeqNo}, ${followersCaughtUp + 1}/7 caught up) ...`);
      return await uploadBundleAndFinalizeCluster({ lbl, acct, m, nodes: existingNodes, savedClusterJson });
    }
    say(`Cluster ${lbl} existing leases not all running Everlink (${infos.filter((inf) => inf && inf.masterAddress === acct.address).length}/7) — continuing fresh deploy.`);
  }

  say(`\n=== Deploying Cluster ${lbl} (${acct.address}, 5-of-7 FROST, maxClusterPeers=${TARGETS.clusters[lbl].maxClusterPeers}) ===`);
  const disc = await discoverDiverseHostPools({ excludeAddresses: usedHostAddresses, poolCount: 1, perPool: 24 });
  const queue = disc.pools[0].slice();
  if (queue.length < CLUSTER_SIZE) {
    throw new Error(`Cluster ${lbl}: only ${queue.length} diverse unused Evernode hosts available (need ${CLUSTER_SIZE})`);
  }
  say(`Cluster ${lbl} candidate queue: ${queue.length} strictly unique-domain / unique-/24 hosts`);

  await evernode.Defaults.useNetwork('mainnet');
  const api = new evernode.XrplApi(XAHAU_MAINNET, { autoReconnect: true });
  await api.connect();
  evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });
  const tenant = new evernode.TenantClient(acct.address, acct.seed, { xrplApi: api });
  await tenant.connect();

  const sharedContractId = crypto.randomUUID();
  const nodes = [];
  const usedDomains = new Set();
  const usedSubnets = new Set();
  const inboundVerified = new Set();
  const skipped = new Set();

  try {
    // 2a. Acquire 7 strictly distinct, live-verified hosts (1 instance per host!)
    while (nodes.length < CLUSTER_SIZE && queue.length > 0) {
      const host = queue.shift();
      if (skipped.has(host.address) || usedHostAddresses.has(host.address)) continue;
      if (usedDomains.has(host.operatorDomain) || usedSubnets.has(host.subnet24)) continue;

      const isPrimary = nodes.length === 0;
      const targetPeer = !isPrimary
        ? nodes.slice(1).find((p) => !inboundVerified.has(p.name)) || null
        : null;
      const initialKnownPeers = isPrimary
        ? []
        : Array.from(new Set([
            `${nodes[0].ip || nodes[0].domain}:${nodes[0].peerPort}`,
            ...(targetPeer ? [`${targetPeer.ip || targetPeer.domain}:${targetPeer.peerPort}`] : []),
          ]));

      // Keep every node on its own standalone 1-node UNL during acquireLease (matching evdevkit's
      // multisig protocol) so each host receives ONLY its own private ../<MASTER>.key without cross-node
      // input forwarding; known_peers still opens P2P sockets for live inbound peerPort verification.
      const requirement = {
        owner_pubkey: m.steward.publicKey,
        contract_id: sharedContractId,
        image: SASHIMONO_IMAGE,
        config: isPrimary
          ? {
              mesh: { peer_discovery: { enabled: false } },
            }
          : {
              mesh: { known_peers: initialKnownPeers, peer_discovery: { enabled: false } },
            },
      };

      say(`  [${nodes.length + 1}/${CLUSTER_SIZE}] acquiring 1-moment lease on ${host.domain} (${host.ip}, ${host.country}, ${host.leaseEvr} EVR/mo) ...`);
      let res;
      try {
        res = await tenant.acquireLease(host.address, requirement, { timeout: 120000 });
      } catch (e) {
        const errStr = e && e.message ? e.message : JSON.stringify(e);
        say(`    [warn] acquireLease failed on ${host.domain}: ${errStr}`);
        if (/DisconnectedError|NotConnectedError|WebSocket/i.test(errStr) && (host._reconnectRetries || 0) < 3) {
          host._reconnectRetries = (host._reconnectRetries || 0) + 1;
          say(`    reconnecting Xahau API after WebSocket drop (retry ${host._reconnectRetries}/3 for ${host.domain}) ...`);
          await api.disconnect().catch(() => {});
          await sleep(2500);
          await api.connect();
          evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });
          await tenant.connect();
          queue.unshift(host);
          continue;
        }
        skipped.add(host.address);
        continue;
      }

      const inst = res.instance;
      const domain = inst.domain || host.domain;
      const userPort = Number(inst.user_port);
      const peerPort = Number(inst.peer_port);

      // Verify TCP reachability on BOTH userPort & peerPort
      const portCheck = await checkHostPortsReachable(host.ip || domain, [userPort, peerPort], { retries: 2, delayMs: 2500, timeoutMs: 5000 });
      if (!portCheck.ok) {
        say(`    [warn] ${domain} ports unreachable (${JSON.stringify(portCheck.res)}) — terminating lease ${inst.name.slice(0, 14)}...`);
        skipped.add(host.address);
        await tenant.terminateLease(inst.name).catch(() => {});
        await sleep(3000);
        continue;
      }

      const nodeRec = {
        contractId: sharedContractId,
        status: { status: 1, onLcl: 0 },
        host: host.address,
        domain,
        ip: host.ip,
        country: host.country,
        operatorDomain: host.operatorDomain,
        subnet24: host.subnet24,
        leaseEvr: host.leaseEvr,
        name: inst.name,
        peerPort,
        userPort,
        pubkey: String(inst.pubkey || '').trim().toLowerCase(),
        isUnl: true,
        isQuorum: true,
        lifeMoments: 1,
        maxLifeMoments: 0,
        targetLifeMoments: opts.moments,
        createdOnTimestamp: Date.now(),
        owner: 0,
      };

      // Live WAN hpcore inbound-peer verification (guarantees bidirectional mesh!)
      if (!isPrimary) {
        let primaryOk = false;
        let targetOk = !targetPeer || inboundVerified.has(targetPeer.name);
        const checkEnd = Date.now() + 20000;
        while (Date.now() < checkEnd) {
          await sleep(3000);
          const st = await queryNodeStatus(nodeRec, 6000);
          const plist = (st && st.peerList) || [];
          if (peerListMatchesNode(plist, nodes[0])) primaryOk = true;
          if (targetPeer && peerListMatchesNode(plist, targetPeer)) targetOk = true;
          if (primaryOk && targetOk) break;
        }
        if (!primaryOk) {
          if (!inboundVerified.has(nodes[0].name) && nodes.length === 1) {
            say(`    [warn] Primary ${nodes[0].domain} rejected inbound peer from ${domain} — terminating both & rotating primary!`);
            skipped.add(nodes[0].host);
            await tenant.terminateLease(nodes[0].name).catch(() => {});
            await tenant.terminateLease(nodeRec.name).catch(() => {});
            usedDomains.delete(nodes[0].operatorDomain);
            usedSubnets.delete(nodes[0].subnet24);
            nodes.length = 0;
            queue.unshift(host);
            await sleep(4000);
            continue;
          }
          say(`    [warn] ${domain} could not peer outbound to verified Primary ${nodes[0].domain} — terminating lease.`);
          skipped.add(host.address);
          await tenant.terminateLease(nodeRec.name).catch(() => {});
          await sleep(3000);
          continue;
        }
        if (!inboundVerified.has(nodes[0].name)) {
          inboundVerified.add(nodes[0].name);
          say(`    [inbound OK] Primary ${nodes[0].domain}:${nodes[0].peerPort} verified inbound from ${domain}`);
        }
        if (targetPeer && !inboundVerified.has(targetPeer.name)) {
          if (targetOk) {
            inboundVerified.add(targetPeer.name);
            say(`    [inbound OK] ${targetPeer.domain}:${targetPeer.peerPort} verified inbound from ${domain}`);
          } else {
            say(`    [warn] ${targetPeer.domain}:${targetPeer.peerPort} is NAT/outbound-only — terminating ${targetPeer.name.slice(0, 12)}... & promoting ${domain}`);
            skipped.add(targetPeer.host);
            await tenant.terminateLease(targetPeer.name).catch(() => {});
            const idxRm = nodes.findIndex((x) => x.name === targetPeer.name);
            if (idxRm !== -1) nodes.splice(idxRm, 1);
            usedDomains.delete(targetPeer.operatorDomain);
            usedSubnets.delete(targetPeer.subnet24);
            usedDomains.add(nodeRec.operatorDomain);
            usedSubnets.add(nodeRec.subnet24);
            nodes.push(nodeRec);
            await sleep(3000);
            continue;
          }
        }
      }

      usedDomains.add(nodeRec.operatorDomain);
      usedSubnets.add(nodeRec.subnet24);
      nodes.push(nodeRec);
      say(`    acquired ${nodeRec.name.slice(0, 14)}... pubkey=${nodeRec.pubkey.slice(0, 12)}... ${domain}:${userPort} (peer=${peerPort})`);
    }

    if (nodes.length < CLUSTER_SIZE) {
      throw new Error(`Cluster ${lbl}: acquired only ${nodes.length}/${CLUSTER_SIZE} live-verified distinct hosts.`);
    }
    for (const n of nodes) usedHostAddresses.add(n.host);

    // 2b. Sequential Lease Extensions (+(moments-1) moments, zero parallel sequence collisions)
    if (opts.moments > 1) {
      say(`  extending all ${CLUSTER_SIZE} leases sequentially by +${opts.moments - 1} moments ...`);
      for (const n of nodes) {
        const ext = await safeExtendLease(tenant, n.host, opts.moments - 1, n.leaseEvr, n.name);
        n.lifeMoments = opts.moments;
        n.targetLifeMoments = opts.moments;
        say(`    extended ${n.domain} (${n.name.slice(0, 12)}...) -> expiryMoment=${ext.expiryMoment}`);
        await sleep(1500);
      }
    }
  } finally {
    await tenant.disconnect().catch(() => {});
    await api.disconnect().catch(() => {});
  }

  // 2c. Generate 7 secp256k1 signer keys, install 5-of-7 SignerList on Xahau Mainnet, upload private ../<MASTER>.key to each node
  const signers = nodes.map(() => {
    const s = genXahauAccount();
    return { account: s.address, secret: s.seed, weight: 1 };
  });
  nodes.forEach((n, i) => { n.signerAddress = signers[i].account; });

  const masterWallet = walletFromSeed(acct.seed);
  say(`  installing 5-of-7 SignerListSet on Cluster ${lbl} (${acct.address}) ...`);
  const slRes = await submitXahau(xrplClient, masterWallet, {
    TransactionType: 'SignerListSet',
    Account: masterWallet.classicAddress,
    SignerQuorum: CLUSTER_QUORUM,
    SignerEntries: signers.map((s) => ({ SignerEntry: { Account: s.account, SignerWeight: s.weight } })),
  });
  say(`    SignerListSet confirmed: ${slRes.hash} (ledger ${slRes.ledger_index})`);
  m.txLog.push({ at: new Date().toISOString(), role: `signerlist:cluster${lbl}`, hash: slRes.hash, ledger: slRes.ledger_index, quorum: CLUSTER_QUORUM, signers: signers.map((s) => s.account) });
  saveManifest(m);

  // Upload private <MASTER>.key independently to each standalone node (matching evdevkit multisig):
  //   - Primary (i=0): install.sh moves ../<MASTER>.key then exits 1 (preserves key outside /state while keeping bootstrap_contract)
  //   - Followers (i=1..6): install.sh moves ../<MASTER>.key then exits 0 + applies hp.cfg.override switching UNL to [primary] + K_7 known_peers
  say(`  provisioning private ../<MASTER>.key onto each of the 7 standalone nodes (strict per-host isolation) ...`);
  const keyInstallShPrimary = `#!/bin/bash\nset -e\nif [[ -f ./${acct.address}.key ]]; then\n  mv -f ./${acct.address}.key ../${acct.address}.key\nfi\nexit 1\n`;
  const keyInstallShFollower = `#!/bin/bash\nset -e\nif [[ -f ./${acct.address}.key ]]; then\n  mv -f ./${acct.address}.key ../${acct.address}.key\nfi\nexit 0\n`;

  const provisionNodeSigner = async (i) => {
    const n = nodes[i];
    const isPrim = i === 0;
    const entries = [
      { name: `${acct.address}.key`, data: JSON.stringify(signers[i], null, 2) + '\n', mode: 0o600 },
      { name: 'install.sh', data: isPrim ? keyInstallShPrimary : keyInstallShFollower, mode: 0o755 },
    ];
    if (!isPrim) {
      const followerHpOverride = {
        contract: {
          unl: [nodes[0].pubkey],
          bin_path: 'bootstrap_contract',
          bin_args: m.steward.publicKey,
        },
        mesh: {
          known_peers: nodes.filter((_, idx) => idx !== i).map((p) => `${p.domain}:${p.peerPort}`),
          msg_forwarding: true,
          peer_discovery: { enabled: false },
        },
      };
      entries.push({ name: 'hp.cfg.override', data: JSON.stringify(followerHpOverride, null, 2) + '\n', mode: 0o644 });
    }
    const keyZip = buildZipBuffer(entries);
    let ok = false;
    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
      try {
        const ur = await uploadBootstrapZip({ node: n, ownerPrivateKeyHex: m.steward.privateKey, zipBuffer: keyZip, expectPostExecFail: isPrim });
        say(`    node[${i}] ${n.domain}: signer ${signers[i].account} provisioned (${ur.status || 'ok'}${isPrim ? ', primary exit-1' : ', joined primary UNL'})`);
        ok = true;
      } catch (e) {
        say(`    [warn] node[${i}] ${n.domain} signer upload attempt ${attempt}/3: ${e.message}`);
        await sleep(3000);
      }
    }
    if (!ok) throw new Error(`Failed provisioning signer key to node[${i}] ${n.domain}`);
  };

  await provisionNodeSigner(0);
  await Promise.all(
    nodes.slice(1).map((_, idx) => sleep(idx * 400).then(() => provisionNodeSigner(idx + 1))),
  );

  // 2d. Wait for all 6 followers to switch onto Primary's UNL and sync onto Primary's LCL band.
  // Note: non-UNL followers on fast bootstrap_contract rounds report voteStatus="desync" while pulling
  // Primary's ledgers — matching evdevkit, check u=1, peers>=1, and LCL caught up onto Primary's chain.
  say(`  verifying Genesis sync across all 7 nodes (Primary=${nodes[0].domain}) ...`);
  const genStart = Date.now();
  const genDeadline = genStart + 150000;
  let minFollowerTargetLcl = null;
  let genSynced = false;
  while (Date.now() < genDeadline) {
    const sts = await Promise.all(nodes.map((n) => queryNodeStatus(n, 6000)));
    if (minFollowerTargetLcl === null && sts[0] && sts[0].ledgerSeqNo >= 2) {
      minFollowerTargetLcl = Math.max(2, sts[0].ledgerSeqNo - 15);
    }
    say('    [genesis]', sts.map((s, i) => s ? `n${i}:#${s.ledgerSeqNo}(u=${s.unlCount},${s.voteStatus},p=${s.peersCount})` : `n${i}:err`).join(' | '));
    const primReady = sts[0] && sts[0].unlCount === 1 && sts[0].ledgerSeqNo >= 2 && sts[0].voteStatus === 'synced' && minFollowerTargetLcl !== null;
    const caughtUp = primReady
      ? sts.slice(1).filter((s) => s && s.unlCount === 1 && s.peersCount >= 1 && s.ledgerSeqNo >= minFollowerTargetLcl && Math.abs(s.ledgerSeqNo - sts[0].ledgerSeqNo) <= 60).length
      : 0;
    const allOk = primReady && (caughtUp === CLUSTER_SIZE - 1 || (caughtUp >= CLUSTER_QUORUM && Date.now() - genStart >= 60000));
    if (allOk) {
      const mod100 = sts[0].ledgerSeqNo % 100;
      if (mod100 >= 93 || mod100 <= 2) {
        say(`    Primary LCL #${sts[0].ledgerSeqNo} near 100-ledger shard boundary; waiting 12s ...`);
        await sleep(12000);
        continue;
      }
      genSynced = true;
      break;
    }
    await sleep(4000);
  }
  if (!genSynced) throw new Error(`Cluster ${lbl}: followers did not finish Genesis sync within 150s.`);

  return await uploadBundleAndFinalizeCluster({ lbl, acct, m, nodes, savedClusterJson });
}

async function stageDeploy(opts) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const m = await loadOrCreateManifest();
  say('building contract bundle (build:testnet) ...');
  const br = spawnSync('npm', ['run', 'build:testnet', '--workspace', 'contract'], { cwd: ROOT, encoding: 'utf8' });
  if (br.status !== 0 || !fs.existsSync(path.join(DIST, 'index.js'))) {
    throw new Error(`contract build failed:\n${br.stdout}\n${br.stderr}`);
  }
  const bundleHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIST, 'index.js'))).digest('hex');
  say(`contract/dist/index.js built (sha256 ${bundleHash.slice(0, 16)}...)`);

  const usedHostAddresses = new Set();
  for (const lbl of ['A', 'B', 'C']) {
    const p = path.join(CLUSTERS_DIR, `cluster${lbl}`, 'cluster.json');
    if (fs.existsSync(p)) {
      for (const n of (JSON.parse(fs.readFileSync(p, 'utf8')).nodes || [])) {
        if (n.host) usedHostAddresses.add(n.host);
      }
    }
  }

  const xrplClient = await L.connect(m.server);
  try {
    for (const lbl of ['A', 'B', 'C']) {
      await deploySingleClusterDirect({ lbl, m, opts, usedHostAddresses, xrplClient });
    }
  } finally {
    await xrplClient.disconnect().catch(() => {});
  }
  say('ALL 3 CLUSTERS (A, B, C — 21 STRICTLY DISTINCT EVERNODE MAINNET HOSTS) ARE LIVE & IN 5-OF-7 BFT CONSENSUS!');
}

async function fetchAccountTxSummary(client, address, limit = 30) {
  try {
    if (!client.isConnected()) await client.connect();
    const res = await client.request({ command: 'account_tx', account: address, limit });
    return (res.result.transactions || []).map((entry) => {
      const tx = entry.tx || entry.tx_json || {};
      const meta = entry.meta || {};
      return {
        hash: tx.hash || entry.hash,
        type: tx.TransactionType,
        ledger: tx.ledger_index || entry.ledger_index,
        result: meta.TransactionResult,
        signers: Array.isArray(tx.Signers) ? tx.Signers.map((s) => s.Signer && s.Signer.Account).filter(Boolean) : [],
        destination: tx.Destination || null,
        amount: tx.Amount || null,
        channel: tx.Channel || null,
        flags: tx.Flags || 0,
      };
    });
  } catch (e) {
    return [];
  }
}

async function ensureClusterLeasesHealthy(m, clusterData, { minHoursLeft = 3.25, targetHoursLeft = 4.5 } = {}) {
  const minMs = minHoursLeft * 3600_000;
  const targetMs = targetHoursLeft * 3600_000;
  const toExtendByCluster = {};
  let totalShort = 0;

  for (const lbl of ['A', 'B', 'C']) {
    const nodes = clusterData[lbl].nodes || [];
    let info = null;
    for (const n of nodes) {
      info = await readContractJson(n, { t: 'info' }, 5000);
      if (info && info.lease && Array.isArray(info.lease.nodes)) break;
    }
    const leaseByPub = new Map();
    for (const ln of ((info && info.lease && info.lease.nodes) || [])) {
      if (ln && ln.id) leaseByPub.set(String(ln.id).toLowerCase(), ln);
    }
    const now = Date.now();
    const list = [];
    for (const node of nodes) {
      const ln = leaseByPub.get(String(node.pubkey || '').toLowerCase()) || null;
      const leftMs = ln && ln.expiresAt ? (ln.expiresAt - now) : 0;
      if (!ln || leftMs < minMs) {
        const addMoments = Math.max(3, Math.ceil((targetMs - Math.max(0, leftMs)) / 3600_000));
        const leaseEvr = (ln && Number(ln.leaseAmount) > 0) ? Number(ln.leaseAmount) : (Number(node.leaseEvr) > 0 ? Number(node.leaseEvr) : 0.0001);
        list.push({ node, addMoments, leaseEvr, leftMin: Math.round(leftMs / 60000) });
      }
    }
    if (list.length) {
      toExtendByCluster[lbl] = list;
      totalShort += list.length;
    }
  }

  if (!totalShort) {
    say(`All 21 Evernode leases have >= ${minHoursLeft}h remaining (clear of lastWill).`);
    return;
  }

  say(`extending ${totalShort} short Evernode lease(s) so all 3 clusters stay clear of lastWill (>= ${targetHoursLeft}h) ...`);
  await evernode.Defaults.useNetwork('mainnet');
  const api = new evernode.XrplApi(XAHAU_MAINNET, { autoReconnect: false });
  await api.connect();
  evernode.Defaults.set({ rippledServer: XAHAU_MAINNET, xrplApi: api, useCentralizedRegistry: true });
  try {
    for (const lbl of ['A', 'B', 'C']) {
      const list = toExtendByCluster[lbl];
      if (!list || !list.length) continue;
      const acct = m.clusters[lbl];
      say(`  Cluster ${lbl} (${acct.address}): extending ${list.length} lease(s) ...`);
      const tenant = new evernode.TenantClient(acct.address, acct.seed, { xrplApi: api });
      await tenant.connect();
      try {
        for (const item of list) {
          try {
            const ext = await safeExtendLease(tenant, item.node.host, item.addMoments, item.leaseEvr, item.node.name);
            say(`    extended ${item.node.domain} (was ${item.leftMin}m left, +${item.addMoments}mo @ ${item.leaseEvr} EVR) -> expiryMoment=${ext.expiryMoment}`);
          } catch (e) {
            say(`    [warn] extend ${item.node.domain} failed: ${e.message || JSON.stringify(e)}`);
          }
          await sleep(1500);
        }
      } finally {
        await tenant.disconnect().catch(() => {});
      }
    }
  } finally {
    await api.disconnect().catch(() => {});
  }
}

async function stageProve(opts) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const m = await loadOrCreateManifest();
  const AMOUNT = BigInt(opts.amount || '600000');

  const clusterData = {};
  for (const lbl of ['A', 'B', 'C']) {
    const p = path.join(CLUSTERS_DIR, `cluster${lbl}`, 'cluster.json');
    if (!fs.existsSync(p)) throw new Error(`Missing ${p} — run --stage deploy first.`);
    clusterData[lbl] = JSON.parse(fs.readFileSync(p, 'utf8'));
  }

  // Note: clusters start with LEASE_MOMENTS=6 (4h45m clear of lastWill) and self-renew inside
  // consensus using rounded EVR precision in xahau-bridge.js.

  const client = await L.connect(m.server);
  const factory = hotPocketClientFactory({ connectionTimeoutMs: 45000 });
  const tracer = new Tracer();

  const makePlugin = async (lbl, hpKeys, name) => {
    const nodes = (clusterData[lbl].nodes || []).filter((n) => n.domain && n.userPort);
    const [sts, diags] = await Promise.all([
      Promise.all(nodes.map((n) => queryNodeStatus(n, 6000))),
      Promise.all(nodes.map((n) => readContractJson(n, { t: 'diag' }, 5000))),
    ]);
    const maxLcl = Math.max(0, ...sts.map((s) => (s && s.ledgerSeqNo) || 0));
    const lastErrCount = (d) => {
      if (!d || !Array.isArray(d.rounds) || !d.rounds.length) return 1;
      const last = d.rounds[d.rounds.length - 1];
      return Array.isArray(last && last.errors) ? last.errors.length : 0;
    };
    const paired = nodes.map((node, idx) => ({ node, st: sts[idx], errs: lastErrCount(diags[idx]) }));
    const isFlappy = (n) => /brittec/i.test(String(n.domain || ''));
    const cmpNode = (a, b) =>
      (b.st.ledgerSeqNo - a.st.ledgerSeqNo)
      || ((isFlappy(a.node) ? 1 : 0) - (isFlappy(b.node) ? 1 : 0))
      || (a.errs - b.errs);
    const tipNodes = paired
      .filter(({ st }) => st && st.voteStatus === 'synced' && st.ledgerSeqNo === maxLcl)
      .sort(cmpNode)
      .map(({ node }) => node);
    const syncedNodes = paired
      .filter(({ st }) => st && st.voteStatus === 'synced' && (maxLcl - st.ledgerSeqNo) <= 2)
      .sort(cmpNode)
      .map(({ node }) => node);
    const reachableSorted = paired
      .filter(({ st }) => st && st.ledgerSeqNo > 0)
      .sort((a, b) => ((a.st.voteStatus === 'synced' ? 0 : 1) - (b.st.voteStatus === 'synced' ? 0 : 1)) || cmpNode(a, b))
      .map(({ node }) => node);
    const chosenNodes = tipNodes.length >= 2 ? tipNodes : (syncedNodes.length >= 2 ? syncedNodes : (reachableSorted.length ? reachableSorted : nodes));
    const servers = chosenNodes.map((n) => `wss://${n.domain}:${n.userPort}`);
    const requiredConnectionCount = Math.min(3, servers.length);
    say(`plugin[${name}] Cluster ${lbl} synced servers (${servers.length}/${nodes.length}, quorum-conns=${requiredConnectionCount}): ${servers.slice(0, 3).join(', ')}`);
    const keys = await HotPocket.generateKeys(hpKeys.privateKey);
    const plugin = new HotPocketPlugin({
      keys,
      servers,
      requiredConnectionCount,
      createClient: factory,
      claimTimeoutMs: 120_000,
      log: (...a) => say(`plugin[${name}]:`, ...a),
    });
    plugin.on('connector_error', (msg) => say(`[${name}] connector_error:`, JSON.stringify(msg)));
    return plugin;
  };

  const aliceRaw = await makePlugin('A', m.peers.alice.hp, 'alice');
  const relayRaw = await makePlugin('B', m.peers.relay.hp, 'relay');
  const bobRaw = await makePlugin('C', m.peers.bob.hp, 'bob');
  const alice = tracer.wrap(aliceRaw, 'alice');
  const bob = tracer.wrap(bobRaw, 'bob');
  const bobPayouts = [];
  bobRaw.on('payout', (ev) => {
    bobPayouts.push(ev);
    say(`[bob] payout ${ev.status}: ${ev.amt ? XAH(ev.amt) : ''} tx=${ev.tx || ''} ${ev.reason || ''}`);
  });

  const safePluginRead = async (fn, retries = 4) => {
    for (let k = 0; k < retries; k++) {
      try {
        const v = await fn();
        if (v && typeof v === 'object') return v;
      } catch (e) { /* wait for hotpocket-js-client failover */ }
      await sleep(2500);
    }
    return null;
  };

  const MAX_PACKET = 240000n;
  const ILDCP_MIN_EXPIRY_MS = 180_000;
  const wrapIldcpAndMaxPacket = (plugin, enforceMaxPacket) => {
    const orig = plugin.sendData.bind(plugin);
    plugin.sendData = async (buf) => {
      let prepare = null;
      try {
        const d = IlpPacket.deserializeIlpPacket(buf);
        if (d.type === IlpPacket.Type.TYPE_ILP_PREPARE) prepare = d.data;
      } catch (e) { /* ignore */ }
      if (enforceMaxPacket && prepare && BigInt(prepare.amount) > MAX_PACKET) {
        const data = Buffer.alloc(16);
        data.writeBigUInt64BE(BigInt(prepare.amount), 0);
        data.writeBigUInt64BE(MAX_PACKET, 8);
        return IlpPacket.serializeIlpReject({
          code: 'F08',
          triggeredBy: 'local.plugin',
          message: `packet exceeds path maximum ${MAX_PACKET}`,
          data,
        });
      }
      if (prepare && prepare.destination === 'peer.config' && prepare.expiresAt.getTime() < Date.now() + ILDCP_MIN_EXPIRY_MS) {
        buf = IlpPacket.serializeIlpPrepare({
          ...prepare,
          expiresAt: new Date(Date.now() + ILDCP_MIN_EXPIRY_MS),
        });
      }
      const res = await orig(buf);
      if (enforceMaxPacket && prepare && prepare.destination !== 'peer.config') {
        try {
          const dRes = IlpPacket.deserializeIlpPacket(res);
          if (dRes.type === IlpPacket.Type.TYPE_ILP_REJECT && dRes.data.code === 'R00' && dRes.data.triggeredBy !== 'local.plugin') {
            let released = false;
            for (let k = 0; k < 12; k++) {
              const b = await safePluginRead(() => plugin.getBalance(), 2);
              if (b && BigInt(b.held || '0') === 0n) { released = true; break; }
              await sleep(4000);
            }
            if (released) {
              say('  [alice] R00 timeout confirmed released on Cluster A (held=0); returning T00 so STREAM retries over pre-funded float');
              return IlpPacket.serializeIlpReject({
                code: 'T00',
                triggeredBy: dRes.data.triggeredBy || 'local.plugin',
                message: dRes.data.message || 'transfer timed out (hold confirmed released)',
                data: dRes.data.data || Buffer.alloc(0),
              });
            }
          }
        } catch (e) { /* return raw res */ }
      }
      return res;
    };
  };
  wrapIldcpAndMaxPacket(alice, true);
  wrapIldcpAndMaxPacket(bob, false);

  say('connecting plugins to Clusters A, B, and C on Evernode Mainnet ...');
  await alice.connect();
  await relayRaw.connect();
  await bob.connect();

  // 1. Wait for 5-of-7 FROST DKG, quorum.trusted === true, and Domain publication on Xahau Mainnet
  say('waiting for all 3 clusters to complete 5-of-7 FROST DKG, quorum trust verification, and Xahau Domain publication ...');
  let infoA; let infoB; let infoC;
  const prunedStragglers = new Set();
  for (let i = 0; i < 45; i++) {
    [infoA, infoB, infoC] = await Promise.all([
      safePluginRead(() => alice.getInfo()),
      safePluginRead(() => relayRaw.getInfo()),
      safePluginRead(() => bob.getInfo()),
    ]);
    const readyA = Boolean(infoA && infoA.thresholdKey && infoA.peering && infoA.peering.domain && (!infoA.quorum || infoA.quorum.trusted !== false) && !infoA.winding);
    const readyB = Boolean(infoB && infoB.thresholdKey && infoB.peering && infoB.peering.domain && (!infoB.quorum || infoB.quorum.trusted !== false) && !infoB.winding);
    const readyC = Boolean(infoC && infoC.thresholdKey && infoC.peering && infoC.peering.domain && (!infoC.quorum || infoC.quorum.trusted !== false) && !infoC.winding);
    const fmt = (inf) => (inf ? `r=${inf.rounds}/key=${inf.thresholdKey ? `${inf.thresholdKey.threshold}of${inf.thresholdKey.nodes}` : 'no'}/dom=${!!(inf.peering && inf.peering.domain)}/q=${inf.quorum ? inf.quorum.trusted : '?'}/wind=${!!inf.winding}` : 'reconnecting');
    say(`  [t+${i * 8}s] A:${fmt(infoA)} | B:${fmt(infoB)} | C:${fmt(infoC)}`);
    if (readyA && readyB && readyC) break;
    if (i >= 1) {
      for (const [lbl, inf] of [['A', infoA], ['B', infoB], ['C', infoC]]) {
        if (inf && !inf.thresholdKey && !prunedStragglers.has(lbl)) {
          const nodes = clusterData[lbl].nodes || [];
          const sts = await Promise.all(nodes.map((n) => queryNodeStatus(n, 6000)));
          const maxLcl = Math.max(0, ...sts.map((s) => (s && s.ledgerSeqNo) || 0));
          const paired = nodes.map((node, idx) => ({ node, st: sts[idx] }));
          const healthy = paired.filter(({ st }) => st && st.ledgerSeqNo > 0 && (maxLcl - st.ledgerSeqNo) <= 12);
          const wedged = paired.filter(({ st }) => !st || !st.ledgerSeqNo || (maxLcl - st.ledgerSeqNo) > 20);
          if (healthy.length >= CLUSTER_QUORUM && wedged.length > 0) {
            say(`  [straggler trim] Cluster ${lbl}: removing ${wedged.length} wedged node(s) (${wedged.map(({ node, st }) => `${node.domain}@#${st ? st.ledgerSeqNo : 'err'}`).join(', ')}) from UNL (${nodes.length} -> ${healthy.length} healthy @ maxLcl=#${maxLcl}) to unblock FROST DKG ...`);
            try {
              const stewardKeys = await HotPocket.generateKeys(m.steward.privateKey);
              const trimRes = await submitActivateUnl({
                targetNode: healthy[0].node,
                stewardKeys,
                unl: healthy.map(({ node }) => node.pubkey).sort(),
                tempThreshold: CLUSTER_THRESHOLD_PCT,
                midThreshold: CLUSTER_THRESHOLD_PCT,
                midAfterLedgers: 2,
                finalThreshold: CLUSTER_THRESHOLD_PCT,
                finalizeAfterLedgers: 4,
                roundtime: CLUSTER_ROUNDTIME_MS,
              });
              prunedStragglers.add(lbl);
              say(`  [straggler trim] Cluster ${lbl} activate_unl submitted: ${JSON.stringify(trimRes)}`);
            } catch (e) {
              say(`  [straggler trim] [warn] Cluster ${lbl} activate_unl failed: ${e.message}`);
            }
          }
        }
      }
    }
    await sleep(8000);
  }
  if (!(infoA && infoA.thresholdKey && infoA.peering && infoA.peering.domain && !infoA.winding && infoB && infoB.thresholdKey && infoB.peering && infoB.peering.domain && !infoB.winding && infoC && infoC.thresholdKey && infoC.peering && infoC.peering.domain && !infoC.winding)) {
    throw new Error('Not all 3 clusters completed 5-of-7 FROST DKG + Domain publication + normal (non-winding) state in time.');
  }
  say(`Cluster A FROST key: ${infoA.thresholdKey.pub} (${infoA.thresholdKey.threshold}-of-${infoA.thresholdKey.nodes}) quorum=${JSON.stringify(infoA.quorum)}`);
  say(`Cluster B FROST key: ${infoB.thresholdKey.pub} (${infoB.thresholdKey.threshold}-of-${infoB.thresholdKey.nodes}) quorum=${JSON.stringify(infoB.quorum)}`);
  say(`Cluster C FROST key: ${infoC.thresholdKey.pub} (${infoC.thresholdKey.threshold}-of-${infoC.thresholdKey.nodes}) quorum=${JSON.stringify(infoC.quorum)}`);

  // 2. Warm bilateral links A <-> B and B <-> C, wait for B -> C route verification at A
  const addrA = m.clusters.A.address;
  const addrB = m.clusters.B.address;
  const addrC = m.clusters.C.address;

  const sendProbe = async (plugin, dest) => {
    const p = IlpPacket.serializeIlpPrepare({
      amount: '100',
      destination: dest,
      expiresAt: new Date(Date.now() + 90_000),
      executionCondition: crypto.randomBytes(32),
      data: Buffer.alloc(0),
    });
    try {
      const r = IlpPacket.deserializeIlpPacket(await plugin.sendData(p));
      return r.type === IlpPacket.Type.TYPE_ILP_REJECT ? `${r.data.code} ${r.data.message}` : 'FULFILL';
    } catch (e) {
      return `ERR ${e.message}`;
    }
  };

  say('\nwarming bilateral links A <-> B and B <-> C (strictly NO direct A <-> C probe) ...');
  let routeAtoC = null;
  let routeCtoA = null;
  let chAB = []; let chBA = []; let chBC = []; let chCB = [];
  for (let i = 0; i < 45; i++) {
    [chAB, chBA, chBC, chCB] = await Promise.all([
      L.accountChannels(client, addrA, addrB),
      L.accountChannels(client, addrB, addrA),
      L.accountChannels(client, addrB, addrC),
      L.accountChannels(client, addrC, addrB),
    ]);
    const tasks = [];
    if (!chAB.length) tasks.push(sendProbe(aliceRaw, `${infoB.connectorAddress}.warm`).then((r) => `A->B:${r}`));
    if (!chBA.length) tasks.push(sendProbe(relayRaw, `${infoA.connectorAddress}.warm`).then((r) => `B->A:${r}`));
    if (!chBC.length) tasks.push(sendProbe(relayRaw, `${infoC.connectorAddress}.warm`).then((r) => `B->C:${r}`));
    if (!chCB.length) tasks.push(sendProbe(bobRaw, `${infoB.connectorAddress}.warm`).then((r) => `C->B:${r}`));
    const probeResults = tasks.length ? await Promise.all(tasks) : [];

    const [iA, iC] = await Promise.all([
      safePluginRead(() => alice.getInfo()),
      safePluginRead(() => bob.getInfo()),
    ]);
    routeAtoC = ((iA && iA.peering && iA.peering.routes) || []).find((r) => r.target === addrC && r.funded);
    routeCtoA = ((iC && iC.peering && iC.peering.routes) || []).find((r) => r.target === addrA && r.funded);

    say(`  [warm #${i + 1}] channels AB=${chAB.length} BA=${chBA.length} BC=${chBC.length} CB=${chCB.length} | routeA->C=${routeAtoC ? `via ${routeAtoC.nextHop} (${routeAtoC.hops}h)` : 'pending'} | routeC->A=${routeCtoA ? `via ${routeCtoA.nextHop}` : 'pending'} ${probeResults.join(' ; ')}`);
    if (chAB.length && chBC.length && routeAtoC && routeCtoA) break;
    await sleep(6000);
  }
  if (!routeAtoC) {
    throw new Error('Cluster A did not verify a funded multi-hop route to Cluster C via Cluster B in time.');
  }
  const [directAC, directCA] = await Promise.all([
    L.accountChannels(client, addrA, addrC),
    L.accountChannels(client, addrC, addrA),
  ]);
  if (directAC.length || directCA.length) {
    throw new Error(`Unexpected direct channel A <-> C found on ledger! AC=${directAC.length} CA=${directCA.length}`);
  }
  say(`Verified multi-hop route on Xahau Mainnet: A -> ${routeAtoC.nextHop} -> C (transit channel ${routeAtoC.channels[0]}); direct A <-> C channels = 0.`);

  // 3. Fund Alice at Cluster A (1.6 XAH channel + 0.6 XAH claim; reuse existing open channel if present)
  const aliceWallet = walletFromSeed(m.peers.alice.seed);
  const alicePair = kp.deriveKeypair(m.peers.alice.seed);
  let aliceCredit = BigInt(((await safePluginRead(() => alice.getBalance())) || {}).balance || 0);
  let aliceChanId = null;
  let aliceChanTx = null;
  const existingAliceChans = await L.accountChannels(client, m.peers.alice.address, addrA);
  const neededFromChan = AMOUNT > aliceCredit ? (AMOUNT - aliceCredit) : 0n;
  const reusableChan = existingAliceChans.find((c) => (BigInt(c.amount) - BigInt(c.balance || 0)) >= neededFromChan);
  if (reusableChan) {
    aliceChanId = reusableChan.channel_id;
    const aliceTxs = await fetchAccountTxSummary(client, m.peers.alice.address, 25);
    const createTx = aliceTxs.find((t) => t.type === 'PaymentChannelCreate' && t.destination === addrA && t.result === 'tesSUCCESS');
    aliceChanTx = createTx ? createTx.hash : null;
    say(`Reusing existing Alice -> Cluster A channel ${aliceChanId} (${XAH(reusableChan.amount)}, tx ${aliceChanTx || 'existing'})`);
  }
  if (aliceCredit < AMOUNT) {
    if (!aliceChanId) {
      const chanDrops = AMOUNT + 1_000_000n;
      say(`Alice opening ${XAH(chanDrops)} payment channel to Cluster A (${addrA}) ...`);
      const c = await L.createChannel(client, aliceWallet, addrA, Number(chanDrops), 3600);
      aliceChanId = c.channelId;
      aliceChanTx = c.hash;
      say(`  Alice channel ${aliceChanId} (tx ${aliceChanTx})`);
    }
    let ack = null;
    let baseClaimed = reusableChan ? BigInt(reusableChan.balance || 0) : 0n;
    for (let i = 0; i < 15 && !(ack && ack.ok) && aliceCredit < AMOUNT; i++) {
      const need = AMOUNT - aliceCredit;
      const targetClaimDrops = baseClaimed + need;
      if (i && !(ack && ack.last)) await sleep(6000);
      say(`  claiming cumulative ${XAH(targetClaimDrops)} on channel ${aliceChanId} (base=${XAH(baseClaimed)}, need=+${XAH(need)}) ...`);
      try {
        ack = await alice.sendClaim({ channel: aliceChanId, amount: targetClaimDrops.toString(), privateKey: alicePair.privateKey });
        say(`  Alice claim attempt ${i + 1}: ${ack.ok ? 'accepted' : `${ack.reason}${ack.last ? ` (last=${ack.last})` : ''}`}`);
        if (!ack.ok && ack.last && BigInt(ack.last) > baseClaimed) {
          baseClaimed = BigInt(ack.last);
          continue;
        }
      } catch (e) {
        say(`  Alice claim attempt ${i + 1}: ${e.message}`);
      }
      aliceCredit = BigInt(((await safePluginRead(() => alice.getBalance())) || {}).balance || 0);
      if (aliceCredit >= AMOUNT) break;
    }
    if (aliceCredit < AMOUNT) throw new Error(`Alice claim rejected: ${JSON.stringify(ack)}`);
  }
  say(`Alice credit at Cluster A: ${XAH(aliceCredit)}`);

  // 4. Bob starts unmodified ilp-protocol-stream server at Cluster C with RFC-39 STREAM receipts enabled
  const bobBeforeXah = await getXahBalance(client, m.peers.bob.address);
  const bobBal = await safePluginRead(() => bob.getBalance());
  if (!bobBal || bobBal.payoutAddress !== m.peers.bob.address) {
    await bob.setPayoutAddress(m.peers.bob.address);
    await sleep(4000);
  } else {
    say(`Bob payoutAddress already set on Cluster C: ${bobBal.payoutAddress}`);
  }
  const receiptNonce = crypto.randomBytes(16);
  const receiptSecret = crypto.randomBytes(32);
  let bobReceived = 0n;
  let connectMs = 0;
  let payMs = 0;
  let stream = null;
  const verifiedReceipts = [];
  const presenceTimer = setInterval(() => {
    if (aliceRaw.isConnected()) aliceRaw._submit({ t: 'ack' }).catch(() => {});
    if (bobRaw.isConnected()) bobRaw._submit({ t: 'ack' }).catch(() => {});
  }, 15000);
  try {
    const server = await createServer({ plugin: bob, idleTimeout: 420_000 });
    server.on('connection', (conn) => conn.on('stream', (s) => {
      s.setReceiveMax('100000000');
      s.on('money', (a) => { bobReceived += BigInt(a); });
    }));
    const { destinationAccount, sharedSecret } = server.generateAddressAndSecret({ receiptNonce, receiptSecret });
    await tracer.useSharedSecret(sharedSecret);
    say(`Bob STREAM destination at Cluster C: ${destinationAccount}`);

    // 5. Execute unmodified ilp-protocol-stream payment Alice -> A -> B -> C -> Bob
    const hopFee = (infoA.feeBps || 25) / 10000;
    const multiHopRate = Number(((1 - hopFee) ** 3).toFixed(6));
    const t0 = Date.now();
    const conn = await createConnection({
      plugin: alice,
      destinationAccount,
      sharedSecret,
      slippage: 0.03,
      exchangeRate: multiHopRate,
      idleTimeout: 420_000,
      getExpiry: () => new Date(Date.now() + 330_000),
    });
    connectMs = Date.now() - t0;
    say(`STREAM connected across 3 autonomous 5-of-7 clusters in ${connectMs} ms`);
    stream = conn.createStream();
    const t1 = Date.now();
    stream.setSendMax(AMOUNT.toString());

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`STREAM stalled after sending ${stream.totalSent}`)), 900_000);
      stream.on('outgoing_money', (a) => {
        say(`  3-hop packet fulfilled: +${XAH(a)} (total sent ${XAH(stream.totalSent)})`);
        if (stream.receipt) {
          const v = verifyStreamReceipt({ receipt: stream.receipt, secret: receiptSecret });
          verifiedReceipts.push({ ok: !!(v && v.valid), totalReceived: v && v.totalReceived ? String(v.totalReceived) : null, version: v && v.version });
        }
        if (BigInt(stream.totalSent) >= AMOUNT) { clearTimeout(timer); resolve(); }
      });
      stream.on('error', (e) => { clearTimeout(timer); reject(e); });
      conn.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    payMs = Date.now() - t1;
    say(`Alice paid Bob ${XAH(stream.totalSent)} across A -> B -> C in ${payMs} ms; Bob received ${XAH(bobReceived)}!`);

    try { await conn.end(); } catch (e) { /* ignore */ }
    try { await server.close(); } catch (e) { /* ignore */ }
  } finally {
    clearInterval(presenceTimer);
  }
  if (!bob.isConnected()) await bob.connect();
  try { await bob.withdraw(); } catch (e) { /* payoutThresholdDrops=500000 already triggers automatic payout */ }
  await sleep(6000);

  // 6. Wait for Cluster C's 5-of-7 multisigned Payment to Bob on Xahau Mainnet
  say(`watching Xahau Mainnet for Cluster C's 5-of-7 multisigned payout to Bob (${m.peers.bob.address}, before=${bobBeforeXah} XAH) ...`);
  let bobAfterXah = bobBeforeXah;
  for (let i = 0; i < 36 && !(bobAfterXah > bobBeforeXah); i++) {
    await sleep(6000);
    bobAfterXah = await getXahBalance(client, m.peers.bob.address);
    say(`  [t+${(i + 1) * 6}s] Bob on-ledger: ${bobAfterXah} XAH`);
  }

  // 7. Close Alice's channel at Cluster A
  let aliceCloseTx = null;
  if (aliceChanId) {
    say(`Alice submitting tfClose on channel ${aliceChanId} ...`);
    const cr = await submitXahau(client, aliceWallet, {
      TransactionType: 'PaymentChannelClaim',
      Account: aliceWallet.classicAddress,
      Channel: aliceChanId,
      Flags: 0x00020000,
    });
    aliceCloseTx = cr.hash;
    for (let i = 0; i < 30; i++) {
      await sleep(6000);
      const open = await L.accountChannels(client, m.peers.alice.address, addrA);
      if (!open.length) { say('  Alice channel closed on Xahau Mainnet (unspent XAH returned)!'); break; }
      say(`  [t+${(i + 1) * 6}s] waiting for Cluster A 5-of-7 tfClose ...`);
    }
  }

  // 8. Final books, trace output, and verifiable Xahau Mainnet transaction snapshot
  if (!alice.isConnected()) await alice.connect();
  if (!relayRaw.isConnected()) await relayRaw.connect();
  if (!bob.isConnected()) await bob.connect();
  const [finalA, finalB, finalC] = await Promise.all([
    safePluginRead(() => alice.getInfo()),
    safePluginRead(() => relayRaw.getInfo()),
    safePluginRead(() => bob.getInfo()),
  ]);
  const [txA, txB, txC, txBob] = await Promise.all([
    fetchAccountTxSummary(client, addrA, 40),
    fetchAccountTxSummary(client, addrB, 40),
    fetchAccountTxSummary(client, addrC, 40),
    fetchAccountTxSummary(client, m.peers.bob.address, 15),
  ]);

  await tracer.analyse();
  const traceHead = [
    `Everlink 3-Cluster 5-of-7 Multi-Hop ILP/STREAM Trace on Xahau Mainnet, ${new Date().toISOString()}`,
    `Path: Alice (${m.peers.alice.address}) -> Cluster A (${addrA}) -> Cluster B (${addrB}) -> Cluster C (${addrC}) -> Bob (${m.peers.bob.address})`,
    `Direct A <-> C channels on Xahau Mainnet: 0 (verified)`,
    '',
  ].join('\n');
  const traceText = traceHead + tracer.render();
  fs.writeFileSync(path.join(OUT, 'stream-trace-multihop.txt'), traceText);
  fs.writeFileSync(
    path.join(OUT, 'stream-trace-multihop.json'),
    JSON.stringify({ at: new Date().toISOString(), summary: tracer.summary(), packets: tracer.entries }, (k, v) => (typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? v.toString('hex') : v), 2),
  );

  const proof = {
    verifiedAt: new Date().toISOString(),
    network: 'xahau-mainnet',
    topology: 'Alice -> Cluster A (5-of-7) -> Cluster B (5-of-7) -> Cluster C (5-of-7) -> Bob',
    directACChannels: 0,
    amountSentDrops: String(stream.totalSent),
    amountReceivedDrops: String(bobReceived),
    totalThreeHopFeesDrops: String(BigInt(stream.totalSent) - bobReceived),
    streamConnectMs: connectMs,
    streamPayMs: payMs,
    rfc39ReceiptsVerified: verifiedReceipts,
    alice: { address: m.peers.alice.address, channelId: aliceChanId, channelCreateTx: aliceChanTx, closeRequestTx: aliceCloseTx, finalXah: await getXahBalance(client, m.peers.alice.address) },
    bob: { address: m.peers.bob.address, beforeXah: bobBeforeXah, afterXah: bobAfterXah, payouts: bobPayouts, recentTxs: txBob },
    transitChannels: { A_to_B: chAB, B_to_A: chBA, B_to_C: chBC, C_to_B: chCB },
    clusters: {
      A: { address: addrA, nodes: clusterData.A.nodes, info: finalA, recentTxs: txA },
      B: { address: addrB, nodes: clusterData.B.nodes, info: finalB, recentTxs: txB },
      C: { address: addrC, nodes: clusterData.C.nodes, info: finalC, recentTxs: txC },
    },
    traceSummary: tracer.summary(),
  };
  fs.writeFileSync(path.join(OUT, 'multihop-mainnet-proof.json'), JSON.stringify(proof, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');

  console.log('\n' + traceText);
  say(`PROOF WRITTEN: ${path.join(OUT, 'multihop-mainnet-proof.json')}`);

  await alice.disconnect();
  await relayRaw.disconnect();
  await bob.disconnect();
  await client.disconnect();
}

async function stageStatus() {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const m = await loadOrCreateManifest();
  const client = await L.connect(m.server);
  try {
    const stX = await getXahBalance(client, m.staging.address);
    const stE = await getEvrLine(client, m.staging.address);
    console.log(`Staging ${m.staging.address}: ${stX} XAH, ${stE.balance} EVR (trustline=${stE.exists})`);
    for (const lbl of ['A', 'B', 'C']) {
      const a = m.clusters[lbl].address;
      const x = await getXahBalance(client, a);
      const e = await getEvrLine(client, a);
      const clExists = fs.existsSync(path.join(CLUSTERS_DIR, `cluster${lbl}`, 'cluster.json'));
      console.log(`Cluster ${lbl} ${a}: ${x} XAH, ${e.balance} EVR (deployed=${clExists})`);
    }
    for (const p of ['alice', 'bob']) {
      const a = m.peers[p].address;
      console.log(`Peer ${p} ${a}: ${await getXahBalance(client, a)} XAH`);
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function stageSweep(opts) {
  if (!opts.to || !/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(opts.to)) {
    throw new Error('Pass --to <rDestinationAddress> to sweep unreserved liquid XAH/EVR.');
  }
  const m = await loadOrCreateManifest();
  const client = await L.connect(m.server);
  try {
    const sweepAcct = async (acct, label) => {
      const info = await client.request({ command: 'account_info', account: acct.address, ledger_index: 'validated' }).catch(() => null);
      if (!info) return;
      const xah = Number(info.result.account_data.Balance) / 1e6;
      const ownerCount = Number(info.result.account_data.OwnerCount || 0);
      const reserve = 1.0 + 0.2 * ownerCount + 0.02;
      const spendable = xah - reserve;
      const evr = await getEvrLine(client, acct.address);
      if (evr.balance > 0.0001) {
        try { await sendEvr(client, acct, opts.to, evr.balance, `sweep:${label}`, m); } catch (e) { say(`skip EVR sweep ${label}: ${e.message}`); }
      }
      if (spendable > 0.05) {
        await sendXah(client, acct, opts.to, Number(spendable.toFixed(6)), `sweep:${label}`, m);
      } else {
        say(`${label} (${acct.address}): balance ${xah.toFixed(6)} XAH <= reserve ${reserve.toFixed(2)} XAH`);
      }
    };
    await sweepAcct(m.peers.alice, 'alice');
    await sweepAcct(m.peers.bob, 'bob');
    await sweepAcct(m.staging, 'staging');
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function stageBurnKeys(opts) {
  if (!opts.burnKeys || !opts.confirmIrreversible) {
    throw new Error('Refusing asfDisableMaster: pass both --burn-keys and --confirm-irreversible to permanently disable cluster master keys.');
  }
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const { parseEverlinkDomain } = require('../../contract/src/core/claims');
  const m = await loadOrCreateManifest();
  const labels = opts.cluster ? [opts.cluster] : ['A', 'B', 'C'];
  const client = await L.connect(m.server);
  try {
    for (const lbl of labels) {
      const acct = m.clusters[lbl];
      if (!acct) throw new Error(`Unknown cluster label: ${lbl}`);
      const cPath = path.join(CLUSTERS_DIR, `cluster${lbl}`, 'cluster.json');
      if (!fs.existsSync(cPath)) throw new Error(`Missing ${cPath} — deploy Cluster ${lbl} before burning master keys.`);
      const nodes = (JSON.parse(fs.readFileSync(cPath, 'utf8')).nodes || []).filter((n) => n.domain && n.userPort);
      const ai = await client.request({ command: 'account_info', account: acct.address, ledger_index: 'validated' });
      const data = ai.result.account_data;
      if (Number(data.Flags || 0) & 0x00100000) {
        say(`Cluster ${lbl} (${acct.address}) already has lsfDisableMaster set — skipping.`);
        continue;
      }
      const objs = await client.request({ command: 'account_objects', account: acct.address, type: 'signer_list', ledger_index: 'validated' });
      const sl = (objs.result.account_objects || []).find((o) => o.LedgerEntryType === 'SignerList');
      const uniqueSigners = sl ? new Set((sl.SignerEntries || []).map((e) => e.SignerEntry && e.SignerEntry.Account).filter(Boolean)).size : 0;
      if (!sl || Number(sl.SignerQuorum) < CLUSTER_QUORUM || uniqueSigners < CLUSTER_SIZE) {
        throw new Error(`Cluster ${lbl}: refusing burn — SignerList has quorum=${sl ? sl.SignerQuorum : 0}, uniqueSigners=${uniqueSigners}`);
      }
      const domainStr = data.Domain ? Buffer.from(String(data.Domain), 'hex').toString('utf8') : null;
      const parsedDom = parseEverlinkDomain(domainStr);
      if (!parsedDom) throw new Error(`Cluster ${lbl}: refusing burn — on-ledger Domain is not a valid Everlink FROST domain`);
      let liveInfo = null;
      for (const n of nodes) {
        const inf = await readContractJson(n, { t: 'info' }, 6000);
        if (inf && inf.masterAddress === acct.address) { liveInfo = inf; break; }
      }
      if (!liveInfo || !liveInfo.unlFused || !(liveInfo.quorum && liveInfo.quorum.trusted) || !(liveInfo.thresholdKey && liveInfo.thresholdKey.threshold >= CLUSTER_QUORUM)) {
        throw new Error(`Cluster ${lbl}: refusing burn — live cluster check failed (unlFused=${liveInfo && liveInfo.unlFused}, quorumTrusted=${liveInfo && liveInfo.quorum && liveInfo.quorum.trusted}, frostThreshold=${liveInfo && liveInfo.thresholdKey && liveInfo.thresholdKey.threshold})`);
      }
      const wallet = walletFromSeed(acct.seed);
      say(`BURNING MASTER KEY (asfDisableMaster) on Cluster ${lbl} (${acct.address}) ...`);
      const res = await submitXahau(client, wallet, {
        TransactionType: 'AccountSet',
        Account: wallet.classicAddress,
        SetFlag: 4, // asfDisableMaster
      });
      say(`  Cluster ${lbl} master key permanently disabled: ${res.hash} (ledger ${res.ledger_index})`);
      m.txLog.push({ at: new Date().toISOString(), role: `burn-master:${lbl}`, hash: res.hash, ledger: res.ledger_index });
      saveManifest(m);
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: node deploy/testnet/multihop-mainnet.js --stage <stage> [options]',
      'Stages:',
      '  init           Generate local staging/cluster/peer wallets & run live 21-host diversity preflight',
      '  watch-funding  Watch staging address, auto-set EVR trustline on XAH arrival, exit when funded',
      '  fund           Distribute XAH & EVR from staging to Clusters A/B/C, Alice, and Bob',
      '  reset-leases   Terminate all existing URIToken leases on Clusters A/B/C and free XAH reserves',
      '  deploy         Build contract & deploy 3 x 5-of-7 FROST clusters across 21 strictly distinct hosts',
      '  prove          Verify 5-of-7 DKG + multi-hop route + stream 0.6 XAH across A -> B -> C -> Bob',
      '  all            Run fund -> deploy -> prove sequentially',
      '  status         Print live Xahau balances & deployment state for all accounts',
      '  sweep --to <r> Sweep liquid unreserved XAH/EVR from alice, bob, and staging to <r>',
      '  burn-keys      (IRREVERSIBLE) Disable master keys (asfDisableMaster) after 5-of-7 FROST + unlFused check (requires --burn-keys --confirm-irreversible)',
    ].join('\n'));
    return;
  }

  if (opts.stage === 'init') await stageInit(opts);
  else if (opts.stage === 'watch-funding') await stageWatchFunding(opts);
  else if (opts.stage === 'fund') await stageFund();
  else if (opts.stage === 'reset-leases') await stageResetLeases(opts);
  else if (opts.stage === 'deploy') await stageDeploy(opts);
  else if (opts.stage === 'prove') await stageProve(opts);
  else if (opts.stage === 'all') {
    await stageFund();
    await stageDeploy(opts);
    await stageProve(opts);
  }
  else if (opts.stage === 'status') await stageStatus();
  else if (opts.stage === 'sweep') await stageSweep(opts);
  else if (opts.stage === 'burn-keys') await stageBurnKeys(opts);
  else throw new Error(`Unknown stage: ${opts.stage}`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
