#!/usr/bin/env node
'use strict';

// Cross-platform Evernode deployment & operations runner (mainnet, testnet, devnet).
// Replaces the legacy Windows PowerShell script and deploy/windows/*.cmd launchers.
//
//   node deploy/testnet/run.js --network <mainnet|testnet|devnet> --stage <stage> [options]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const readJson = require('./read-json');

const ROOT = path.resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'out');
const DIST = path.join(ROOT, 'contract', 'dist');
const EVDK = path.join(ROOT, 'node_modules', 'evdevkit', 'index.js');

const STAGES = new Set([
  'deploy', 'hosts', 'keys', 'status', 'probe', 'demo', 'trace',
  'pool', 'withdraw', 'retire', 'heir-prepare', 'heir',
  'succeed', 'events', 'carry-probe',
]);

function parseArgs(argv) {
  const opts = {
    network: (process.env.EV_NETWORK || 'testnet').toLowerCase(),
    stage: (process.env.EVERLINK_STAGE || 'deploy').toLowerCase(),
    size: Number(process.env.EVERLINK_SIZE || 7),
    quorum: process.env.EVERLINK_QUORUM ? Number(process.env.EVERLINK_QUORUM) : null,
    roundtime: process.env.EVERLINK_ROUNDTIME ? Number(process.env.EVERLINK_ROUNDTIME) : null,
    moments: Number(process.env.EVERLINK_MOMENTS || 4),
    evrLimit: process.env.EVERLINK_EVR_LIMIT || null,
    preferHosts: process.env.EVERLINK_PREFER_HOSTS || null,
    amount: process.env.EVERLINK_AMOUNT || null,
    bobCluster: process.env.EVERLINK_BOB_CLUSTER || null,
    bobChannel: /^(1|true|yes)$/i.test(process.env.EVERLINK_BOB_CHANNEL || ''),
    hops: process.env.EVERLINK_HOPS || null,
    clusterFile: null,
    peer: process.env.EVERLINK_PEER || 'alice',
    read: false,
    cancel: /^(1|true|yes)$/i.test(process.env.EVERLINK_CANCEL || ''),
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if ((a === '-n' || a === '--network') && argv[i + 1]) opts.network = argv[++i].toLowerCase();
    else if ((a === '-s' || a === '--stage') && argv[i + 1]) opts.stage = argv[++i].toLowerCase();
    else if (a === '--size' && argv[i + 1]) opts.size = Number(argv[++i]);
    else if (a === '--quorum' && argv[i + 1]) opts.quorum = Number(argv[++i]);
    else if (a === '--roundtime' && argv[i + 1]) opts.roundtime = Number(argv[++i]);
    else if (a === '--moments' && argv[i + 1]) opts.moments = Number(argv[++i]);
    else if (a === '--evr-limit' && argv[i + 1]) opts.evrLimit = argv[++i];
    else if (a === '--prefer-hosts' && argv[i + 1]) opts.preferHosts = argv[++i];
    else if (a === '--amount' && argv[i + 1]) opts.amount = argv[++i];
    else if (a === '--bob-cluster' && argv[i + 1]) opts.bobCluster = argv[++i];
    else if (a === '--bob-channel') opts.bobChannel = true;
    else if (a === '--hops' && argv[i + 1]) opts.hops = argv[++i];
    else if (a === '--cluster' && argv[i + 1]) opts.clusterFile = argv[++i];
    else if (a === '--peer' && argv[i + 1]) opts.peer = argv[++i];
    else if (a === '--read') opts.read = true;
    else if (a === '--cancel') opts.cancel = true;
    else if (!a.startsWith('-') && STAGES.has(a.toLowerCase())) opts.stage = a.toLowerCase();
    else { console.error(`Unknown option: ${a}`); opts.help = true; opts.badArg = true; }
  }
  return opts;
}

function usage() {
  console.log([
    'Usage: node deploy/testnet/run.js [options]',
    '',
    'Cross-platform Everlink deployment and operations CLI for Evernode (Xahau mainnet/testnet/devnet).',
    'All generated files are clean UTF-8 JSON; logs are written under deploy/testnet/out/.',
    '',
    'Options:',
    '  -n, --network <net>       mainnet | testnet | devnet (default: EV_NETWORK or testnet)',
    '  -s, --stage <stage>       Operation stage (default: deploy):',
    '                              hosts        List active hosts with free slots (read-only)',
    '                              keys         Generate mainnet tenant + Alice/Bob keys',
    '                              deploy       Deploy/recover cluster via evdevkit',
    '                              status       Check cluster liveness, peering, and routes',
    '                              probe        TCP/WS probe of cluster peer and user ports',
    '                              demo         Run ILP/STREAM settlement demo',
    '                              trace        Packet-level ILP/STREAM trace (single or multi-cluster)',
    '                              pool         Deposit/withdraw liquidity pool (--read for read-only)',
    '                              withdraw     Withdraw unspent peer credit (--peer alice|bob)',
    '                              retire       Irreversibly retire tenant master key',
    '                              heir-prepare Set running cluster aside as predecessor',
    '                              heir         Deploy heir cluster referencing predecessor.address.txt',
    '                              succeed      Name the heir as steward (--cancel to withdraw)',
    '                              events       Fetch node diagnostic event logs',
    '                              carry-probe  Probe neighbour input acceptance behavior',
    '  --size <n>                Cluster node/signer count (default: 7, 5-of-7 BFT quorum)',
    '  --quorum <k>              Explicit signer quorum (default: ceil(2*size/3), e.g. 5 for 7)',
    '  --roundtime <ms>          Override HotPocket consensus roundtime in ms (default: 2000)',
    '  --moments <n>             Initial lease moments to acquire (default: 4)',
    '  --evr-limit <evr>         Max EVR spend cap for cluster-create',
    '  --prefer-hosts <addrs>    Comma-separated preferred Evernode host accounts',
    '  --amount <drops>          Payment amount in drops for trace',
    '  --bob-cluster <path>      Other cluster.json for cross-cluster / multi-hop trace',
    '  --bob-channel             Pay Bob by threshold-signed outbound channel claims in trace',
    '  --hops <n>                Cluster hop count for multi-hop trace expiry/rate scaling',
    '  --cluster <path>          Cluster JSON file for status/carry-probe',
    '  --peer <alice|bob>        Peer for withdraw stage (default: alice)',
    '  --read                    Read-only mode for pool stage',
    '  --cancel                  Cancel pending succession in succeed stage',
    '  -h, --help                Show this help message',
  ].join('\n'));
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250, end - Date.now()));
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !STAGES.has(opts.stage)) {
    usage();
    process.exit(opts.badArg || !STAGES.has(opts.stage) ? 2 : 0);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const doneFile = path.join(OUT, 'DONE');
  const logFile = path.join(OUT, 'run.log');
  try { fs.rmSync(doneFile, { force: true }); } catch (e) { /* ignore */ }
  fs.writeFileSync(logFile, '', 'utf8');

  const writeLog = (text) => {
    process.stdout.write(text);
    fs.appendFileSync(logFile, text, 'utf8');
  };
  const say = (line = '') => writeLog(`${line}\n`);
  const step = (name) => say(`\n=== ${name}  ${new Date().toISOString().slice(11, 19)} ===`);
  const finish = (code = 0) => {
    fs.writeFileSync(doneFile, `finished ${new Date().toISOString()}\n`, 'utf8');
    process.exit(code);
  };
  const fail = (code, msg) => {
    say(`ERROR: ${msg}`);
    fs.writeFileSync(doneFile, `${code}\n`, 'utf8');
    process.exit(1);
  };

  const env = { ...process.env, EV_NETWORK: opts.network };
  if (opts.preferHosts) env.EVERLINK_PREFER_HOSTS = opts.preferHosts;
  if (opts.size) env.EVERLINK_SIZE = String(opts.size);
  if (opts.quorum) env.EVERLINK_QUORUM = String(opts.quorum);
  if (opts.moments) env.EVERLINK_MOMENTS = String(opts.moments);
  if (opts.bobCluster) env.EVERLINK_BOB_CLUSTER = opts.bobCluster;
  if (opts.bobChannel) env.EVERLINK_BOB_CHANNEL = '1';
  if (opts.hops) env.EVERLINK_HOPS = String(opts.hops);

  const runNode = (scriptPath, args = [], { extraEnv = {}, captureTo = null, quiet = false } = {}) => {
    const r = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: ROOT, env: { ...env, ...extraEnv }, encoding: 'utf8',
    });
    const combined = `${r.stdout || ''}${r.stderr || ''}`;
    if (captureTo) fs.writeFileSync(captureTo, combined, 'utf8');
    if (!quiet && combined) writeLog(combined);
    return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', combined };
  };

  step('versions');
  say(`node ${process.version}   network: ${opts.network}   stage: ${opts.stage}`);

  // Standalone stages that do not require evdevkit deploy flow.
  if (opts.stage === 'hosts') {
    step(`hosts with free instance slots (${opts.network}) - read-only`);
    const limit = String(Math.max(21, (opts.size || 7) * 3));
    const r = runNode(path.join(HERE, 'hosts.js'), [limit], { captureTo: path.join(OUT, 'hosts.log') });
    finish(r.status);
  }
  if (opts.stage === 'status') {
    step(`cluster status (${opts.network}) - read-only`);
    const args = opts.clusterFile ? [opts.clusterFile] : [];
    const r = runNode(path.join(HERE, 'status.js'), args, { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'status.log') });
    finish(r.status);
  }
  if (opts.stage === 'probe') {
    step(`probe cluster peer and user ports (${opts.network}) - read-only`);
    const args = opts.clusterFile ? [opts.clusterFile] : [];
    const r = runNode(path.join(HERE, 'probe-peers.js'), args, { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'probe-peers.log') });
    finish(r.status);
  }
  if (opts.stage === 'keys') {
    step('mainnet key pairs (tenant, Alice, Bob) - nothing is funded or sent');
    const r = runNode(path.join(HERE, 'gen-accounts.js'), [], { captureTo: path.join(OUT, 'keys.log') });
    finish(r.status);
  }
  if (opts.stage === 'events') {
    step(`cluster diagnostic events (${opts.network}) - read-only`);
    const args = opts.clusterFile ? [opts.clusterFile] : [];
    const r = runNode(path.join(HERE, 'events.js'), args, { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'events.log') });
    finish(r.status);
  }
  if (opts.stage === 'carry-probe') {
    step('carry probe');
    const target = opts.clusterFile || path.join(HERE, 'other.cluster.json');
    const r = runNode(path.join(HERE, 'carry-probe.js'), [target], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'carry-probe.log') });
    finish(r.status);
  }
  if (opts.stage === 'pool') {
    step(`liquidity pool (${opts.network})`);
    const args = opts.read ? ['--read'] : (opts.amount ? [opts.amount] : []);
    const r = runNode(path.join(HERE, 'pool.js'), args, { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'pool.log') });
    finish(r.status);
  }
  if (opts.stage === 'heir-prepare') {
    step('prepare succession (set running cluster aside as predecessor)');
    const r = runNode(path.join(HERE, 'prepare-heir.js'));
    if (r.status !== 0) finish(r.status);
    const r2 = runNode(path.join(HERE, 'gen-accounts.js'), [], { captureTo: path.join(OUT, 'keys.log') });
    finish(r2.status);
  }
  if (opts.stage === 'succeed') {
    step('name or cancel heir as steward');
    const args = opts.cancel ? ['--cancel'] : [];
    const r = runNode(path.join(HERE, 'succeed.js'), args, { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
    finish(r.status);
  }

  // Ensure evdevkit, xrpl, and contract bundle exist.
  if (!fs.existsSync(EVDK)) fail('no-evdevkit', `${EVDK} missing (run npm install --ignore-scripts).`);
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'xrpl'))) fail('no-xrpl', 'node_modules/xrpl missing.');
  if (!fs.existsSync(path.join(DIST, 'index.js'))) {
    step('build contract bundle (build:testnet)');
    const br = spawnSync('npm', ['run', 'build:testnet', '--workspace', 'contract'], { cwd: ROOT, env, encoding: 'utf8' });
    writeLog(`${br.stdout || ''}${br.stderr || ''}`);
    if (br.status !== 0 || !fs.existsSync(path.join(DIST, 'index.js'))) fail('no-dist', 'could not build contract/dist/index.js');
  }

  // Heir deployment loads predecessor address automatically.
  if (opts.stage === 'heir') {
    const predFile = path.join(HERE, 'predecessor.address.txt');
    if (!fs.existsSync(predFile)) fail('no-predecessor', `${predFile} missing: run --stage heir-prepare first.`);
    env.EVERLINK_PREDECESSOR = fs.readFileSync(predFile, 'utf8').trim();
    say(`heir of ${env.EVERLINK_PREDECESSOR}`);
    opts.stage = 'deploy';
  }

  step('1. tenant account');
  const tenantFile = path.join(HERE, `tenant.${opts.network}.json`);
  if (!fs.existsSync(tenantFile)) {
    if (opts.network === 'mainnet') fail('no-tenant', `no ${tenantFile}: run "node deploy/testnet/run.js --network mainnet --stage keys" first.`);
    runNode(path.join(HERE, 'tenant.js'), [], { captureTo: path.join(OUT, 'tenant.log') });
  }
  if (!fs.existsSync(tenantFile)) fail('no-tenant', 'tenant account could not be created (see out/tenant.log).');
  if (opts.network === 'mainnet') {
    const prep = runNode(path.join(HERE, 'prep-tenant.js'), [], { captureTo: path.join(OUT, 'prep-tenant.log') });
    if (prep.status === 3) fail('no-xah', 'tenant account is not funded yet: send it 10 XAH, then run again (see out/prep-tenant.log).');
    if (prep.status === 4) fail('no-evr', 'tenant has no EVR yet: the trust line exists now, send some EVR and run again (see out/prep-tenant.log).');
    if (prep.status !== 0) fail('no-tenant', 'prep-tenant.js failed (see out/prep-tenant.log).');
  }
  const tenant = readJson(tenantFile);
  if (opts.network === 'mainnet') {
    const b = readJson(path.join(OUT, 'balance.json'));
    say(`tenant ${tenant.address} on ${tenant.server}: ${b.xah} XAH, ${b.evr} EVR`);
  } else {
    say(`tenant ${tenant.address} on ${tenant.server}: ${tenant.xah} XAH, ${tenant.evr} EVR`);
  }
  env.EV_TENANT_SECRET = tenant.secret;
  env.EV_XAHAUD_SERVER = tenant.server;

  if (opts.stage === 'retire') {
    step(`retire the tenant master key on ${opts.network} - irreversible`);
    if (!fs.existsSync(path.join(DIST, 'cluster.json'))) fail('no-cluster', 'no contract/dist/cluster.json - deploy first.');
    const r = runNode(path.join(HERE, 'retire-master.js'), [], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'retire-master.log') });
    finish(r.status);
  }

  step('2. user keys');
  const keysFile = path.join(HERE, `user.${opts.network}.keys.json`);
  if (!fs.existsSync(keysFile)) {
    const kg = runNode(EVDK, ['keygen', '--no-color'], { quiet: true });
    const privM = /privateKey:\s*'?([0-9a-fA-F]+)'?/.exec(kg.combined);
    const pubM = /publicKey:\s*'?([0-9a-fA-F]+)'?/.exec(kg.combined);
    if (!privM || !pubM) { say(kg.combined); fail('no-keys', 'could not parse evdevkit keygen output'); }
    fs.writeFileSync(keysFile, JSON.stringify({ privateKey: privM[1], publicKey: pubM[1] }, null, 2) + '\n', 'utf8');
  }
  const keys = readJson(keysFile);
  env.EV_USER_PRIVATE_KEY = keys.privateKey;
  say(`user public key ${keys.publicKey}`);

  const size = opts.size || 7;
  step('3. hosts with free instance slots');
  const hostsFile = path.join(HERE, `hosts.${opts.network}.txt`);
  runNode(path.join(HERE, 'hosts.js'), [String(Math.max(21, size * 3))], { captureTo: path.join(OUT, 'hosts.log') });
  const addrs = fs.existsSync(hostsFile)
    ? fs.readFileSync(hostsFile, 'utf8').split(/\r?\n/).filter((l) => /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(l))
    : [];
  say(`hosts to use: ${addrs.length}`);
  if (addrs.length < size) fail('no-hosts', `fewer than ${size} hosts with free slots on ${opts.network} (see out/hosts.log).`);

  step('4. connector config for this tenant');
  const cfgPath = path.join(DIST, 'everlink.config.json');
  const pc = runNode(path.join(HERE, 'patch-config.js'), [], { captureTo: path.join(OUT, 'patch-config.log') });
  if (pc.status !== 0 || !fs.existsSync(cfgPath) || fs.statSync(cfgPath).size < 100) {
    fail('no-config', 'could not write contract/dist/everlink.config.json (see out/patch-config.log).');
  }

  if (opts.stage === 'withdraw') {
    step(`pay peer ${opts.peer}'s unspent connector credit back (${opts.network})`);
    if (!fs.existsSync(path.join(DIST, 'cluster.json'))) fail('no-cluster', 'no contract/dist/cluster.json - deploy first.');
    const r = runNode(path.join(HERE, 'withdraw.js'), [opts.peer], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'withdraw.log') });
    finish(r.status);
  }
  if (opts.stage === 'trace') {
    step(`packet-level ILP/STREAM trace through the cluster on ${opts.network}`);
    if (!fs.existsSync(path.join(DIST, 'cluster.json'))) fail('no-cluster', 'no contract/dist/cluster.json - deploy first.');
    const amount = opts.amount || (opts.bobCluster ? '500000' : '1000000');
    const r = runNode(path.join(HERE, 'trace-stream.js'), [amount], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'trace.log') });
    finish(r.status);
  }
  if (opts.stage === 'demo') {
    step(`settlement demo on ${opts.network}`);
    if (!fs.existsSync(path.join(DIST, 'cluster.json'))) fail('no-cluster', 'no contract/dist/cluster.json - deploy first.');
    const r = runNode(path.join(HERE, 'demo-testnet.js'), [], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'demo.log') });
    finish(r.status);
  }

  const moments = opts.moments || 4;
  const targetQuorum = opts.quorum && opts.quorum >= 2 && opts.quorum <= size ? opts.quorum : Math.max(2, Math.ceil((2 * size) / 3));
  // evdevkit computes SignerQuorum = Math.ceil(quorumRatio * signerCount):
  // (targetQuorum - 0.01) / size guarantees exact targetQuorum (e.g. 5-of-7 = 0.7129, 2-of-3 = 0.6633).
  const quorum = Number(((targetQuorum - 0.01) / size).toFixed(4));
  step(`5. cluster-create (${size} nodes, ${size} signers, ${targetQuorum}-of-${size} quorum [${quorum}], ${moments} moments)`);
  if (opts.network !== 'mainnet') runNode(path.join(HERE, 'balance.js'), [], { captureTo: path.join(OUT, 'balance.log') });
  const bal = readJson(path.join(OUT, 'balance.json'));
  if (!(Number(bal.evr) > 0)) {
    runNode(path.join(HERE, 'inspect.js'), [], { captureTo: path.join(OUT, 'inspect.log') });
    fail('no-evr', `tenant ${tenant.address} has no EVR; leases cannot be bought (see out/balance.log, out/inspect.log).`);
  }
  const evrLimit = opts.evrLimit || String(bal.evr);
  say(`EVR limit for leases: ${evrLimit}`);
  const clusterFile = path.join(DIST, 'cluster.json');
  if (!fs.existsSync(clusterFile)) {
    let overridePath = path.join(HERE, 'hp.cfg.testnet.override');
    if (opts.roundtime && Number.isFinite(opts.roundtime) && opts.roundtime >= 200) {
      const ov = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
      ov.consensus = { ...(ov.consensus || {}), roundtime: Math.floor(opts.roundtime) };
      overridePath = path.join(OUT, 'hp.cfg.override.tmp');
      fs.writeFileSync(overridePath, JSON.stringify(ov, null, 2) + '\n', 'utf8');
    }
    env.EV_HP_OVERRIDE_CFG_PATH = overridePath;
    const tmpDir = path.join(os.tmpdir(), 'evdevkit-cluster');
    const cutoff = Date.now() - 2 * 3600 * 1000;
    const partial = fs.existsSync(tmpDir)
      ? fs.readdirSync(tmpDir).filter((f) => f.startsWith('partial-cluster-') && fs.statSync(path.join(tmpDir, f)).mtimeMs > cutoff)
      : [];
    const createLog = path.join(OUT, 'cluster-create.log');
    let cr;
    if (partial.length > 0) {
      say('resuming the cluster-create that stopped earlier (nodes already acquired)');
      cr = runNode(path.join(HERE, 'recover-cluster.js'), [String(size), DIST, hostsFile, String(quorum), evrLimit], { captureTo: createLog, quiet: true });
    } else {
      cr = runNode(EVDK, [
        'cluster-create', String(size), DIST, '/usr/bin/node', hostsFile, '-a', 'index.js',
        '--signer-count', String(size), '--signer-quorum', String(quorum), '-m', String(moments), '-e', evrLimit, '--no-color',
      ], { captureTo: createLog, quiet: true });
    }
    const tail = cr.combined.split(/\r?\n/).slice(-80).join('\n');
    if (tail) say(tail);
  }
  if (!fs.existsSync(clusterFile)) fail('no-cluster', 'cluster-create did not produce cluster.json (see out/cluster-create.log).');
  fs.copyFileSync(clusterFile, path.join(OUT, 'cluster.json'));
  const cl = readJson(clusterFile);
  for (const n of cl.nodes || []) {
    say(`node ${String(n.pubkey).slice(0, 12)}... host ${n.host} ${n.domain}:${n.userPort} signer ${n.signerAddress}`);
  }
  if (opts.network === 'mainnet') {
    say('cluster deployed. The settlement demo moves real XAH; run it deliberately with: node deploy/testnet/run.js --network mainnet --stage demo');
    finish(0);
  }
  say('letting the cluster start and sync (90 s) ...');
  sleepSync(90000);

  step(`6. settlement demo on Xahau ${opts.network}`);
  const demo = runNode(path.join(HERE, 'demo-testnet.js'), [], { extraEnv: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, captureTo: path.join(OUT, 'demo.log') });
  step('done');
  finish(demo.status);
}

main();
