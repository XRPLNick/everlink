'use strict';

// Deterministic, sans-IO Dassie Settlement Hub v2 state machine for Evernode.
//
// Modeled directly on upstream `justmoon/dassie` (`crates/dassie-hub`,
// `spec/designs/settlement-hubs.md`, `spec/areas/hubs.md`):
//   * Zero wall-clock, zero RNG, zero network I/O — every transition is a pure function
//     of (state, rules, blockInput) so all n = 3f + 1 Evernode hosts compute byte-identical
//     state roots and payout sets.
//   * Bounded TigerStyle tables (maxAccounts, maxHolds, maxCommitmentsPerClaim <= 1024).
//   * Deadlines-first execution: `claim`, `redeem`, and `dispute` always run before ordinary
//     operations in each block so ordinary traffic can never crowd out expiring commitments.
//   * Protocol v2 holds: `claim` holds funds in a `waiting` window for `holdNoticeMs` so a
//     payer can `dispute` with the payee's signed `Release` (`spec/decisions/signed-rejects.md`).
//   * XRPL Escrow audit gate (`lsfDisableMaster`, `lsfRequireDest`, no RegularKey, exact
//     n = 3f + 1 / q = 2f + 1 SignerList, par un-frozen token trustline for RLUSD/DSUSD).
//   * Evernode integration: autonomous Xahau `EVR` lease renewals from hub fees, `reconfigure`
//     validator rotation on Nomad host churn (§8), and Last Will -> §9 Shutdown Payout Set.
//   * Supply Invariant asserted unconditionally after every single block.

const { Domain, toBuf, digestOf, canonicalJson, signDigest, verifyDigest } = require('./digest');
const {
  verifyCommitment, verifyClaim, verifyRelease, isFulfilledBy,
} = require('./promise');

const HUB_PROTOCOL_VERSION = 2;
const OPEN_MEMO_TYPE = 'https://dassie.land/hub/open/v1';
const OPEN_MEMO_TYPE_HEX = Buffer.from(OPEN_MEMO_TYPE, 'utf8').toString('hex').toUpperCase();
const XRPL_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const ZERO_ACCOUNT = 'rrrrrrrrrrrrrrrrrrrrrhoLvTp';
const MAX_COMMITMENTS_HARD_CAP = 1024;
const LSF_REQUIRE_DEST = 0x00020000;
const LSF_DISABLE_MASTER = 0x00100000;

function toBig(v, label = 'amount') {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new Error(`${label} must be non-negative`);
    return v;
  }
  const s = String(v);
  if (!/^[0-9]+$/.test(s)) throw new Error(`${label} must be an unsigned integer string`);
  return BigInt(s);
}
const str = (b) => BigInt(b).toString(10);

// ---- Rules & Terms Validation (`Terms::check`) ----------------------------------------------

function createHubRules({
  version = HUB_PROTOCOL_VERSION,
  schemeId = 'hub-xrpl-xrp',
  network = 'xrpl-mainnet',
  escrowAddress,
  asset = { kind: 'native', code: 'XRP', scale: 6 },
  validators = [],
  operationFee = '100',               // 0.0001 XRP per hub operation
  reserveShareBps = 2500,             // 25% of hub fees to reserve/hosting treasury; 75% to active validators
  accountReserve = '1500000',         // 1.5 XRP (>= leastPayout + payoutFee)
  minStartingBalance = '50000',       // 0.05 XRP initial fee runway for newly onboarded accounts
  holdReserve = '100000',             // 0.1 XRP per open hold
  leastPayout = '1000000',            // 1.0 XRP minimum payout on native XRP hub (covers new XRPL account reserve)
  payoutFee = '120',                  // covers multisig XRPL tx fee (12 * (n + 2))
  xrplBaseFeeDrops = '12',
  maxPacketHoldMs = 30000,
  holdNoticeMs = 45000,               // must exceed maxPacketHoldMs
  marginMs = 5000,                    // M shaved off Prepare expiry for commitment expiry
  reconfigureNoticeMs = 60000,
  shutdownNoticeMs = 60000,
  maxAccounts = 4096,
  maxHolds = 8192,
  maxHoldsPerAccount = 64,
  maxCommitmentsPerClaim = 1024,
  // Evernode autonomous hosting parameters (Xahau EVR)
  evrTreasuryAddress = null,
  evrIssuer = 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8',
  leaseExtendAheadMoments = 2,
  leaseExtendMoments = 24,
  lastWillSec = 1800,
} = {}) {
  if (version !== HUB_PROTOCOL_VERSION) throw new Error(`unsupported hub version: ${version}`);
  if (!XRPL_ADDR_RE.test(String(escrowAddress || ''))) throw new Error('escrowAddress must be a valid XRPL r-address');
  if (!Array.isArray(validators) || validators.length < 4) throw new Error('hub requires at least 4 validators (n = 3f + 1)');
  const n = validators.length;
  if ((n - 1) % 3 !== 0) throw new Error(`validator count ${n} must satisfy n = 3f + 1 (4, 7, 10, ...)`);
  const f = (n - 1) / 3;
  const quorum = 2 * f + 1;

  const seenPubs = new Set();
  const seenEscrowKeys = new Set();
  const normValidators = validators.map((v, idx) => {
    const pubHex = toBuf(v.publicKey || v.consensusKey, 32, `validator[${idx}].publicKey`).toString('hex');
    if (seenPubs.has(pubHex)) throw new Error(`duplicate validator consensus key: ${pubHex}`);
    seenPubs.add(pubHex);
    const escrowAccount = String(v.escrowAccount || '');
    if (!XRPL_ADDR_RE.test(escrowAccount)) throw new Error(`validator[${idx}].escrowAccount invalid`);
    if (escrowAccount === escrowAddress) throw new Error('validator escrowAccount cannot equal hub escrowAddress');
    if (seenEscrowKeys.has(escrowAccount)) throw new Error(`duplicate validator escrowAccount: ${escrowAccount}`);
    seenEscrowKeys.add(escrowAccount);
    return {
      index: idx,
      publicKey: pubHex,
      escrowAccount,
      endpoint: String(v.endpoint || ''),
      host: v.host ? String(v.host) : null,
      domain: v.domain ? String(v.domain) : null,
      ip: v.ip ? String(v.ip) : null,
    };
  });

  const opFee = toBig(operationFee, 'operationFee');
  const acctRes = toBig(accountReserve, 'accountReserve');
  const minStart = toBig(minStartingBalance, 'minStartingBalance');
  const hRes = toBig(holdReserve, 'holdReserve');
  const minPay = toBig(leastPayout, 'leastPayout');
  const payFee = toBig(payoutFee, 'payoutFee');
  const baseFee = toBig(xrplBaseFeeDrops, 'xrplBaseFeeDrops');

  const isToken = asset && asset.kind === 'token';
  if (isToken) {
    if (!asset.code || !XRPL_ADDR_RE.test(String(asset.issuer || ''))) throw new Error('token hub requires valid asset.code and asset.issuer');
    if (minPay <= 0n) throw new Error('token hub leastPayout must be > 0');
  } else {
    if (minPay < 1_000_000n) throw new Error('XRP hub leastPayout must be >= 1,000,000 drops (XRPL base reserve)');
    const minMultisigFee = baseFee * BigInt(n + 2);
    if (payFee < minMultisigFee) throw new Error(`XRP hub payoutFee (${payFee}) below multisig fee (${minMultisigFee})`);
  }
  if (acctRes < minPay + payFee) throw new Error('accountReserve must be >= leastPayout + payoutFee');
  if (holdNoticeMs <= maxPacketHoldMs) throw new Error('holdNoticeMs must exceed maxPacketHoldMs');
  if (maxCommitmentsPerClaim < 1 || maxCommitmentsPerClaim > MAX_COMMITMENTS_HARD_CAP) {
    throw new Error(`maxCommitmentsPerClaim must be in 1..${MAX_COMMITMENTS_HARD_CAP}`);
  }
  if (reserveShareBps < 0 || reserveShareBps > 10000) throw new Error('reserveShareBps must be in 0..10000');

  const rulesObj = {
    version,
    schemeId,
    network,
    escrowAddress,
    asset: isToken
      ? { kind: 'token', code: String(asset.code), issuer: String(asset.issuer), scale: Number(asset.scale ?? 6) }
      : { kind: 'native', code: String(asset.code || 'XRP'), scale: Number(asset.scale ?? 6) },
    n,
    f,
    quorum,
    validators: normValidators,
    operationFee: str(opFee),
    reserveShareBps: Number(reserveShareBps),
    accountReserve: str(acctRes),
    minStartingBalance: str(minStart),
    minNewAccount: str(acctRes + minStart),
    holdReserve: str(hRes),
    leastPayout: str(minPay),
    payoutFee: str(payFee),
    xrplBaseFeeDrops: str(baseFee),
    maxPacketHoldMs: Number(maxPacketHoldMs),
    holdNoticeMs: Number(holdNoticeMs),
    marginMs: Number(marginMs),
    reconfigureNoticeMs: Number(reconfigureNoticeMs),
    shutdownNoticeMs: Number(shutdownNoticeMs),
    maxAccounts: Number(maxAccounts),
    maxHolds: Number(maxHolds),
    maxHoldsPerAccount: Number(maxHoldsPerAccount),
    maxCommitmentsPerClaim: Number(maxCommitmentsPerClaim),
    evrTreasuryAddress: evrTreasuryAddress || null,
    evrIssuer,
    leaseExtendAheadMoments: Number(leaseExtendAheadMoments),
    leaseExtendMoments: Number(leaseExtendMoments),
    lastWillSec: Number(lastWillSec),
  };

  const hubId = digestOf(Domain.Rules, [Buffer.from(canonicalJson(rulesObj), 'utf8')]);
  return Object.freeze({ ...rulesObj, hubId, hubIdHex: hubId.toString('hex') });
}

// ---- Member Operation Signing & Verification ------------------------------------------------

function memberOperationDigest(hubId, { account, sequence, maxFee, op }) {
  const payload = canonicalJson({
    account: Number(account),
    sequence: str(toBig(sequence, 'sequence')),
    maxFee: str(toBig(maxFee, 'maxFee')),
    op,
  });
  return digestOf(Domain.Operation, [toBuf(hubId, 32, 'hubId'), Buffer.from(payload, 'utf8')]);
}

function signMemberOperation({ hubId, account, sequence, maxFee, op, privateKey }) {
  const digest = memberOperationDigest(hubId, { account, sequence, maxFee, op });
  const signature = signDigest(digest, privateKey).toString('hex');
  return {
    account: Number(account),
    sequence: str(toBig(sequence, 'sequence')),
    maxFee: str(toBig(maxFee, 'maxFee')),
    op,
    signature,
  };
}

function verifyMemberOperation(hubId, signedOp, publicKeyHex) {
  if (!signedOp || typeof signedOp !== 'object' || typeof signedOp.signature !== 'string') return false;
  try {
    const digest = memberOperationDigest(hubId, signedOp);
    return verifyDigest(digest, Buffer.from(signedOp.signature, 'hex'), Buffer.from(publicKeyHex, 'hex'));
  } catch (e) {
    return false;
  }
}

// ---- Initial State & Supply Invariant -------------------------------------------------------

function initialHubState(rules) {
  const validatorBalances = {};
  for (const v of rules.validators) validatorBalances[v.publicKey] = '0';
  return {
    hubId: rules.hubIdHex,
    version: rules.version,
    height: 0,
    timestamp: 0,
    stateRoot: '0'.repeat(64),
    blockHash: '0'.repeat(64),
    validators: rules.validators.map((v) => ({ ...v })),
    quorum: rules.quorum,
    nextAccountNumber: 1,
    nextHoldNumber: 1,
    accounts: {},            // accountNumber (string) -> { number, publicKey, balance, reserve, disbursal, sequence, closing }
    accountByKey: {},        // publicKeyHex -> accountNumber
    holds: {},               // holdNumber (string) -> hold record
    escrow: {
      address: rules.escrowAddress,
      verified: false,
      issues: ['escrow not yet audited on XRPL'],
      balance: '0',          // total hub-accounted balance backing liabilities (in hub asset units)
      reserve: '0',          // escrow XRPL ledger reserve (never backs member balances)
      nextSequence: 1,
      creditedDeposits: {},  // txHash -> true
      pendingWithdrawals: {}, // escrowSequence (string) -> withdrawal record
      pendingReconfigSeq: null,
    },
    reserveAccount: '0',
    validatorBalances,
    reconfigure: null,       // { validators, quorum, announcedTs, effectiveTs, signerListSeq }
    shutdown: null,          // { reason, announcedTs, finalizeTs, finalized, payoutSet: [...] }
    evernode: {
      evrBalance: '0',
      leaseDeadlineMs: null,
      leases: {},            // nodePubkey -> { lastExtendHeight }
      lastWillTriggered: false,
    },
    stats: {
      blocks: 0,
      deposits: 0,
      operations: 0,
      redeems: 0,
      claims: 0,
      disputes: 0,
      withdrawals: 0,
      leaseRenewals: 0,
    },
  };
}

function computeSupplySummary(state) {
  let accountsTotal = 0n;
  for (const a of Object.values(state.accounts)) {
    accountsTotal += toBig(a.balance) + toBig(a.reserve);
  }
  let holdsTotal = 0n;
  for (const h of Object.values(state.holds)) {
    holdsTotal += toBig(h.remaining) + toBig(h.waiting) + toBig(h.reserve);
  }
  let pendingWithdrawalsTotal = 0n;
  for (const w of Object.values(state.escrow.pendingWithdrawals)) {
    pendingWithdrawalsTotal += toBig(w.amount);
  }
  let validatorsTotal = 0n;
  for (const bal of Object.values(state.validatorBalances)) {
    validatorsTotal += toBig(bal);
  }
  const reserveAccount = toBig(state.reserveAccount);
  const totalLiabilities = accountsTotal + holdsTotal + pendingWithdrawalsTotal + validatorsTotal + reserveAccount;
  const escrowBacking = toBig(state.escrow.balance);
  return {
    accountsTotal: str(accountsTotal),
    holdsTotal: str(holdsTotal),
    pendingWithdrawalsTotal: str(pendingWithdrawalsTotal),
    validatorsTotal: str(validatorsTotal),
    reserveAccount: str(reserveAccount),
    totalLiabilities: str(totalLiabilities),
    escrowBacking: str(escrowBacking),
    ok: totalLiabilities <= escrowBacking,
  };
}

function assertSupplyInvariant(state) {
  const s = computeSupplySummary(state);
  if (!s.ok) {
    throw new Error(`SUPPLY INVARIANT VIOLATED at height ${state.height}: liabilities=${s.totalLiabilities} > escrowBacking=${s.escrowBacking}`);
  }
  return s;
}

// Deterministic Merkle state root (`Domain.StateLeaf` / `Domain.StateNode`).
function computeStateRoot(state) {
  const leaves = [];
  const pushLeaf = (k, obj) => {
    leaves.push(digestOf(Domain.StateLeaf, [Buffer.from(`${k}:`, 'utf8'), Buffer.from(canonicalJson(obj), 'utf8')]));
  };
  pushLeaf('meta', {
    hubId: state.hubId, version: state.version, height: state.height,
    reserveAccount: state.reserveAccount, quorum: state.quorum,
    escrowBalance: state.escrow.balance, nextSeq: state.escrow.nextSequence,
  });
  for (const k of Object.keys(state.accounts).sort((a, b) => Number(a) - Number(b))) {
    pushLeaf(`acct:${k}`, state.accounts[k]);
  }
  for (const k of Object.keys(state.holds).sort((a, b) => Number(a) - Number(b))) {
    pushLeaf(`hold:${k}`, state.holds[k]);
  }
  for (const k of Object.keys(state.escrow.pendingWithdrawals).sort((a, b) => Number(a) - Number(b))) {
    pushLeaf(`wd:${k}`, state.escrow.pendingWithdrawals[k]);
  }
  for (const k of Object.keys(state.validatorBalances).sort()) {
    pushLeaf(`val:${k}`, state.validatorBalances[k]);
  }
  let level = leaves;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(digestOf(Domain.StateNode, [left, right]));
    }
    level = next;
  }
  return level[0].toString('hex');
}

// ---- Escrow Audit Helper --------------------------------------------------------------------

function verifyEscrowAudit(audit, rules, activeValidators, activeQuorum) {
  const issues = [];
  if (!audit || audit.exists === false) {
    issues.push('escrow account does not exist on XRPL');
    return { ok: false, issues };
  }
  if (!audit.masterDisabled) issues.push('escrow master key is not disabled (lsfDisableMaster required)');
  if (!audit.requireDest) issues.push('escrow RequireDest is not set (lsfRequireDest required)');
  if (audit.regularKey) issues.push('escrow must not have a RegularKey');
  const expectedSigners = activeValidators.map((v) => v.escrowAccount).sort();
  const actualEntries = Array.isArray(audit.signerEntries) ? audit.signerEntries : [];
  const actualSigners = actualEntries
    .filter((e) => Number(e.weight ?? e.SignerWeight ?? 1) === 1)
    .map((e) => String(e.account || e.Account || ''))
    .sort();
  if (Number(audit.signerQuorum) !== Number(activeQuorum)) {
    issues.push(`escrow SignerQuorum ${audit.signerQuorum || 0} !== required ${activeQuorum}`);
  }
  if (actualSigners.length !== expectedSigners.length || !expectedSigners.every((a, i) => a === actualSigners[i])) {
    issues.push('escrow SignerList does not match active hub validators');
  }
  if (rules.asset.kind === 'token') {
    const tl = audit.trustLine;
    if (!tl || !tl.exists) issues.push(`token hub escrow missing ${rules.asset.code} trustline`);
    else {
      if (tl.frozen) issues.push('token hub escrow trustline is frozen');
      if (tl.qualityIn && Number(tl.qualityIn) !== 0) issues.push('token hub trustline qualityIn must be par');
      if (tl.qualityOut && Number(tl.qualityOut) !== 0) issues.push('token hub trustline qualityOut must be par');
    }
  }
  return { ok: issues.length === 0, issues };
}

function isValidDisbursal(to, rules) {
  if (!to || typeof to !== 'object') return false;
  const addr = String(to.address || '');
  if (!XRPL_ADDR_RE.test(addr)) return false;
  if (addr === rules.escrowAddress || addr === ZERO_ACCOUNT) return false;
  if (to.tag !== undefined && to.tag !== null) {
    if (!Number.isInteger(to.tag) || to.tag < 0 || to.tag > 0xffffffff) return false;
  }
  return true;
}

function isDeadlineOp(signedOp) {
  const t = signedOp && signedOp.op && signedOp.op.t;
  return t === 'claim' || t === 'redeem' || t === 'dispute';
}

// ---- Deterministic Block Execution ----------------------------------------------------------

function processHubBlock(state, rules, {
  timestamp,
  voters = null,          // array of active validator publicKeyHex strings who voted for this block
  escrowAudit = null,     // BFT-voted XRPL escrow state
  deposits = [],          // BFT-voted XRPL deposits: [{ hash, tag, amount, memoType, memoData, sender }]
  withdrawals = [],       // BFT-voted XRPL withdrawal outcomes: [{ escrowSequence, delivered, txFee }]
  reconfigAppliedSeq = null,
  validatorOps = [],      // BFT-agreed validator ops: [{ t: 'reconfigure', ... } | { t: 'shutdown', reason }]
  memberOps = [],         // Member signed operations: [SignedMemberOperation]
  evernodeLease = null,   // BFT-voted Xahau Evernode lease fact: { evrBalance, deadlineMs, nodes: [...] }
} = {}) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts < state.timestamp) throw new Error('block timestamp must be monotonic');
  state.height += 1;
  state.timestamp = ts;
  state.stats.blocks += 1;

  const receipts = [];
  const xrplIntents = [];
  const xahauIntents = [];
  const log = [];
  let blockFees = 0n;

  const isToken = rules.asset.kind === 'token';
  const defaultTxFee = isToken ? 0n : toBig(rules.xrplBaseFeeDrops) * BigInt(state.validators.length + 2);
  const feeFreeExits = !!(state.reconfigure && ts >= state.reconfigure.announcedTs && ts < state.reconfigure.effectiveTs);

  const queueXrplPayment = ({ destination, tag = null, amount, kind, account = null, payoutFee = 0n }) => {
    const seq = state.escrow.nextSequence++;
    const tx = {
      TransactionType: 'Payment',
      Account: rules.escrowAddress,
      Destination: destination,
      Sequence: seq,
      Amount: isToken
        ? { currency: rules.asset.code, issuer: rules.asset.issuer, value: (Number(amount) / (10 ** rules.asset.scale)).toFixed(rules.asset.scale).replace(/\.?0+$/, '') }
        : str(amount),
      Fee: str(toBig(rules.xrplBaseFeeDrops) * BigInt(state.validators.length + 2)),
    };
    if (tag !== null && tag !== undefined) tx.DestinationTag = Number(tag);
    state.escrow.pendingWithdrawals[String(seq)] = {
      escrowSequence: seq,
      kind,
      account,
      destination,
      tag: tag === undefined ? null : tag,
      amount: str(amount),
      payoutFee: str(payoutFee),
      height: state.height,
    };
    xrplIntents.push({ kind, escrowSequence: seq, tx });
    return seq;
  };

  // 1. Update XRPL Escrow audit.
  if (escrowAudit) {
    const verdict = verifyEscrowAudit(escrowAudit, rules, state.validators, state.quorum);
    state.escrow.verified = verdict.ok;
    state.escrow.issues = verdict.issues;
    if (escrowAudit.reserve !== undefined && escrowAudit.reserve !== null) {
      state.escrow.reserve = str(toBig(escrowAudit.reserve));
    }
    if (escrowAudit.nextSequence && Number(escrowAudit.nextSequence) > state.escrow.nextSequence && !Object.keys(state.escrow.pendingWithdrawals).length) {
      state.escrow.nextSequence = Number(escrowAudit.nextSequence);
    }
    if (!verdict.ok) log.push(`escrow audit failed: ${verdict.issues.join('; ')}`);
  }

  // 2. Apply Evernode Xahau lease fact: autonomous EVR renewals & Last Will -> Shutdown.
  if (evernodeLease) {
    if (evernodeLease.evrBalance !== undefined) state.evernode.evrBalance = String(evernodeLease.evrBalance);
    if (typeof evernodeLease.deadlineMs === 'number') state.evernode.leaseDeadlineMs = evernodeLease.deadlineMs;
    const nodes = Array.isArray(evernodeLease.nodes) ? evernodeLease.nodes : [];
    const momentMs = Number(evernodeLease.momentMs) || 3600000;
    const aheadMs = rules.leaseExtendAheadMoments * momentMs;

    if (!state.shutdown && rules.leaseExtendAheadMoments > 0 && nodes.length) {
      const due = nodes
        .filter((n) => typeof n.expiresAt === 'number' && !n.maxReached && (n.expiresAt - ts) <= aheadMs)
        .sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1));
      for (const n of due) {
        const rec = state.evernode.leases[n.id] || { lastExtendHeight: 0 };
        if (rec.lastExtendHeight && (state.height - rec.lastExtendHeight) < 3) continue;
        const costPerMoment = Number(n.leaseAmount || 0);
        const evrAvail = Number(state.evernode.evrBalance || 0);
        let moments = rules.leaseExtendMoments;
        if (costPerMoment > 0) moments = Math.min(moments, Math.floor(evrAvail / costPerMoment + 1e-9));
        if (moments >= 1) {
          rec.lastExtendHeight = state.height;
          state.evernode.leases[n.id] = rec;
          state.stats.leaseRenewals += 1;
          xahauIntents.push({ kind: 'extend', node: n.id, host: n.host || null, moments });
          log.push(`evernode: renewing lease for ${String(n.id).slice(0, 10)} by ${moments} moments`);
          break; // one lease renewal per block
        }
      }
    }

    // Last Will: if Evernode quorum lease runway falls within lastWillSec, trigger orderly Hub Shutdown!
    if (
      !state.shutdown && rules.lastWillSec > 0
      && typeof state.evernode.leaseDeadlineMs === 'number'
      && (state.evernode.leaseDeadlineMs - ts) <= rules.lastWillSec * 1000
    ) {
      state.evernode.lastWillTriggered = true;
      state.shutdown = {
        reason: 'evernode last will: hosting runway below safety margin',
        announcedTs: ts,
        finalizeTs: ts + rules.shutdownNoticeMs,
        finalized: false,
        payoutSet: [],
      };
      log.push(`shutdown triggered by Evernode Last Will (finalize at ${state.shutdown.finalizeTs})`);
    }
  }

  // 3. Reconcile XRPL withdrawal & reconfigure outcomes.
  for (const w of withdrawals || []) {
    const key = String(w.escrowSequence);
    const rec = state.escrow.pendingWithdrawals[key];
    if (!rec) continue;
    delete state.escrow.pendingWithdrawals[key];
    const amt = toBig(rec.amount);
    const txFee = isToken ? 0n : (w.txFee !== undefined ? toBig(w.txFee) : defaultTxFee);
    if (w.delivered) {
      const resBal = toBig(state.reserveAccount);
      const feeFromHub = resBal >= txFee ? txFee : resBal;
      state.escrow.balance = str(toBig(state.escrow.balance) - amt - feeFromHub);
      state.reserveAccount = str(resBal - feeFromHub);
      if (rec.kind === 'close' && rec.account !== null) {
        const acct = state.accounts[String(rec.account)];
        if (acct) {
          delete state.accountByKey[acct.publicKey];
          delete state.accounts[String(rec.account)];
        }
      }
    } else {
      // Failed (`tec`): sequence consumed + txFee spent, funds returned to account.
      const resBal = toBig(state.reserveAccount);
      const feeFromHub = resBal >= txFee ? txFee : resBal;
      state.escrow.balance = str(toBig(state.escrow.balance) - feeFromHub);
      state.reserveAccount = str(resBal - feeFromHub);
      if (rec.account !== null && state.accounts[String(rec.account)]) {
        const acct = state.accounts[String(rec.account)];
        if (rec.kind === 'close') {
          acct.closing = false;
          const ar = toBig(rules.accountReserve);
          const lock = amt >= ar ? ar : amt;
          acct.reserve = str(lock);
          acct.balance = str(toBig(acct.balance) + (amt - lock));
        } else {
          acct.balance = str(toBig(acct.balance) + amt);
        }
      } else {
        // Refund of an unknown/bad deposit failed -> stays in reserveAccount.
        state.reserveAccount = str(toBig(state.reserveAccount) + amt);
      }
    }
  }

  if (reconfigAppliedSeq !== null && state.escrow.pendingReconfigSeq === Number(reconfigAppliedSeq)) {
    state.escrow.pendingReconfigSeq = null;
    if (!isToken) {
      const resBal = toBig(state.reserveAccount);
      const feeFromHub = resBal >= defaultTxFee ? defaultTxFee : resBal;
      state.escrow.balance = str(toBig(state.escrow.balance) - feeFromHub);
      state.reserveAccount = str(resBal - feeFromHub);
    }
  }

  // 4. Mature hold waiting claims (`Protocol v2`) and scheduled hold reductions.
  for (const hId of Object.keys(state.holds).sort((a, b) => Number(a) - Number(b))) {
    const h = state.holds[hId];
    if (toBig(h.waiting) > 0n && h.waitingReleaseAt && ts >= h.waitingReleaseAt) {
      const payAmt = toBig(h.waiting);
      const payee = state.accounts[String(h.payee)];
      if (payee) payee.balance = str(toBig(payee.balance) + payAmt);
      else state.reserveAccount = str(toBig(state.reserveAccount) + payAmt);
      h.waiting = '0';
      h.waitingReleaseAt = 0;
      for (const rec of Object.values(h.claimedSeqs)) {
        if (rec.status === 'waiting') rec.status = 'paid';
      }
    }
    if (h.pendingReduce && ts >= h.pendingReduce.readyAt) {
      const want = toBig(h.pendingReduce.amount);
      const avail = toBig(h.remaining);
      const take = want <= avail ? want : avail;
      h.remaining = str(avail - take);
      h.pendingReduce = null;
      const payer = state.accounts[String(h.payer)];
      if (payer) payer.balance = str(toBig(payer.balance) + take);
      if (toBig(h.remaining) === 0n && toBig(h.waiting) === 0n) {
        if (payer) payer.balance = str(toBig(payer.balance) + toBig(h.reserve));
        delete state.holds[hId];
      }
    }
  }

  // 5. Apply scheduled validator reconfiguration once its notice period completes (§8).
  if (state.reconfigure && !state.reconfigure.applied && ts >= state.reconfigure.effectiveTs) {
    const rc = state.reconfigure;
    const seq = state.escrow.nextSequence++;
    state.escrow.pendingReconfigSeq = seq;
    const tx = {
      TransactionType: 'SignerListSet',
      Account: rules.escrowAddress,
      Sequence: seq,
      SignerQuorum: rc.quorum,
      SignerEntries: rc.validators.map((v) => ({ SignerEntry: { Account: v.escrowAccount, SignerWeight: 1 } })),
      Fee: str(toBig(rules.xrplBaseFeeDrops) * BigInt(state.validators.length + 2)),
    };
    xrplIntents.push({ kind: 'reconfigure', escrowSequence: seq, tx });
    state.validators = rc.validators.map((v) => ({ ...v }));
    state.quorum = rc.quorum;
    for (const v of state.validators) {
      if (state.validatorBalances[v.publicKey] === undefined) state.validatorBalances[v.publicKey] = '0';
    }
    rc.applied = true;
    rc.signerListSeq = seq;
    log.push(`reconfigure applied at height ${state.height}: ${state.validators.length} validators, quorum ${state.quorum} (escrow seq ${seq})`);
    state.reconfigure = null;
  }

  // 6. Validator operations (`reconfigure`, `shutdown`).
  for (const vop of validatorOps || []) {
    if (!vop || typeof vop !== 'object') continue;
    if (vop.t === 'shutdown' && !state.shutdown) {
      state.shutdown = {
        reason: String(vop.reason || 'validator quorum shutdown'),
        announcedTs: ts,
        finalizeTs: ts + rules.shutdownNoticeMs,
        finalized: false,
        payoutSet: [],
      };
      log.push(`shutdown announced: ${state.shutdown.reason} (finalize at ${state.shutdown.finalizeTs})`);
    } else if (vop.t === 'reconfigure' && !state.shutdown && !state.reconfigure) {
      const nextVals = Array.isArray(vop.validators) ? vop.validators : [];
      const n = nextVals.length;
      if (n >= 4 && (n - 1) % 3 === 0) {
        const f = (n - 1) / 3;
        const quorum = Number(vop.quorum) || (2 * f + 1);
        if (quorum === 2 * f + 1) {
          state.reconfigure = {
            validators: nextVals.map((v, idx) => ({
              index: idx,
              publicKey: toBuf(v.publicKey, 32, 'validator.publicKey').toString('hex'),
              escrowAccount: String(v.escrowAccount),
              endpoint: String(v.endpoint || ''),
              host: v.host || null,
              domain: v.domain || null,
              ip: v.ip || null,
            })),
            quorum,
            announcedTs: ts,
            effectiveTs: ts + Number(vop.noticeMs ?? rules.reconfigureNoticeMs),
            applied: false,
            signerListSeq: null,
          };
          log.push(`reconfigure announced: ${n} validators, quorum ${quorum}, effective at ${state.reconfigure.effectiveTs}`);
        }
      }
    }
  }

  // 7. Attest XRPL deposits (only once escrow verified and hub not shut down).
  if (state.escrow.verified && (!state.shutdown || !state.shutdown.finalized)) {
    for (const dep of deposits || []) {
      if (!dep || !dep.hash || state.escrow.creditedDeposits[dep.hash]) continue;
      let amt;
      try { amt = toBig(dep.amount); } catch (e) { continue; }
      if (amt <= 0n) continue;
      state.escrow.creditedDeposits[dep.hash] = true;
      state.escrow.balance = str(toBig(state.escrow.balance) + amt);
      state.stats.deposits += 1;

      const tag = Number(dep.tag ?? 0);
      const refundDeposit = (reason) => {
        const pFee = toBig(rules.payoutFee);
        if (dep.sender && XRPL_ADDR_RE.test(dep.sender) && dep.sender !== rules.escrowAddress && amt >= toBig(rules.leastPayout) + pFee) {
          state.reserveAccount = str(toBig(state.reserveAccount) + pFee);
          queueXrplPayment({ destination: dep.sender, amount: amt - pFee, kind: 'refund', payoutFee: pFee });
          log.push(`deposit ${dep.hash} refunded (${reason})`);
        } else {
          state.reserveAccount = str(toBig(state.reserveAccount) + amt);
          log.push(`deposit ${dep.hash} absorbed into reserve (${reason}; below refund threshold)`);
        }
      };

      if (state.shutdown) { refundDeposit('hub shutting down'); continue; }

      if (tag === 0) {
        const memoOk = dep.memoType === OPEN_MEMO_TYPE || String(dep.memoType || '').toUpperCase() === OPEN_MEMO_TYPE_HEX;
        const keyHex = typeof dep.memoData === 'string' && /^[0-9a-fA-F]{64}$/.test(dep.memoData) ? dep.memoData.toLowerCase() : null;
        if (!memoOk || !keyHex) { refundDeposit('tag 0 missing valid dassie open memo'); continue; }
        if (state.accountByKey[keyHex]) { refundDeposit('account key already exists'); continue; }
        if (Object.keys(state.accounts).length >= rules.maxAccounts) { refundDeposit('maxAccounts reached'); continue; }
        if (amt < toBig(rules.minNewAccount)) { refundDeposit('below minNewAccount'); continue; }
        const num = state.nextAccountNumber++;
        const acctRes = toBig(rules.accountReserve);
        state.accounts[String(num)] = {
          number: num,
          publicKey: keyHex,
          balance: str(amt - acctRes),
          reserve: str(acctRes),
          disbursal: null,
          sequence: 0,
          closing: false,
        };
        state.accountByKey[keyHex] = num;
        log.push(`account #${num} opened by deposit ${dep.hash} (+${amt - acctRes}, reserve ${acctRes})`);
      } else {
        const acct = state.accounts[String(tag)];
        if (!acct || acct.closing) { refundDeposit(`unknown or closing account #${tag}`); continue; }
        acct.balance = str(toBig(acct.balance) + amt);
        log.push(`account #${tag} credited +${amt} by deposit ${dep.hash}`);
      }
    }
  }

  // 8. Member operations — DEADLINES FIRST (`claim`, `redeem`, `dispute`), then ordinary ops (§7).
  const orderedOps = [
    ...(memberOps || []).filter(isDeadlineOp),
    ...(memberOps || []).filter((o) => !isDeadlineOp(o)),
  ];

  const holdsOwnedBy = (acctNum) => Object.values(state.holds).filter((h) => h.payer === acctNum).length;
  const hasAnyHold = (acctNum) => Object.values(state.holds).some((h) => h.payer === acctNum || h.payee === acctNum);
  const hasPendingWithdrawal = (acctNum) => Object.values(state.escrow.pendingWithdrawals).some((w) => w.account === acctNum);

  for (const signedOp of orderedOps) {
    const opId = digestOf(Domain.OperationId, [Buffer.from(canonicalJson(signedOp), 'utf8')]).toString('hex');
    const fail = (error) => {
      receipts.push({ opId, account: signedOp && signedOp.account, ok: false, error, height: state.height });
    };
    if (!state.escrow.verified) { fail('escrow not verified on XRPL'); continue; }
    if (state.shutdown && state.shutdown.finalized) { fail('hub shutdown finalized'); continue; }
    if (!signedOp || !signedOp.op || typeof signedOp.op.t !== 'string') { fail('malformed operation'); continue; }
    const acct = state.accounts[String(signedOp.account)];
    if (!acct || acct.closing) { fail('unknown or closing account'); continue; }
    if (!verifyMemberOperation(rules.hubId, signedOp, acct.publicKey)) { fail('invalid operation signature'); continue; }

    let seq; let maxFee;
    try { seq = toBig(signedOp.sequence, 'sequence'); maxFee = toBig(signedOp.maxFee, 'maxFee'); } catch (e) { fail('bad sequence or maxFee'); continue; }
    if (seq !== BigInt(acct.sequence) + 1n) { fail(`expected sequence ${acct.sequence + 1}`); continue; }

    const op = signedOp.op;
    // During shutdown notice, only `redeem`, `claim`, `dispute`, and `setDisbursal` are allowed (§9).
    if (state.shutdown && !['redeem', 'claim', 'dispute', 'setDisbursal'].includes(op.t)) {
      fail('hub is shutting down');
      continue;
    }
    // New account must set disbursal address before any other operation (§5).
    if (!acct.disbursal && op.t !== 'setDisbursal') {
      fail('account must call setDisbursal before other operations');
      continue;
    }

    const opFee = (feeFreeExits && (op.t === 'withdraw' || op.t === 'close')) ? 0n : toBig(rules.operationFee);
    if (opFee > maxFee) { fail(`operation fee ${opFee} exceeds maxFee ${maxFee}`); continue; }
    if (toBig(acct.balance) < opFee) { fail('insufficient balance for operation fee'); continue; }

    // Commit sequence + fee deduction; validate op body before mutating balances.
    let err = null;
    let detail = {};
    const balAfterFee = toBig(acct.balance) - opFee;

    switch (op.t) {
      case 'setDisbursal': {
        if (!isValidDisbursal(op.to, rules)) { err = 'invalid disbursal destination'; break; }
        acct.disbursal = { address: op.to.address, tag: op.to.tag === undefined ? null : op.to.tag };
        break;
      }
      case 'transfer': {
        const dst = state.accounts[String(op.to)];
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!dst || dst.closing || dst.number === acct.number) { err = 'invalid destination account'; break; }
        if (amt <= 0n || balAfterFee < amt) { err = 'insufficient balance'; break; }
        acct.balance = str(balAfterFee - amt);
        dst.balance = str(toBig(dst.balance) + amt);
        break;
      }
      case 'pay': {
        const keyHex = typeof op.key === 'string' && /^[0-9a-fA-F]{64}$/.test(op.key) ? op.key.toLowerCase() : null;
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!keyHex) { err = 'pay requires 32-byte hex Ed25519 key'; break; }
        if (state.accountByKey[keyHex]) { err = 'key already has an account'; break; }
        if (Object.keys(state.accounts).length >= rules.maxAccounts) { err = 'maxAccounts reached'; break; }
        if (amt < toBig(rules.minNewAccount)) { err = `pay amount below minNewAccount (${rules.minNewAccount})`; break; }
        if (balAfterFee < amt) { err = 'insufficient balance'; break; }
        const num = state.nextAccountNumber++;
        const acctRes = toBig(rules.accountReserve);
        acct.balance = str(balAfterFee - amt);
        state.accounts[String(num)] = {
          number: num,
          publicKey: keyHex,
          balance: str(amt - acctRes),
          reserve: str(acctRes),
          disbursal: null,
          sequence: 0,
          closing: false,
        };
        state.accountByKey[keyHex] = num;
        detail = { createdAccount: num };
        break;
      }
      case 'holdOpen': {
        const payee = state.accounts[String(op.payee)];
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!payee || payee.closing || payee.number === acct.number) { err = 'invalid payee'; break; }
        if (amt <= 0n) { err = 'hold amount must be positive'; break; }
        if (Object.keys(state.holds).length >= rules.maxHolds) { err = 'maxHolds reached'; break; }
        if (holdsOwnedBy(acct.number) >= rules.maxHoldsPerAccount) { err = 'maxHoldsPerAccount reached'; break; }
        const hRes = toBig(rules.holdReserve);
        if (balAfterFee < amt + hRes) { err = 'insufficient balance for hold + reserve'; break; }
        const hNum = state.nextHoldNumber++;
        acct.balance = str(balAfterFee - amt - hRes);
        state.holds[String(hNum)] = {
          number: hNum,
          payer: acct.number,
          payee: payee.number,
          remaining: str(amt),
          reserve: str(hRes),
          waiting: '0',
          waitingReleaseAt: 0,
          redeemedTotal: '0',
          redeemedThrough: '0',
          pendingReduce: null,
          claimedSeqs: {}, // seqStr -> { amount, expiry, status: 'waiting'|'paid'|'disputed' }
        };
        detail = { hold: hNum };
        break;
      }
      case 'holdFund': {
        const h = state.holds[String(op.hold)];
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!h || h.payer !== acct.number) { err = 'hold not owned by signer'; break; }
        if (amt <= 0n || balAfterFee < amt) { err = 'insufficient balance'; break; }
        acct.balance = str(balAfterFee - amt);
        h.remaining = str(toBig(h.remaining) + amt);
        break;
      }
      case 'holdReduce': {
        const h = state.holds[String(op.hold)];
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!h || h.payer !== acct.number) { err = 'hold not owned by signer'; break; }
        if (amt <= 0n || amt > toBig(h.remaining)) { err = 'reduce exceeds remaining hold'; break; }
        acct.balance = str(balAfterFee);
        h.pendingReduce = { amount: str(amt), readyAt: ts + rules.holdNoticeMs };
        detail = { readyAt: h.pendingReduce.readyAt };
        break;
      }
      case 'holdRelease': {
        const h = state.holds[String(op.hold)];
        if (!h || h.payee !== acct.number) { err = 'only payee may release hold'; break; }
        if (toBig(h.waiting) > 0n) { err = 'cannot release hold while claims are waiting'; break; }
        acct.balance = str(balAfterFee);
        const payer = state.accounts[String(h.payer)];
        const ret = toBig(h.remaining) + toBig(h.reserve);
        if (payer) payer.balance = str(toBig(payer.balance) + ret);
        delete state.holds[String(h.number)];
        break;
      }
      case 'redeem': {
        const sc = op.signedClaim;
        if (!sc || !sc.value) { err = 'missing signedClaim'; break; }
        const h = state.holds[String(sc.value.hold)];
        if (!h || h.payee !== acct.number) { err = 'hold not payable to signer'; break; }
        const payer = state.accounts[String(h.payer)];
        if (!payer || !verifyClaim(sc, rules.hubId, payer.publicKey)) { err = 'invalid claim signature'; break; }
        const total = toBig(sc.value.total);
        const through = toBig(sc.value.through);
        const prevTotal = toBig(h.redeemedTotal);
        const prevThrough = toBig(h.redeemedThrough);
        if (total < prevTotal || through < prevThrough) { err = 'claim must be monotonic in total and through'; break; }
        const deltaTotal = total - prevTotal;

        let waitingUpToW = 0n;
        let paidUpToW = 0n;
        for (const [sKey, rec] of Object.entries(h.claimedSeqs)) {
          if (BigInt(sKey) <= through) {
            if (rec.status === 'waiting') waitingUpToW += toBig(rec.amount);
            else if (rec.status === 'paid') paidUpToW += toBig(rec.amount);
          }
        }
        const alreadyTaken = waitingUpToW + paidUpToW;
        const needFromRemaining = deltaTotal > alreadyTaken ? (deltaTotal - alreadyTaken) : 0n;
        if (needFromRemaining > toBig(h.remaining)) { err = 'redeem exceeds hold remaining'; break; }

        // Pay waiting claims up to W immediately + net new delta from remaining.
        h.waiting = str(toBig(h.waiting) - waitingUpToW);
        if (toBig(h.waiting) === 0n) h.waitingReleaseAt = 0;
        h.remaining = str(toBig(h.remaining) - needFromRemaining);
        const credited = waitingUpToW + needFromRemaining;
        acct.balance = str(balAfterFee + credited);
        h.redeemedTotal = str(total);
        h.redeemedThrough = str(through);
        for (const sKey of Object.keys(h.claimedSeqs)) {
          if (BigInt(sKey) <= through) delete h.claimedSeqs[sKey];
        }
        state.stats.redeems += 1;
        detail = { credited: str(credited), remaining: h.remaining };
        break;
      }
      case 'claim': {
        const h = state.holds[String(op.hold)];
        const items = Array.isArray(op.fulfilled) ? op.fulfilled : [];
        if (!h || h.payee !== acct.number) { err = 'hold not payable to signer'; break; }
        if (!items.length || items.length > rules.maxCommitmentsPerClaim) { err = 'invalid fulfilled count'; break; }
        const payer = state.accounts[String(h.payer)];
        if (!payer) { err = 'payer missing'; break; }
        const prevThrough = toBig(h.redeemedThrough);

        let totalTake = 0n;
        const accepted = [];
        const seenSeq = new Set();
        for (const item of items) {
          if (!item || !item.commitment || !item.commitment.value || !item.fulfillment) { err = 'malformed fulfilled item'; break; }
          const c = item.commitment.value;
          if (String(c.hold) !== String(h.number)) { err = 'commitment hold mismatch'; break; }
          const cSeq = toBig(c.sequence);
          const cAmt = toBig(c.amount);
          const cExp = toBig(c.expiry);
          const sKey = str(cSeq);
          if (cSeq <= prevThrough || h.claimedSeqs[sKey] || seenSeq.has(sKey)) { err = `commitment seq ${sKey} already redeemed or claimed`; break; }
          if (BigInt(ts) >= cExp) { err = `commitment seq ${sKey} expired`; break; }
          if (!verifyCommitment(item.commitment, rules.hubId, payer.publicKey)) { err = `invalid commitment signature at seq ${sKey}`; break; }
          if (!isFulfilledBy(c, item.fulfillment)) { err = `fulfillment does not match condition at seq ${sKey}`; break; }
          seenSeq.add(sKey);
          totalTake += cAmt;
          accepted.push({ sKey, amount: str(cAmt), expiry: str(cExp) });
        }
        if (err) break;
        if (Object.keys(h.claimedSeqs).length + accepted.length > rules.maxCommitmentsPerClaim) { err = 'hold claimedSeqs table full'; break; }
        if (totalTake > toBig(h.remaining)) { err = 'claim exceeds remaining hold'; break; }

        acct.balance = str(balAfterFee);
        h.remaining = str(toBig(h.remaining) - totalTake);
        h.waiting = str(toBig(h.waiting) + totalTake);
        h.waitingReleaseAt = ts + rules.holdNoticeMs;
        for (const a of accepted) {
          h.claimedSeqs[a.sKey] = { amount: a.amount, expiry: a.expiry, status: 'waiting' };
        }
        state.stats.claims += 1;
        detail = { claimed: str(totalTake), waitingReleaseAt: h.waitingReleaseAt };
        break;
      }
      case 'dispute': {
        const h = state.holds[String(op.hold)];
        const releases = Array.isArray(op.releases) ? op.releases : [];
        if (!h || h.payer !== acct.number) { err = 'only payer may dispute hold claims'; break; }
        if (!releases.length) { err = 'dispute requires at least one signed release'; break; }
        const payee = state.accounts[String(h.payee)];
        if (!payee) { err = 'payee missing'; break; }
        const prevThrough = toBig(h.redeemedThrough);

        let returned = 0n;
        const toRefund = [];
        for (const sr of releases) {
          if (!sr || !sr.value || String(sr.value.hold) !== String(h.number)) { err = 'release hold mismatch'; break; }
          if (!verifyRelease(sr, rules.hubId, payee.publicKey)) { err = 'invalid release signature'; break; }
          const sKey = str(toBig(sr.value.sequence));
          const rExp = str(toBig(sr.value.expiry));
          if (BigInt(sKey) <= prevThrough) continue;
          const rec = h.claimedSeqs[sKey];
          if (rec && rec.status === 'waiting' && rec.expiry === rExp) {
            toRefund.push(sKey);
            returned += toBig(rec.amount);
          }
        }
        if (err) break;
        acct.balance = str(balAfterFee);
        for (const sKey of toRefund) {
          h.claimedSeqs[sKey].amount = '0';
          h.claimedSeqs[sKey].status = 'disputed';
        }
        h.waiting = str(toBig(h.waiting) - returned);
        if (toBig(h.waiting) === 0n) h.waitingReleaseAt = 0;
        h.remaining = str(toBig(h.remaining) + returned);
        state.stats.disputes += 1;
        detail = { disputedReturned: str(returned), disputedCount: toRefund.length };
        break;
      }
      case 'withdraw': {
        let amt; try { amt = toBig(op.amount); } catch (e) { err = 'bad amount'; break; }
        if (!isValidDisbursal(op.to, rules)) { err = 'invalid withdrawal destination'; break; }
        const pFee = toBig(rules.payoutFee);
        if (amt < toBig(rules.leastPayout)) { err = `withdrawal below leastPayout (${rules.leastPayout})`; break; }
        if (balAfterFee < amt + pFee) { err = 'insufficient balance for withdrawal + payoutFee'; break; }
        acct.balance = str(balAfterFee - amt - pFee);
        state.reserveAccount = str(toBig(state.reserveAccount) + pFee);
        const escrowSeq = queueXrplPayment({ destination: op.to.address, tag: op.to.tag, amount: amt, kind: 'withdraw', account: acct.number, payoutFee: pFee });
        state.stats.withdrawals += 1;
        detail = { escrowSequence: escrowSeq };
        break;
      }
      case 'close': {
        if (hasAnyHold(acct.number) || hasPendingWithdrawal(acct.number)) { err = 'cannot close account with active holds or pending withdrawals'; break; }
        const totalOut = balAfterFee + toBig(acct.reserve);
        if (op.closeTo && op.closeTo.account !== undefined) {
          const dst = state.accounts[String(op.closeTo.account)];
          if (!dst || dst.closing || dst.number === acct.number) { err = 'invalid close target account'; break; }
          dst.balance = str(toBig(dst.balance) + totalOut);
          delete state.accountByKey[acct.publicKey];
          delete state.accounts[String(acct.number)];
          detail = { closedToAccount: dst.number, amount: str(totalOut) };
        } else if (op.closeTo && op.closeTo.ledger) {
          if (!isValidDisbursal(op.closeTo.ledger, rules)) { err = 'invalid close ledger destination'; break; }
          const pFee = toBig(rules.payoutFee);
          if (totalOut < toBig(rules.leastPayout) + pFee) { err = 'account total below leastPayout + payoutFee'; break; }
          const payAmt = totalOut - pFee;
          acct.balance = '0';
          acct.reserve = '0';
          acct.closing = true;
          state.reserveAccount = str(toBig(state.reserveAccount) + pFee);
          const escrowSeq = queueXrplPayment({ destination: op.closeTo.ledger.address, tag: op.closeTo.ledger.tag, amount: payAmt, kind: 'close', account: acct.number, payoutFee: pFee });
          state.stats.withdrawals += 1;
          detail = { escrowSequence: escrowSeq, amount: str(payAmt) };
        } else {
          err = 'close requires closeTo.account or closeTo.ledger';
        }
        break;
      }
      default:
        err = `unknown operation: ${op.t}`;
    }

    if (err) {
      fail(err);
      continue;
    }
    if (op.t === 'setDisbursal' || op.t === 'holdOpen' || op.t === 'holdFund' || op.t === 'holdReduce' || op.t === 'holdRelease' || op.t === 'redeem' || op.t === 'claim' || op.t === 'dispute' || op.t === 'withdraw' || op.t === 'transfer' || op.t === 'pay') {
      if (op.t === 'setDisbursal') acct.balance = str(balAfterFee);
    }
    if (state.accounts[String(signedOp.account)]) {
      state.accounts[String(signedOp.account)].sequence = Number(seq);
    }
    blockFees += opFee;
    state.stats.operations += 1;
    receipts.push({ opId, account: signedOp.account, ok: true, height: state.height, ...detail });
  }

  // 9. Distribute block fees between reserveAccount (hosting/escrow gas) and active voting validators (§7).
  if (blockFees > 0n) {
    const reserveCut = (blockFees * BigInt(rules.reserveShareBps)) / 10000n;
    const valPool = blockFees - reserveCut;
    state.reserveAccount = str(toBig(state.reserveAccount) + reserveCut);
    const activeVoters = (Array.isArray(voters) && voters.length
      ? voters.filter((pk) => state.validatorBalances[pk] !== undefined)
      : state.validators.map((v) => v.publicKey)).sort();
    if (activeVoters.length > 0 && valPool > 0n) {
      const share = valPool / BigInt(activeVoters.length);
      const rem = valPool - share * BigInt(activeVoters.length);
      for (const pk of activeVoters) {
        state.validatorBalances[pk] = str(toBig(state.validatorBalances[pk]) + share);
      }
      if (rem > 0n) state.reserveAccount = str(toBig(state.reserveAccount) + rem);
    } else if (valPool > 0n) {
      state.reserveAccount = str(toBig(state.reserveAccount) + valPool);
    }
  }

  // 10. Finalize Shutdown Payout Set once shutdownNoticeMs has elapsed (§9).
  if (state.shutdown && !state.shutdown.finalized && ts >= state.shutdown.finalizeTs) {
    // Return all remaining holds + hold reserves to payers; pay out any waiting claims to payees.
    for (const hId of Object.keys(state.holds).sort((a, b) => Number(a) - Number(b))) {
      const h = state.holds[hId];
      const waitAmt = toBig(h.waiting);
      if (waitAmt > 0n) {
        const payee = state.accounts[String(h.payee)];
        if (payee) payee.balance = str(toBig(payee.balance) + waitAmt);
        else state.reserveAccount = str(toBig(state.reserveAccount) + waitAmt);
      }
      const retAmt = toBig(h.remaining) + toBig(h.reserve);
      const payer = state.accounts[String(h.payer)];
      if (payer) payer.balance = str(toBig(payer.balance) + retAmt);
      else state.reserveAccount = str(toBig(state.reserveAccount) + retAmt);
      delete state.holds[hId];
    }

    const pFee = toBig(rules.payoutFee);
    const minPay = toBig(rules.leastPayout);
    const payoutSet = [];
    for (const acctKey of Object.keys(state.accounts).sort((a, b) => Number(a) - Number(b))) {
      const acct = state.accounts[acctKey];
      if (acct.closing || !acct.disbursal) continue;
      const total = toBig(acct.balance) + toBig(acct.reserve);
      if (total < minPay + pFee) continue;
      const payAmt = total - pFee;
      acct.balance = '0';
      acct.reserve = '0';
      acct.closing = true;
      state.reserveAccount = str(toBig(state.reserveAccount) + pFee);
      const seq = queueXrplPayment({
        destination: acct.disbursal.address,
        tag: acct.disbursal.tag,
        amount: payAmt,
        kind: 'shutdown-payout',
        account: acct.number,
        payoutFee: pFee,
      });
      payoutSet.push({ account: acct.number, destination: acct.disbursal.address, tag: acct.disbursal.tag, amount: str(payAmt), escrowSequence: seq });
    }
    state.shutdown.finalized = true;
    state.shutdown.payoutSet = payoutSet;
    state.shutdown.payoutSetHash = digestOf(Domain.Result, [Buffer.from(canonicalJson(payoutSet), 'utf8')]).toString('hex');
    log.push(`shutdown finalized at height ${state.height}: ${payoutSet.length} deterministic payout(s) sequenced`);
  }

  // 11. Assert Supply Invariant unconditionally & update Merkle state root and block hash.
  const supply = assertSupplyInvariant(state);
  state.stateRoot = computeStateRoot(state);
  state.blockHash = digestOf(Domain.Block, [
    rules.hubId,
    Buffer.from(canonicalJson({ height: state.height, timestamp: state.timestamp, prev: state.blockHash, stateRoot: state.stateRoot }), 'utf8'),
  ]).toString('hex');

  return {
    height: state.height,
    blockHash: state.blockHash,
    stateRoot: state.stateRoot,
    supply,
    receipts,
    xrplIntents,
    xahauIntents,
    log,
  };
}

function makeOpenDepositMemo(publicKeyHex) {
  const key = String(publicKeyHex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('publicKeyHex must be 64 hex characters (32-byte Ed25519 pubkey)');
  return [{
    Memo: {
      MemoType: OPEN_MEMO_TYPE_HEX,
      MemoData: key.toUpperCase(),
    },
  }];
}

module.exports = {
  HUB_PROTOCOL_VERSION,
  OPEN_MEMO_TYPE,
  OPEN_MEMO_TYPE_HEX,
  LSF_REQUIRE_DEST,
  LSF_DISABLE_MASTER,
  createHubRules,
  memberOperationDigest,
  signMemberOperation,
  verifyMemberOperation,
  initialHubState,
  computeSupplySummary,
  assertSupplyInvariant,
  computeStateRoot,
  verifyEscrowAudit,
  processHubBlock,
  makeOpenDepositMemo,
};
