'use strict';

// The cluster's one key: threshold Ed25519 — FROST, RFC 9591 — held in shares by the nodes.
//
// A signature under it needs a quorum of the nodes (the same 2 of 3 that can sign for the
// account), and verifies under any Ed25519 verifier: HotPocket, a Xahau payment channel whose
// PublicKey is this key, another cluster's core. That is what lets the cluster be an ordinary
// peer of another cluster, and pay its own peers through channels of its own (docs/peering.md).
//
// Nothing here is deterministic: it runs in the bridge phase, over NPL votes, and what it
// produces enters consensus state only as a voted fact (the key's public half) or as a voted
// submission result (a signature). The shares live in a per-node file outside the state
// directory, next to the node's diagnostics and its signer key — never in state, never on the
// ledger. The cryptography is @noble/curves' FROST (the library the contract already bundles
// for ripple-keypairs); this module is the choreography around it.
//
// Key generation is distributed (Pedersen-style DKG, three exchanges in one round): nobody ever
// holds the whole secret. Round-2 shares are encrypted to each recipient with an ephemeral
// X25519 key it announced in round 1, whose authenticity is HotPocket's: NPL messages come
// signed by the node that sent them. A key is made when the cluster has none, and made afresh
// whenever the set of nodes changes — a share, unlike a signer on the ledger's signer list,
// cannot be revoked, so a departed host must be left holding a share of a key nobody accepts.
//
// Signing is FROST's two exchanges (commitments, then shares), fresh nonces every time, never
// stored: the process dies every round, and a nonce that is never written down cannot be used
// twice. The signers of a batch are the quorum with the lowest identifiers among the nodes
// that committed, so that nodes which saw slightly different commitment sets still agree on
// who signs; the rest only listen. A node that misses an exchange simply has no signature that
// round; the ones that saw the same votes produce byte-identical signatures, which is what
// lets a signature be voted.
//
// Liveness rules: key generation needs every node of the cluster in every exchange (a node
// that is down blocks it until Nomad replaces it, which changes the set of nodes and makes
// everyone re-key); after a failed attempt the nodes retry on an agreed schedule (every
// RETRY_ROUNDS rounds by ledger number), never on private backoffs that would keep them out of
// step for ever; and every election name is used once per process.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ed25519, ed25519_FROST: FROST } = require('@noble/curves/ed25519.js');

const KEY_FILE = 'everlink-key.json';
const VOTE_TIMEOUT_MS = 5000;      // transcontinental 7-node NPL exchanges (FROST runs at t=0ms with zero RPC stagger)
const RETRY_ROUNDS = 20;           // after a failed key generation (a node missing): try again after this many rounds
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const KEY_TIMEOUT_MS = 16000;     // the whole of ensure() must fit in the bridge's observe budget with room for the ledger

const hex = (u8) => Buffer.from(u8).toString('hex');
const bytes = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
const isHex = (s, len) => typeof s === 'string' && /^[0-9a-f]+$/i.test(s) && (len === undefined || s.length === len);

// Participant identifiers: the sorted node keys' positions, 1-based, in FROST's serialized form.
function identifierOf(members, nodeKey) {
  const i = members.indexOf(nodeKey);
  return i < 0 ? null : FROST.Identifier.fromNumber(i + 1);
}
function quorumOf(n, customQuorum = null) {
  if (Number.isInteger(customQuorum) && customQuorum >= 2 && customQuorum <= n) return customQuorum;
  return Math.max(2, Math.ceil((2 * n) / 3));
}
function sameMembers(a, b) { return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((k, i) => k === b[i]); }
// One vote per node: a node that votes twice in an election counts once (its first vote).
function uniqueBySender(votes) {
  const seen = new Set(); const out = [];
  for (const v of votes || []) { if (!v || typeof v.sender !== 'string' || seen.has(v.sender)) continue; seen.add(v.sender); out.push(v); }
  return out;
}
function withTimeout(promise, ms, label) {
  let timer;
  const gate = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: abandoned after ${ms} ms`)), ms); });
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer));
}

// Per-node file: what this node holds.
function loadKey(dir) {
  try {
    const k = JSON.parse(fs.readFileSync(path.join(dir, KEY_FILE), 'utf8'));
    if (!k || !Array.isArray(k.members) || !isHex(k.pub, 64) || !k.secret || !k.public) return null;
    return k;
  } catch (e) { return null; }
}
function saveKey(dir, key) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${KEY_FILE}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(key), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, KEY_FILE));
}

// FROST packages to and from JSON (hex strings).
function serRound1(p) { return { identifier: p.identifier, commitment: p.commitment.map(hex), proofOfKnowledge: hex(p.proofOfKnowledge) }; }
function deRound1(p) {
  if (!p || !isHex(p.identifier, 64) || !Array.isArray(p.commitment) || !p.commitment.every((c) => isHex(c, 64)) || !isHex(p.proofOfKnowledge, 128)) return null;
  return { identifier: p.identifier, commitment: p.commitment.map(bytes), proofOfKnowledge: bytes(p.proofOfKnowledge) };
}
function serPublic(p) { return { signers: p.signers, commitments: p.commitments.map(hex), verifyingShares: Object.fromEntries(Object.entries(p.verifyingShares).map(([k, v]) => [k, hex(v)])) }; }
function dePublic(p) { return { signers: p.signers, commitments: p.commitments.map(bytes), verifyingShares: Object.fromEntries(Object.entries(p.verifyingShares).map(([k, v]) => [k, bytes(v)])) }; }
function serSecret(s) { return { identifier: s.identifier, signingShare: hex(s.signingShare) }; }
function deSecret(s) { return { identifier: s.identifier, signingShare: bytes(s.signingShare) }; }

// Round-2 shares travel encrypted to their recipient: X25519 (ephemeral keys announced in
// round 1) -> HKDF-SHA256 -> AES-256-GCM. The info string binds the epoch and both parties.
function x25519Keys() {
  const kp = crypto.generateKeyPairSync('x25519');
  return { privateKey: kp.privateKey, pub: hex(kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)) };
}
function sharedKey(privateKey, peerPubHex, info) {
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(peerPubHex, 'hex')]), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey, publicKey });
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), info, 32));
}
function encrypt(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: hex(iv), ct: hex(ct), tag: hex(c.getAuthTag()) };
}
function decrypt(key, { iv, ct, tag }) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
  d.setAuthTag(Buffer.from(tag, 'hex'));
  return Buffer.concat([d.update(Buffer.from(ct, 'hex')), d.final()]);
}

class ThresholdKey {
  // dir: this node's directory outside consensus state. vote(name, data, { expected, timeoutMs })
  // -> [{ sender, data }] is the bridge's NPL election (everpocket's VoteContext in production,
  // the simulator's bus in tests); `sender` is the node's public key.
  constructor({ dir, quorum = null, log = () => {} }) {
    this.dir = dir;
    this.quorum = Number.isInteger(quorum) && quorum >= 2 ? quorum : null;
    this.log = log;
    this._failed = false;      // a generation failed in this process: retry only on the agreed schedule
    this._elections = new Set(); // election names used by this process (everpocket resolves a reused name with nothing)
  }

  // Every election name once per process: a second election under a name resolves with the
  // first one's leftover listener, i.e. with nothing.
  _vote(vote, name, data, opts) {
    if (this._elections.has(name)) throw new Error(`election ${name} already held by this process`);
    this._elections.add(name);
    return vote(name, data, opts);
  }

  held() { return loadKey(this.dir); }

  // The public half, in the form the core keeps and the ledger uses ("ED" + 64 hex).
  static fact(key) {
    return { pub: `ED${key.pub.toUpperCase()}`, epoch: key.epoch, members: key.members.slice(), threshold: key.public.signers.min };
  }

  // Called from the bridge's observe phase. Returns the key fact every node should vote into
  // state this round (the key this node holds, once everyone holds the same one), or null.
  async ensure(ctx, state, vote) {
    return withTimeout(this._ensure(ctx, state, vote), KEY_TIMEOUT_MS, 'threshold key');
  }

  async _ensure(ctx, state, vote) {
    const members = ctx.unl.list().map((n) => n.publicKey).slice().sort();
    if (!members.includes(ctx.publicKey)) return null;
    const n = members.length;
    if (n < 2) return null; // no threshold below two nodes
    const inState = state.thresholdKey || null;
    const key = this.held();
    const wantThreshold = quorumOf(n, this.quorum);
    // What this node holds is usable if it is for this set of nodes, meets the required BFT
    // threshold (e.g. 5-of-7, 2-of-3), and is not older than what the state already agreed on.
    const wrongThreshold = key && key.public && key.public.signers && key.public.signers.min !== wantThreshold;
    const stale = key && (wrongThreshold || (inState && (key.epoch < inState.epoch || (key.epoch === inState.epoch && `ED${key.pub.toUpperCase()}` !== inState.pub))));
    const usable = key && sameMembers(key.members, members) && !stale ? key : null;

    // Poll: does everyone hold the same key for this set of nodes?
    let votes;
    try { votes = await this._vote(vote, `everlink-key-${ctx.lclSeqNo}`, { held: usable ? { epoch: usable.epoch, pub: usable.pub } : null, members }, { expected: n, timeoutMs: VOTE_TIMEOUT_MS }); } catch (e) { votes = []; }
    votes = uniqueBySender(votes).filter((v) => members.includes(v.sender) && v.data && sameMembers(v.data.members, members));
    const heldBy = votes.filter((v) => v.data.held && isHex(v.data.held.pub, 64) && Number.isInteger(v.data.held.epoch));
    const agreed = usable && heldBy.length === n && heldBy.every((v) => v.data.held.pub === usable.pub && v.data.held.epoch === usable.epoch);
    if (agreed) {
      // Everyone holds it: the fact, if the state does not have it yet (or has an older one).
      if (inState && inState.pub === `ED${usable.pub.toUpperCase()}` && inState.epoch === usable.epoch && inState.threshold === wantThreshold) return null;
      return ThresholdKey.fact(usable);
    }
    if (votes.length < n) {
      // Not everyone answered: nothing can be generated; keep what is agreed in state.
      if (usable && !(inState && inState.pub === `ED${usable.pub.toUpperCase()}`)) return ThresholdKey.fact(usable);
      return null;
    }
    // Someone lacks the key, or the set of nodes changed: a fresh key, for everyone — at once
    // the first time, and on the agreed schedule after a failure, so that every node tries in
    // the same round.
    if (this._failed && ctx.lclSeqNo % RETRY_ROUNDS !== 0) return null;
    const epoch = 1 + Math.max(inState ? inState.epoch : 0, ...heldBy.map((v) => v.data.held.epoch), key ? key.epoch : 0, 0);
    try {
      const made = await this._generate(ctx, vote, members, epoch, wantThreshold);
      saveKey(this.dir, made);
      this._failed = false;
      this.log(`threshold key: epoch ${epoch} generated by ${n} nodes, quorum ${made.public.signers.min}, ED${made.pub.slice(0, 12)}…`);
      return ThresholdKey.fact(made);
    } catch (e) {
      this._failed = true;
      this.log(`threshold key: generation failed (${String(e && e.message ? e.message : e).slice(0, 120)}); next try when the ledger number is a multiple of ${RETRY_ROUNDS}`);
      return null;
    }
  }

  // The DKG: three exchanges. Every member must take part in every one, or it is abandoned.
  async _generate(ctx, vote, members, epoch, threshold = null) {
    const n = members.length;
    const signers = { min: quorumOf(n, threshold !== null ? threshold : this.quorum), max: n };
    const myId = identifierOf(members, ctx.publicKey);
    const r1 = FROST.DKG.round1(myId, signers);
    const enc = x25519Keys();
    const tag = `${epoch}-${ctx.lclSeqNo}`;
    try {
      // 1. commitments and proofs of knowledge, plus the encryption key for round 2
      const v1 = uniqueBySender(await this._vote(vote, `everlink-dkg1-${tag}`, { id: myId, pkg: serRound1(r1.public), enc: enc.pub }, { expected: n, timeoutMs: VOTE_TIMEOUT_MS }));
      const round1 = new Map(); // node key -> { pkg, enc }
      for (const v of v1) {
        const id = identifierOf(members, v.sender);
        if (!id || !v.data || v.data.id !== id || !isHex(v.data.enc, 64)) continue;
        const pkg = deRound1(v.data.pkg);
        if (!pkg || pkg.identifier !== id) continue;
        round1.set(v.sender, { pkg, enc: v.data.enc });
      }
      if (round1.size !== n) throw new Error(`round 1: ${round1.size} of ${n} nodes`);
      const others = members.filter((m) => m !== ctx.publicKey);
      const othersRound1 = others.map((m) => round1.get(m).pkg);
      // 2. a share for every other node, encrypted to it
      const r2 = FROST.DKG.round2(r1.secret, othersRound1);
      const shares = {};
      for (const m of others) {
        const theirId = identifierOf(members, m);
        const k = sharedKey(enc.privateKey, round1.get(m).enc, `everlink-dkg-${epoch}-${myId}-${theirId}`);
        shares[theirId] = encrypt(k, Buffer.from(r2[theirId].signingShare));
      }
      const v2 = uniqueBySender(await this._vote(vote, `everlink-dkg2-${tag}`, { id: myId, shares }, { expected: n, timeoutMs: VOTE_TIMEOUT_MS }));
      const received = [];
      for (const m of others) {
        const v = v2.find((x) => x.sender === m && x.data && x.data.id === identifierOf(members, m));
        if (!v || !v.data.shares || !v.data.shares[myId]) throw new Error(`round 2: no share from ${m.slice(0, 10)}`);
        const theirId = identifierOf(members, m);
        const k = sharedKey(enc.privateKey, round1.get(m).enc, `everlink-dkg-${epoch}-${theirId}-${myId}`);
        const plain = decrypt(k, v.data.shares[myId]);
        received.push({ identifier: theirId, signingShare: Uint8Array.from(plain) });
      }
      const key = FROST.DKG.round3(r1.secret, othersRound1, received);
      FROST.validateSecret(key.secret, key.public);
      const pub = hex(key.public.commitments[0]);
      // 3. everyone names the key it got; one key, or none
      const v3 = uniqueBySender(await this._vote(vote, `everlink-dkg3-${tag}`, { id: myId, pub }, { expected: n, timeoutMs: VOTE_TIMEOUT_MS }));
      const named = members.map((m) => { const v = v3.find((x) => x.sender === m); return v && v.data ? v.data.pub : null; });
      if (named.some((p) => p !== pub)) throw new Error('round 3: the nodes did not arrive at one key');
      return { epoch, members, identifier: myId, pub, public: serPublic(key.public), secret: serSecret(key.secret) };
    } finally {
      try { FROST.DKG.clean(r1.secret); } catch (e) { /* best effort */ }
    }
  }

  // Sign messages ({ id, msg: Buffer|Uint8Array }) with the key `fact` names (state.thresholdKey).
  // Resolves with { [id]: signature hex (64 bytes) } for every message the signers signed; a
  // message they could not sign this round is simply absent (the caller asks again next round).
  // Every node that saw the same exchanges returns the same signatures; a node without a share,
  // or outside the signing quorum, votes empty-handed and aggregates.
  async sign(ctx, fact, messages, vote) {
    if (!fact || !messages.length) return {};
    const key = this.held();
    const mine = key && `ED${key.pub.toUpperCase()}` === fact.pub ? key : null;
    const members = fact.members;
    const pubBytes = bytes(fact.pub.slice(2));
    const msgs = messages.map((m) => ({ id: String(m.id), msg: Uint8Array.from(m.msg) }));
    const batch = crypto.createHash('sha256').update(JSON.stringify(msgs.map((m) => [m.id, hex(m.msg)]))).digest('hex').slice(0, 16);
    const tag = `${ctx.lclSeqNo}-${batch}`;
    // 1. commitments (fresh nonces; a node without a share commits nothing and only listens)
    let nonces = null;
    let mineCommit = null;
    if (mine) {
      const secret = deSecret(mine.secret);
      nonces = msgs.map(() => FROST.commit(secret));
      mineCommit = nonces.map((g) => ({ h: hex(g.commitments.hiding), b: hex(g.commitments.binding) }));
    }
    // Every member votes in both exchanges — a node without a share, or outside the signing
    // quorum, votes empty-handed — so that an election is complete at exactly one vote per
    // member and never resolves early on a stray vote.
    const v1 = uniqueBySender(await this._vote(vote, `everlink-sign1-${tag}`, { id: mine ? mine.identifier : null, c: mineCommit }, { expected: members.length, timeoutMs: VOTE_TIMEOUT_MS }));
    const committed = []; // [{ sender, id, c }]
    for (const v of v1) {
      const id = identifierOf(members, v.sender);
      if (!id || !v.data || v.data.id !== id || !Array.isArray(v.data.c) || v.data.c.length !== msgs.length) continue;
      if (!v.data.c.every((c) => c && isHex(c.h, 64) && isHex(c.b, 64))) continue;
      committed.push({ sender: v.sender, id, c: v.data.c });
    }
    const min = fact.threshold;
    if (committed.length < min) { this.log(`sign lcl ${ctx.lclSeqNo}: ${committed.length} of ${min} needed commitments`); return {}; }
    // The signers: the quorum with the lowest identifiers among those that committed. Nodes that
    // saw one commitment more or less than the others still name the same quorum, unless the
    // difference is inside it — then there is no signature this round, and no harm.
    committed.sort((a, b) => (a.id < b.id ? -1 : 1));
    const signers = committed.slice(0, min);
    const lists = msgs.map((_, i) => signers.map((c) => ({ identifier: c.id, hiding: bytes(c.c[i].h), binding: bytes(c.c[i].b) })));
    const pub = mine ? dePublic(mine.public) : null;
    // 2. shares — the signers sign over the same commitment lists; everyone else votes nothing
    const amSigner = !!mine && signers.some((c) => c.sender === ctx.publicKey);
    let mineShares = null;
    if (amSigner) {
      const secret = deSecret(mine.secret);
      mineShares = msgs.map((m, i) => hex(FROST.signShare(secret, pub, nonces[i].nonces, lists[i], m.msg)));
    }
    const v2 = uniqueBySender(await this._vote(vote, `everlink-sign2-${tag}`, { id: mine ? mine.identifier : null, s: mineShares }, { expected: members.length, timeoutMs: VOTE_TIMEOUT_MS }));
    const shares = msgs.map(() => ({}));
    for (const v of v2) {
      const c = signers.find((x) => x.sender === v.sender);
      if (!c || !v.data || v.data.id !== c.id || !Array.isArray(v.data.s) || v.data.s.length !== msgs.length || !v.data.s.every((sh) => isHex(sh, 64))) continue;
      msgs.forEach((_, i) => { shares[i][c.id] = bytes(v.data.s[i]); });
    }
    // 3. aggregate: a node without the public package cannot verify shares one by one, but the
    //    aggregate is checked against the group key in every case, which is what matters.
    const out = {};
    msgs.forEach((m, i) => {
      if (Object.keys(shares[i]).length !== signers.length) return;
      try {
        const publicPkg = pub || this._publicFrom(fact, signers);
        const sig = FROST.aggregate(publicPkg, lists[i], m.msg, shares[i]);
        if (ed25519.verify(sig, m.msg, pubBytes)) out[m.id] = hex(sig);
      } catch (e) { this.log(`sign lcl ${ctx.lclSeqNo}: ${m.id}: ${String(e && e.message ? e.message : e).slice(0, 100)}`); }
    });
    return out;
  }

  // Without a share this node has no verifying shares to hand; aggregation only needs the group
  // key and the participant list, and the aggregate is verified against the group key after.
  _publicFrom(fact, committed) {
    const empty = {};
    for (const c of committed) empty[c.id] = bytes(fact.pub.slice(2));
    return { signers: { min: fact.threshold, max: fact.members.length }, commitments: [bytes(fact.pub.slice(2))], verifyingShares: empty };
  }
}

module.exports = { ThresholdKey, KEY_FILE, identifierOf, quorumOf };
