'use strict';

// HotPocket consensus-round runner & Evernode Dual-Ledger Bridge (XRPL Escrow + Xahau EVR)
// for running an Autonomous Dassie Settlement Hub v2 on a 7-host (n = 3f + 1, q = 2f + 1)
// Evernode cluster.

const fs = require('fs');
const path = require('path');
const kp = require('ripple-keypairs');
const { Domain, digestOf, canonicalJson, generateHubKeypair, signDigest, verifyDigest } = require('./digest');
const {
  OPEN_MEMO_TYPE,
  OPEN_MEMO_TYPE_HEX,
  LSF_REQUIRE_DEST,
  LSF_DISABLE_MASTER,
  createHubRules,
  initialHubState,
  computeSupplySummary,
  processHubBlock,
} = require('./ledger');
const { busFor, quorumMajority, canonical } = require('../../contract/src/adapters/npl-vote');
const { iouValueToUnits, decodeXrplCurrencyCode } = require('../../contract/src/core/amounts');
const { SimCluster, SimClient, events, edKeys } = require('../../sim/hotpocket-sim');
const { MockXahau } = require('../../sim/mock-xahau');

const STATE_FILE = 'hub-state.json';

// ---- Validator Quorum Signing for Hub Governance Ops (`reconfigure` / `shutdown`) -----------

function validatorOpDigest(hubId, op) {
  return digestOf(Domain.Vote, [
    Buffer.isBuffer(hubId) ? hubId : Buffer.from(String(hubId), 'hex'),
    Buffer.from(canonicalJson(op), 'utf8'),
  ]);
}

function signValidatorOp(hubId, op, validatorKeypairs) {
  const d = validatorOpDigest(hubId, op);
  const signatures = {};
  for (const v of validatorKeypairs) {
    signatures[v.publicKeyHex || Buffer.from(v.publicKey).toString('hex')] = signDigest(d, v.privateKey).toString('hex');
  }
  return { op, signatures };
}

function verifyValidatorOpQuorum(hubId, signedVop, activeValidators, quorum) {
  if (!signedVop || !signedVop.op || !signedVop.signatures || typeof signedVop.signatures !== 'object') return false;
  const activeSet = new Set(activeValidators.map((v) => v.publicKey));
  const d = validatorOpDigest(hubId, signedVop.op);
  let valid = 0;
  for (const [pubHex, sigHex] of Object.entries(signedVop.signatures)) {
    if (!activeSet.has(pubHex)) continue;
    if (verifyDigest(d, Buffer.from(String(sigHex), 'hex'), Buffer.from(pubHex, 'hex'))) {
      valid += 1;
    }
  }
  return valid >= Number(quorum);
}

// ---- HotPocket State Persistence & Read Queries ---------------------------------------------

function loadState(stateDir, rules) {
  const file = path.join(stateDir, STATE_FILE);
  if (!fs.existsSync(file)) return initialHubState(rules);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveState(stateDir, state) {
  const file = path.join(stateDir, STATE_FILE);
  fs.writeFileSync(file, JSON.stringify(state));
}

function answerQuery(state, rules, req) {
  if (!req || typeof req !== 'object') return { t: 'error', error: 'bad request' };
  switch (req.t) {
    case 'info':
      return {
        t: 'info',
        hubId: state.hubId,
        version: state.version,
        schemeId: rules.schemeId,
        network: rules.network,
        asset: rules.asset,
        height: state.height,
        timestamp: state.timestamp,
        stateRoot: state.stateRoot,
        blockHash: state.blockHash,
        validatorCount: state.validators.length,
        quorum: state.quorum,
        escrow: {
          address: state.escrow.address,
          verified: state.escrow.verified,
          issues: state.escrow.issues,
          balance: state.escrow.balance,
          reserve: state.escrow.reserve,
          nextSequence: state.escrow.nextSequence,
          pendingWithdrawals: Object.keys(state.escrow.pendingWithdrawals).length,
        },
        reserveAccount: state.reserveAccount,
        reconfigure: state.reconfigure,
        shutdown: state.shutdown,
        evernode: state.evernode,
        supply: computeSupplySummary(state),
        stats: state.stats,
      };
    case 'account': {
      let acct = null;
      if (req.number !== undefined && req.number !== null) acct = state.accounts[String(req.number)] || null;
      else if (req.key) {
        const num = state.accountByKey[String(req.key).toLowerCase()];
        if (num !== undefined) acct = state.accounts[String(num)] || null;
      }
      return { t: 'account', account: acct };
    }
    case 'hold':
      return { t: 'hold', hold: state.holds[String(req.number)] || null };
    case 'payout_set':
      return {
        t: 'payout_set',
        shutdown: state.shutdown,
        payoutSet: state.shutdown ? state.shutdown.payoutSet : [],
        payoutSetHash: state.shutdown ? state.shutdown.payoutSetHash || null : null,
      };
    case 'supply':
      return { t: 'supply', ...computeSupplySummary(state) };
    case 'rules':
      return { t: 'rules', rules: { ...rules, hubId: rules.hubIdHex } };
    default:
      return { t: 'error', error: `unknown query: ${req.t}` };
  }
}

// ---- HotPocket Contract Handler (`runHubRound`) ---------------------------------------------

async function runHubRound(ctx, { stateDir, rules, bridge = null, logger = null } = {}) {
  const state = loadState(stateDir, rules);

  if (ctx.readonly) {
    for (const user of ctx.users.list()) {
      for (const input of user.inputs) {
        const raw = (await ctx.users.read(input)).toString('utf8');
        let req;
        try { req = JSON.parse(raw); } catch (e) { await user.send(JSON.stringify({ t: 'error', error: 'invalid json' })); continue; }
        await user.send(JSON.stringify(answerQuery(state, rules, req)));
      }
    }
    return;
  }

  // Deterministic input collection sorted by HotPocket user publicKey.
  const memberOps = [];
  const opSubmitter = []; // parallel array of user publicKey for receipt routing
  const validatorOps = [];
  const vopSubmitters = [];
  const inlineQueries = [];

  const sortedUsers = ctx.users.list().slice().sort((a, b) => (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0));
  for (const user of sortedUsers) {
    for (const input of user.inputs) {
      const raw = (await ctx.users.read(input)).toString('utf8');
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { continue; }
      if (!msg || typeof msg !== 'object') continue;
      if (msg.t === 'op' && msg.signedOp) {
        memberOps.push(msg.signedOp);
        opSubmitter.push(user.publicKey);
      } else if (msg.t === 'vop' && msg.op) {
        const ok = verifyValidatorOpQuorum(rules.hubId, msg, state.validators, state.quorum);
        vopSubmitters.push({ userPub: user.publicKey, ok, type: msg.op.t });
        if (ok) validatorOps.push(msg.op);
      } else if (['info', 'account', 'hold', 'payout_set', 'supply', 'rules'].includes(msg.t)) {
        inlineQueries.push({ userPub: user.publicKey, req: msg });
      }
    }
  }

  // BFT NPL observation of XRPL Escrow + Xahau Evernode leases.
  const obs = bridge ? await bridge.observe(ctx, state) : null;

  // Execute pure deterministic Dassie Settlement Hub v2 block transition.
  const res = processHubBlock(state, rules, {
    timestamp: ctx.timestamp,
    voters: obs ? obs.voters : null,
    escrowAudit: obs ? obs.escrowAudit : null,
    deposits: obs ? obs.deposits : [],
    withdrawals: obs ? obs.withdrawals : [],
    reconfigAppliedSeq: obs ? obs.reconfigAppliedSeq : null,
    validatorOps,
    memberOps,
    evernodeLease: obs ? obs.evernodeLease : null,
  });

  if (logger && res.log.length) {
    for (const line of res.log) logger(`[hub #${res.height}] ${line}`);
  }

  // Persist deterministic state before emitting external intents.
  saveState(stateDir, state);

  // Submit multisigned XRPL intents and Xahau EVR lease renewals via the bridge.
  if (bridge && (res.xrplIntents.length || res.xahauIntents.length)) {
    await bridge.submit(ctx, state, res.xrplIntents, res.xahauIntents);
  }

  // Map receipts back to submitting users deterministically (ordered by opId match).
  // Note: `processHubBlock` executes deadline ops before ordinary ops, so match by opId!
  const submitterByOpId = new Map();
  for (let i = 0; i < memberOps.length; i++) {
    const id = digestOf(Domain.OperationId, [Buffer.from(canonicalJson(memberOps[i]), 'utf8')]).toString('hex');
    if (!submitterByOpId.has(id)) submitterByOpId.set(id, []);
    submitterByOpId.get(id).push(opSubmitter[i]);
  }
  for (const r of res.receipts) {
    const queue = submitterByOpId.get(r.opId);
    const targetPub = queue && queue.length ? queue.shift() : null;
    if (targetPub) {
      const u = ctx.users.find(targetPub);
      if (u) await u.send(JSON.stringify({ t: 'receipt', ...r }));
    }
  }
  for (const v of vopSubmitters) {
    const u = ctx.users.find(v.userPub);
    if (u) await u.send(JSON.stringify({ t: 'vop_receipt', ok: v.ok, op: v.type, height: res.height }));
  }
  for (const q of inlineQueries) {
    const u = ctx.users.find(q.userPub);
    if (u) await u.send(JSON.stringify(answerQuery(state, rules, q.req)));
  }

  return res;
}

// ---- Simulated Evernode Dual-Ledger Bridge (XRPL Escrow + Xahau EVR Leases) -----------------

function parseDepositMemo(memos) {
  if (!Array.isArray(memos) || !memos.length) return { memoType: null, memoData: null };
  const first = memos[0] && (memos[0].Memo || memos[0]);
  if (!first) return { memoType: null, memoData: null };
  const rawType = String(first.MemoType || first.type || '');
  const rawData = String(first.MemoData || first.data || '');
  const memoType = rawType.toUpperCase() === OPEN_MEMO_TYPE_HEX ? OPEN_MEMO_TYPE : rawType;
  return { memoType, memoData: rawData.toLowerCase() };
}

class SimHubBridge {
  constructor({
    mockXrpl,
    mockXahau = null,
    rules,
    voteTimeoutMs = 1500,
    evrTreasuryAddress = null,
    xrplReserveDrops = '2000000',
  }) {
    this.mockXrpl = mockXrpl;
    this.mockXahau = mockXahau;
    this.rules = rules;
    this.voteTimeoutMs = voteTimeoutMs;
    this.evrTreasuryAddress = evrTreasuryAddress || rules.evrTreasuryAddress || null;
    this.xrplReserveDrops = String(xrplReserveDrops);
    this._closedXrplAtLcl = 0;
    this._closedXahauAtLcl = 0;
    this.escrowTrustLineOverride = null; // optional test hook for token hubs (RLUSD/DSUSD)
  }

  _extractAmount(rawAmt) {
    if (this.rules.asset.kind === 'native') {
      return typeof rawAmt === 'string' && /^[0-9]+$/.test(rawAmt) ? rawAmt : null;
    }
    if (rawAmt && typeof rawAmt === 'object' && rawAmt.currency && rawAmt.issuer && rawAmt.value !== undefined) {
      if (decodeXrplCurrencyCode(rawAmt.currency) !== decodeXrplCurrencyCode(this.rules.asset.code)) return null;
      if (rawAmt.issuer !== this.rules.asset.issuer) return null;
      return iouValueToUnits(String(rawAmt.value), this.rules.asset.scale).toString(10);
    }
    return null;
  }

  _observeLocal(ctx, state) {
    // Advance mock ledgers once per consensus round so previously submitted intents validate cleanly.
    if (this.mockXrpl && this._closedXrplAtLcl < ctx.lclSeqNo) {
      this._closedXrplAtLcl = ctx.lclSeqNo;
      this.mockXrpl.close();
    }
    if (this.mockXahau && this._closedXahauAtLcl < ctx.lclSeqNo) {
      this._closedXahauAtLcl = ctx.lclSeqNo;
      this.mockXahau.close();
    }

    const escrowAddr = this.rules.escrowAddress;
    const info = this.mockXrpl.accountInfo(escrowAddr);
    const flags = info ? Number(info.flags || 0) : 0;
    const sl = info && info.signerList ? info.signerList : null;
    const escrowAudit = info
      ? {
          exists: true,
          masterDisabled: (flags & LSF_DISABLE_MASTER) !== 0,
          requireDest: (flags & LSF_REQUIRE_DEST) !== 0,
          regularKey: info.regularKey || null,
          signerQuorum: sl ? Number(sl.SignerQuorum || 0) : 0,
          signerEntries: sl && Array.isArray(sl.SignerEntries)
            ? sl.SignerEntries.map((e) => ({
                account: String((e.SignerEntry || e).Account || ''),
                weight: Number((e.SignerEntry || e).SignerWeight ?? 1),
              })).sort((a, b) => (a.account < b.account ? -1 : 1))
            : [],
          reserve: this.xrplReserveDrops,
          ...(this.rules.asset.kind === 'token'
            ? { trustLine: this.escrowTrustLineOverride || { exists: true, frozen: false, qualityIn: 0, qualityOut: 0 } }
            : {}),
        }
      : { exists: false };

    const txs = this.mockXrpl.accountTx(escrowAddr, 1);
    const deposits = [];
    const withdrawals = [];
    let reconfigAppliedSeq = null;

    for (const item of txs) {
      const tx = item.tx;
      const resultCode = item.meta && item.meta.TransactionResult;
      if (tx.TransactionType === 'Payment' && tx.Destination === escrowAddr && resultCode === 'tesSUCCESS') {
        if (!state.escrow.creditedDeposits[tx.hash]) {
          const amt = this._extractAmount(item.meta.delivered_amount ?? tx.Amount);
          if (amt) {
            const { memoType, memoData } = parseDepositMemo(tx.Memos);
            deposits.push({
              hash: tx.hash,
              tag: Number(tx.DestinationTag ?? 0),
              amount: amt,
              memoType,
              memoData,
              sender: tx.Account,
            });
          }
        }
      } else if (tx.TransactionType === 'Payment' && tx.Account === escrowAddr && tx.Sequence !== undefined) {
        if (state.escrow.pendingWithdrawals[String(tx.Sequence)]) {
          withdrawals.push({
            escrowSequence: Number(tx.Sequence),
            delivered: resultCode === 'tesSUCCESS',
            txFee: String(tx.Fee || 0),
          });
        }
      } else if (tx.TransactionType === 'SignerListSet' && tx.Account === escrowAddr && tx.Sequence !== undefined) {
        if (state.escrow.pendingReconfigSeq === Number(tx.Sequence) && resultCode === 'tesSUCCESS') {
          reconfigAppliedSeq = Number(tx.Sequence);
        }
      }
    }

    let evernodeLease = null;
    if (this.mockXahau && this.evrTreasuryAddress) {
      const unlKeys = ctx.unl.list().map((n) => n.publicKey).sort();
      const nodes = [];
      let momentMs = 3600000;
      for (const pk of unlKeys) {
        const lease = this.mockXahau.leases.get(pk);
        if (!lease) continue;
        momentMs = lease.momentMs || momentMs;
        nodes.push({
          id: pk,
          host: lease.host,
          expiresAt: lease.expiresAt,
          leaseAmount: lease.evrPerMoment,
          maxReached: !!lease.refuse,
        });
      }
      // Quorum lease deadline: the instant fewer than `state.quorum` hosts remain alive.
      // With n = 7 and q = 5, losing the 3rd host drops alive count to 4 < 5, so sorted ascending
      // index (n - q) = 2 is the exact quorum runway deadline!
      let deadlineMs = null;
      if (nodes.length >= state.quorum) {
        const expiries = nodes.map((n) => n.expiresAt).sort((a, b) => a - b);
        deadlineMs = expiries[nodes.length - state.quorum];
      } else if (nodes.length > 0) {
        deadlineMs = Math.min(...nodes.map((n) => n.expiresAt));
      }
      evernodeLease = {
        evrBalance: String(this.mockXahau.evr(this.evrTreasuryAddress)),
        momentMs,
        deadlineMs,
        nodes,
      };
    }

    return canonical({
      escrowAudit,
      deposits,
      withdrawals,
      reconfigAppliedSeq,
      evernodeLease,
    });
  }

  async observe(ctx, state) {
    const local = this._observeLocal(ctx, state);
    const unlKeys = ctx.unl.list().map((n) => n.publicKey).sort();
    const votes = await busFor(ctx).vote(`hub-facts:${ctx.lclSeqNo}`, local, {
      expected: unlKeys.length,
      timeoutMs: this.voteTimeoutMs,
    });
    const agreed = quorumMajority(votes, unlKeys.length, state.quorum, unlKeys);
    if (!agreed) return null;
    return {
      ...agreed,
      voters: state.validators.map((v) => v.publicKey).sort(),
    };
  }

  async submit(ctx, state, xrplIntents, xahauIntents) {
    for (const intent of xrplIntents || []) {
      const dedupeKey = `hub-xrpl-${intent.escrowSequence}-${intent.kind}`;
      this.mockXrpl.submitMultisigned(intent.tx, dedupeKey);
    }
    if (this.mockXahau && this.evrTreasuryAddress) {
      for (const intent of xahauIntents || []) {
        if (intent.kind === 'extend') {
          const dedupeKey = `hub-xahau-extend-${state.height}-${intent.node}`;
          this.mockXahau.extendLease(this.evrTreasuryAddress, intent.node, intent.moments, dedupeKey);
        }
      }
    }
  }
}

// ---- Simulator Cluster Factory (`createSimDassieHub`) ---------------------------------------

function genXrplAddress() {
  const pair = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  return kp.deriveAddress(pair.publicKey);
}

function createSimDassieHub({
  nodeCount = 7,
  roundTimeMs = 35,
  mockXrpl = null,
  mockXahau = null,
  escrowAddress = null,
  evrTreasuryAddress = null,
  asset = { kind: 'native', code: 'XRP', scale: 6 },
  rulesOverrides = {},
  clock = null,
  leases = true,
  leaseMoments = 3,
  evrFunding = 50,
  setupEscrow = true,
  logger = null,
} = {}) {
  mockXrpl = mockXrpl || new MockXahau();
  mockXahau = mockXahau || new MockXahau();
  escrowAddress = escrowAddress || genXrplAddress();
  evrTreasuryAddress = evrTreasuryAddress || genXrplAddress();

  const validators = [];
  for (let i = 0; i < nodeCount; i++) {
    const keys = generateHubKeypair();
    validators.push({
      index: i,
      publicKey: keys.publicKeyHex,
      publicKeyBuf: keys.publicKey,
      publicKeyHex: keys.publicKeyHex,
      privateKey: keys.privateKey,
      escrowAccount: genXrplAddress(),
      endpoint: `wss://hub-node${i}.evernode.example:808${i}`,
      host: `rHostHub${i}`,
      domain: `hub${i}.op${i}.evernode.example`,
      ip: `10.42.${i}.10`,
    });
  }

  const rules = createHubRules({
    escrowAddress,
    evrTreasuryAddress,
    asset,
    validators,
    ...rulesOverrides,
  });

  if (setupEscrow) {
    mockXrpl.fund(escrowAddress, 5_000_000n); // XRPL base + SignerList + gas buffer (separate from member deposits)
    mockXrpl.submitSingle({
      TransactionType: 'SignerListSet',
      Account: escrowAddress,
      SignerQuorum: rules.quorum,
      SignerEntries: rules.validators.map((v) => ({ SignerEntry: { Account: v.escrowAccount, SignerWeight: 1 } })),
      Fee: '12',
    });
    mockXrpl.submitSingle({ TransactionType: 'AccountSet', Account: escrowAddress, SetFlag: 1, Fee: '12' }); // lsfRequireDest
    mockXrpl.submitSingle({ TransactionType: 'AccountSet', Account: escrowAddress, SetFlag: 4, Fee: '12' }); // lsfDisableMaster
    mockXrpl.close();
  }

  mockXahau.fund(evrTreasuryAddress, 10_000_000n);
  mockXahau.fundEvr(evrTreasuryAddress, evrFunding);

  const bridge = new SimHubBridge({
    mockXrpl,
    mockXahau,
    rules,
    evrTreasuryAddress,
  });

  const handler = (ctx) => runHubRound(ctx, { stateDir: ctx.sim.stateDir, rules, bridge, logger });
  const cluster = new SimCluster({ nodeCount, roundTimeMs, handler, ...(clock ? { clock } : {}) });
  if (clock) {
    mockXrpl.clock = clock;
    mockXahau.clock = clock;
  }

  if (leases) {
    const now = clock ? clock() : Date.now();
    for (const n of cluster.nodes) {
      mockXahau.addLease(n.publicKey, {
        host: validators[n.index].host,
        expiresAt: now + leaseMoments * 3600000,
        evrPerMoment: 2,
        momentMs: 3600000,
      });
    }
  }

  const client = (keys) => new SimClient(cluster, keys || edKeys());

  async function query(cli, req) {
    const raw = await cli.submitContractReadRequest(JSON.stringify(req));
    return raw ? JSON.parse(raw) : null;
  }

  async function submitOp(cli, signedOp, { autoRunRound = false } = {}) {
    const replyPromise = new Promise((resolve) => {
      const onOut = ({ outputs }) => {
        for (const o of outputs) {
          let parsed;
          try { parsed = JSON.parse(o); } catch (e) { continue; }
          if (parsed && parsed.t === 'receipt') {
            cli.off(events.contractOutput, onOut);
            resolve(parsed);
            return;
          }
        }
      };
      cli.on(events.contractOutput, onOut);
    });
    const sub = await cli.submitContractInput(JSON.stringify({ t: 'op', signedOp }));
    if (autoRunRound) await cluster.runRound();
    await sub.submissionStatus;
    return replyPromise;
  }

  async function submitValidatorOp(cli, op, { signers = null, autoRunRound = false } = {}) {
    const chosen = signers || validators.slice(0, rules.quorum);
    const signedVop = signValidatorOp(rules.hubId, op, chosen);
    const replyPromise = new Promise((resolve) => {
      const onOut = ({ outputs }) => {
        for (const o of outputs) {
          let parsed;
          try { parsed = JSON.parse(o); } catch (e) { continue; }
          if (parsed && parsed.t === 'vop_receipt') {
            cli.off(events.contractOutput, onOut);
            resolve(parsed);
            return;
          }
        }
      };
      cli.on(events.contractOutput, onOut);
    });
    const sub = await cli.submitContractInput(JSON.stringify({ t: 'vop', ...signedVop }));
    if (autoRunRound) await cluster.runRound();
    await sub.submissionStatus;
    return replyPromise;
  }

  return {
    cluster,
    mockXrpl,
    mockXahau,
    bridge,
    rules,
    validators,
    escrowAddress,
    evrTreasuryAddress,
    client,
    query,
    submitOp,
    submitValidatorOp,
    genXrplAddress,
  };
}

module.exports = {
  STATE_FILE,
  validatorOpDigest,
  signValidatorOp,
  verifyValidatorOpQuorum,
  loadState,
  saveState,
  answerQuery,
  runHubRound,
  SimHubBridge,
  createSimDassieHub,
  genXrplAddress,
};
