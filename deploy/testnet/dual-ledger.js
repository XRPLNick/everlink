#!/usr/bin/env node
'use strict';

// Dual-Ledger Xahau <-> XRPL 5-of-7 Autonomous Bridge Vault Planner & Configurator.
//
// Builds validated dual-ledger Everlink cluster configs and synchronized 5-of-7 SignerListSet
// transactions so one autonomous 7-host Evernode cluster controls synchronized vaults on BOTH:
//   * Xahau (XAH + EVR, NetworkID 21337 mainnet / 21338 testnet)
//   * XRPL  (XRP + RLUSD/IOUs, NetworkID strictly omitted for XRPL canonical tx compliance)
//
// Usage:
//   node deploy/testnet/dual-ledger.js --plan [--network mainnet|testnet] [--xahau <r...>] [--xrpl <r...>] [--rlusd-issuer <r...>]

const kp = require('ripple-keypairs');
const xrpl = require('xrpl');

const XRPL_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const EVR_ISSUER_MAINNET = 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8';
const RLUSD_CURRENCY_HEX = '524C555344000000000000000000000000000000'; // 160-bit XRPL hex for "RLUSD"
const RLUSD_ISSUER_MAINNET = 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De';

const NETWORK_DEFAULTS = Object.freeze({
  mainnet: {
    xahauServer: 'wss://xahau.network',
    xrplServer: 'wss://xrplcluster.com',
    xahauNetworkId: 21337,
    evrIssuer: EVR_ISSUER_MAINNET,
    rlusdIssuer: RLUSD_ISSUER_MAINNET,
  },
  testnet: {
    xahauServer: 'wss://xahau-test.net',
    xrplServer: 'wss://s.altnet.rippletest.net:51233',
    xahauNetworkId: 21338,
    evrIssuer: EVR_ISSUER_MAINNET,
    rlusdIssuer: null,
  },
});

function assertAddress(addr, label) {
  if (!XRPL_ADDR_RE.test(String(addr || ''))) {
    throw new Error(`${label} must be a valid classic r-address`);
  }
}

function buildDualLedgerClusterConfig({
  xahauAddress,
  xrplAddress,
  network = 'mainnet',
  xahauServer = null,
  xrplServer = null,
  evrIssuer = null,
  rlusdIssuer = undefined,
  stewardKey = null,
  minQuorum = 5,
  maxClusterPeers = 4,
  hosts = [],
  hostMetadata = {},
  fxRates = null,
} = {}) {
  assertAddress(xahauAddress, 'xahauAddress');
  assertAddress(xrplAddress, 'xrplAddress');
  const net = NETWORK_DEFAULTS[network] || NETWORK_DEFAULTS.mainnet;
  const quorum = Math.max(2, Number(minQuorum) || 5);
  const resolvedEvrIssuer = evrIssuer || net.evrIssuer;
  const resolvedRlusdIssuer = rlusdIssuer !== undefined ? rlusdIssuer : net.rlusdIssuer;
  if (resolvedRlusdIssuer) assertAddress(resolvedRlusdIssuer, 'rlusdIssuer');

  const assets = {
    XRP: {
      id: 'XRP',
      code: 'XRP',
      scale: 6,
      ledger: 'xrpl',
      kind: 'native',
      payoutThreshold: '5000000',
      minPayout: '1000000',
      reserve: '12000000',
    },
  };
  if (resolvedRlusdIssuer) {
    assets.RLUSD = {
      id: 'RLUSD',
      code: 'RLUSD',
      currency: RLUSD_CURRENCY_HEX,
      issuer: resolvedRlusdIssuer,
      scale: 6,
      ledger: 'xrpl',
      kind: 'iou',
      payoutThreshold: '5000000',
      minPayout: '1000000',
    };
  }

  return {
    ilpAddress: 'g.everlink',
    assetCode: 'XAH',
    assetScale: 6,
    feeBps: 25,
    feeFlat: '0',
    fxSpreadBps: 25,
    rateMaxAgeRounds: 60,
    minExpiryWindowMs: 5000,
    maxHoldMs: 300000,
    maxPacketAmount: '1000000000',
    maxPendingPerPeer: 500,
    masterAddress: xahauAddress,
    xrplAddress,
    xrplReserveDrops: '12000000',
    preferClusterLedger: null,
    evrIssuer: resolvedEvrIssuer,
    evrReserve: '20',
    reserveDrops: '20000000',
    outChannelDrops: '5000000',
    neighbourBalanceCapDrops: '2000000',
    maxClusterPeers,
    maxRouteHops: 4,
    minQuorum: quorum,
    enforceQuorumTrust: true,
    enforceVerifiedHeir: true,
    stewardKey: stewardKey || null,
    successionNoticeSec: 604800,
    assets,
    ...(fxRates ? { fxRates } : {}),
    bridge: {
      network,
      rippleServer: xahauServer || net.xahauServer,
      factsEvery: 3,
      nomadEvery: 10,
      prefetchFacts: true,
      maxFactCacheAgeMs: 15000,
      xrpl: {
        enabled: true,
        network,
        rippleServer: xrplServer || net.xrplServer,
        masterAddress: xrplAddress,
      },
      nomad: {
        strictDiversity: true,
        preferredHosts: Array.isArray(hosts) ? hosts.slice() : [],
        hostMetadata: hostMetadata && typeof hostMetadata === 'object' ? { ...hostMetadata } : {},
      },
    },
  };
}

function buildSynchronizedVaultSetup({
  xahauAddress,
  xrplAddress,
  signers,
  quorum = 5,
  evrIssuer = EVR_ISSUER_MAINNET,
  rlusdIssuer = null,
  xahauNetworkId = 21337,
} = {}) {
  assertAddress(xahauAddress, 'xahauAddress');
  assertAddress(xrplAddress, 'xrplAddress');
  if (!Array.isArray(signers) || signers.length < quorum) {
    throw new Error(`signers array must contain at least ${quorum} entries`);
  }
  const seen = new Set();
  for (const s of signers) {
    assertAddress(s && s.account, 'signer.account');
    if (seen.has(s.account)) throw new Error(`duplicate signer account: ${s.account}`);
    seen.add(s.account);
  }
  if (rlusdIssuer) assertAddress(rlusdIssuer, 'rlusdIssuer');

  const signerEntries = signers.map((s) => ({
    SignerEntry: { Account: s.account, SignerWeight: Number(s.weight || 1) },
  }));

  const xahauSignerListTx = {
    TransactionType: 'SignerListSet',
    Account: xahauAddress,
    SignerQuorum: Number(quorum),
    SignerEntries: signerEntries,
    ...(xahauNetworkId ? { NetworkID: Number(xahauNetworkId) } : {}),
  };

  // XRPL Mainnet/Testnet have NetworkID <= 1024 and reject any tx carrying NetworkID
  // (telNETWORK_ID_MAKES_TX_NON_CANONICAL). Keep NetworkID strictly absent on XRPL.
  const xrplSignerListTx = {
    TransactionType: 'SignerListSet',
    Account: xrplAddress,
    SignerQuorum: Number(quorum),
    SignerEntries: signerEntries,
  };

  const xahauEvrTrustSetTx = {
    TransactionType: 'TrustSet',
    Account: xahauAddress,
    LimitAmount: { currency: 'EVR', issuer: evrIssuer, value: '99999999999999' },
    ...(xahauNetworkId ? { NetworkID: Number(xahauNetworkId) } : {}),
  };

  const xrplRlusdTrustSetTx = rlusdIssuer
    ? {
      TransactionType: 'TrustSet',
      Account: xrplAddress,
      LimitAmount: { currency: RLUSD_CURRENCY_HEX, issuer: rlusdIssuer, value: '1000000000' },
    }
    : null;

  const nodeKeyFiles = signers.map((s, idx) => {
    const keyPayload = { account: s.account, secret: s.secret || null, weight: Number(s.weight || 1) };
    return {
      nodeIndex: idx,
      files: {
        [`${xahauAddress}.key`]: keyPayload,
        [`${xrplAddress}.key`]: keyPayload,
      },
    };
  });

  return {
    quorum: Number(quorum),
    signerCount: signers.length,
    xahauSignerListTx,
    xrplSignerListTx,
    xahauEvrTrustSetTx,
    xrplRlusdTrustSetTx,
    nodeKeyFiles,
  };
}

function generateSampleSigners(count = 7) {
  return Array.from({ length: count }, () => {
    const seed = kp.generateSeed({ algorithm: 'ecdsa-secp256k1' });
    const pair = kp.deriveKeypair(seed);
    return { account: kp.deriveAddress(pair.publicKey), secret: seed, weight: 1 };
  });
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'plan',
    network: 'mainnet',
    xahau: null,
    xrpl: null,
    rlusdIssuer: undefined,
    quorum: 5,
    nodes: 7,
    installXrplVault: false,
    xrplSeed: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--plan') opts.mode = 'plan';
    else if (a === '--install-xrpl-vault') { opts.mode = 'install-xrpl-vault'; opts.installXrplVault = true; }
    else if (a === '--network' && argv[i + 1]) opts.network = argv[++i].toLowerCase();
    else if (a === '--xahau' && argv[i + 1]) opts.xahau = argv[++i];
    else if (a === '--xrpl' && argv[i + 1]) opts.xrpl = argv[++i];
    else if (a === '--rlusd-issuer' && argv[i + 1]) opts.rlusdIssuer = argv[++i];
    else if (a === '--quorum' && argv[i + 1]) opts.quorum = Number(argv[++i]);
    else if (a === '--nodes' && argv[i + 1]) opts.nodes = Number(argv[++i]);
    else if (a === '--xrpl-seed' && argv[i + 1]) opts.xrplSeed = argv[++i];
  }
  return opts;
}

async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log([
      'Usage: node deploy/testnet/dual-ledger.js [--plan|--install-xrpl-vault] [options]',
      'Options:',
      '  --plan                 Dry-run: print synchronized 5-of-7 Xahau + XRPL config & txs (no network)',
      '  --network <net>        mainnet (default) or testnet',
      '  --xahau <rAddr>        Primary Xahau multisig vault address',
      '  --xrpl <rAddr>         Secondary XRPL multisig vault address',
      '  --rlusd-issuer <rAddr> Optional XRPL RLUSD issuer address',
      '  --quorum <n>           BFT signer quorum (default 5)',
      '  --nodes <n>            Total diverse signer nodes (default 7)',
    ].join('\n'));
    return;
  }

  const net = NETWORK_DEFAULTS[opts.network] || NETWORK_DEFAULTS.mainnet;
  const xahauAddr = opts.xahau || generateSampleSigners(1)[0].account;
  const xrplAddr = opts.xrpl || generateSampleSigners(1)[0].account;
  const signers = generateSampleSigners(opts.nodes).map(({ account, weight }) => ({ account, weight }));
  const rlusdIssuer = opts.rlusdIssuer !== undefined ? opts.rlusdIssuer : net.rlusdIssuer;

  const config = buildDualLedgerClusterConfig({
    xahauAddress: xahauAddr,
    xrplAddress: xrplAddr,
    network: opts.network,
    rlusdIssuer,
    minQuorum: opts.quorum,
  });
  const vault = buildSynchronizedVaultSetup({
    xahauAddress: xahauAddr,
    xrplAddress: xrplAddr,
    signers,
    quorum: opts.quorum,
    evrIssuer: net.evrIssuer,
    rlusdIssuer,
    xahauNetworkId: net.xahauNetworkId,
  });

  if (opts.mode === 'plan') {
    console.log(JSON.stringify({
      mode: 'dry-run-plan',
      network: opts.network,
      quorum: `${vault.quorum}-of-${vault.signerCount}`,
      xahauVault: xahauAddr,
      xrplVault: xrplAddr,
      rlusdCurrencyHex: RLUSD_CURRENCY_HEX,
      config,
      transactions: {
        xahauSignerListSet: vault.xahauSignerListTx,
        xrplSignerListSet: vault.xrplSignerListTx,
        xahauEvrTrustSet: vault.xahauEvrTrustSetTx,
        xrplRlusdTrustSet: vault.xrplRlusdTrustSetTx,
      },
      perNodeKeyFilenames: Object.keys(vault.nodeKeyFiles[0].files),
    }, null, 2));
    return;
  }

  if (opts.mode === 'install-xrpl-vault') {
    if (!opts.xrplSeed || !opts.xrpl) {
      throw new Error('--install-xrpl-vault requires explicit --xrpl <rAddress> and --xrpl-seed <seed>');
    }
    const wallet = xrpl.Wallet.fromSeed(opts.xrplSeed, { algorithm: 'ecdsa-secp256k1' });
    if (wallet.classicAddress !== opts.xrpl) throw new Error('xrpl-seed does not match --xrpl address');
    const client = new xrpl.Client(net.xrplServer, { connectionTimeout: 20000 });
    await client.connect();
    try {
      const prepSl = await client.autofill(vault.xrplSignerListTx);
      const resSl = await client.submitAndWait(wallet.sign(prepSl).tx_blob);
      console.log(`XRPL SignerListSet: ${resSl.result.hash} (${resSl.result.meta && resSl.result.meta.TransactionResult})`);
      if (vault.xrplRlusdTrustSetTx) {
        const prepTs = await client.autofill(vault.xrplRlusdTrustSetTx);
        const resTs = await client.submitAndWait(wallet.sign(prepTs).tx_blob);
        console.log(`XRPL RLUSD TrustSet: ${resTs.result.hash} (${resTs.result.meta && resTs.result.meta.TransactionResult})`);
      }
    } finally {
      await client.disconnect().catch(() => {});
    }
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('dual-ledger failed:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  RLUSD_CURRENCY_HEX,
  RLUSD_ISSUER_MAINNET,
  EVR_ISSUER_MAINNET,
  NETWORK_DEFAULTS,
  buildDualLedgerClusterConfig,
  buildSynchronizedVaultSetup,
  parseCliArgs,
};
