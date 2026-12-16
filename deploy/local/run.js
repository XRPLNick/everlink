#!/usr/bin/env node
'use strict';

// Cross-platform runner for a local 3-node HotPocket cluster (hpdevkit + Docker)
// and the real ILP/STREAM peer demo. Replaces the legacy Windows PowerShell script.
//
//   node deploy/local/run.js [--ledger] [--skip-demo] [--redeploy] [--dry-run] [--help]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'out');

function parseArgs(argv) {
  const opts = {
    dist: process.env.EVERLINK_DIST || 'dist',
    roundtime: process.env.EVERLINK_ROUNDTIME ? Number(process.env.EVERLINK_ROUNDTIME) : null,
    skipDemo: /^(1|true|yes)$/i.test(process.env.EVERLINK_SKIP_DEMO || ''),
    redeploy: /^(1|true|yes)$/i.test(process.env.EVERLINK_REDEPLOY || ''),
    ledger: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--ledger') { opts.ledger = true; opts.dist = 'dist-local'; opts.skipDemo = true; opts.redeploy = true; }
    else if (a === '--skip-demo') opts.skipDemo = true;
    else if (a === '--redeploy') opts.redeploy = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--dist' && argv[i + 1]) opts.dist = argv[++i];
    else if (a === '--roundtime' && argv[i + 1]) opts.roundtime = Number(argv[++i]);
    else { console.error(`Unknown option: ${a}`); opts.help = true; opts.badArg = true; }
  }
  return opts;
}

function usage() {
  console.log([
    'Usage: node deploy/local/run.js [options]',
    '',
    'Runs Everlink on a local 3-node HotPocket cluster (hpdevkit + Docker) and executes',
    'the real ILP/STREAM peer demo (Alice on node 1 -> Bob on node 2).',
    '',
    'Options:',
    '  --ledger       Deploy the local-ledger soak build (dist-local) and run 4-min soak',
    '  --skip-demo    Skip demo-real.js and run 4-min ledger-observe soak instead',
    '  --redeploy     Force redeploy even if the contract SHA-256 has not changed',
    '  --dist <dir>       Contract dist subdirectory under contract/ (default: dist)',
    '  --roundtime <ms>   Override HotPocket consensus roundtime in ms (default: 2000)',
    '  --dry-run          Print the planned steps without invoking Docker or hpdevkit',
    '  -h, --help     Show this help message',
  ].join('\n'));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250, end - Date.now()));
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    process.exit(opts.badArg ? 2 : 0);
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
  const fail = (code, msg) => {
    say(`ERROR: ${msg}`);
    fs.writeFileSync(doneFile, `${code}\n`, 'utf8');
    process.exit(1);
  };

  const run = (cmd, args, { cwd = ROOT, env = process.env, captureTo = null, quiet = false } = {}) => {
    const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
    const combined = `${r.stdout || ''}${r.stderr || ''}`;
    if (captureTo) fs.writeFileSync(captureTo, combined, 'utf8');
    if (!quiet && combined) writeLog(combined);
    return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', combined };
  };

  const hpkIndex = path.join(ROOT, 'node_modules', 'hpdevkit', 'index.js');
  const distIndex = path.join(ROOT, 'contract', opts.dist, 'index.js');
  const buildScript = opts.dist === 'dist-local' ? 'build:local-ledger' : 'build:local';

  if (opts.dryRun) {
    say(`dry-run: dist=${opts.dist}, buildScript=${buildScript}, roundtime=${opts.roundtime || 'default'}, skipDemo=${opts.skipDemo}, redeploy=${opts.redeploy}`);
    say(`  hpdevkit: ${hpkIndex} (${fs.existsSync(hpkIndex) ? 'found' : 'missing'})`);
    say(`  contract: ${distIndex} (${fs.existsSync(distIndex) ? 'built' : 'will build'})`);
    return;
  }

  step('versions');
  say(`node ${process.version}`);
  const npmV = run('npm', ['-v']);
  if (npmV.status !== 0) fail('no-npm', 'npm is not reachable.');
  const dockerV = run('docker', ['version', '--format', 'docker server {{.Server.Version}}']);
  if (dockerV.status !== 0) fail('no-docker', 'docker is not reachable.');

  step('hpdevkit');
  if (!fs.existsSync(hpkIndex)) fail('no-hpdevkit', `${hpkIndex} is missing (run npm install --ignore-scripts).`);
  run(process.execPath, [hpkIndex, 'version']);

  if (!fs.existsSync(distIndex)) {
    step(`build contract (${buildScript})`);
    const b = run('npm', ['run', buildScript, '--workspace', 'contract']);
    if (b.status !== 0 || !fs.existsSync(distIndex)) fail('build-failed', `could not build contract/${opts.dist}/index.js`);
  }

  step('deploy contract to a 3-node cluster');
  const listNodes = () => {
    const r = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' });
    return (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter((n) => /hpdevkit_default_node/.test(n));
  };

  let names = listNodes();
  const distHash = sha256File(distIndex);
  const shaFile = path.join(OUT, 'deployed.sha');
  const deployed = fs.existsSync(shaFile) ? fs.readFileSync(shaFile, 'utf8').trim() : '';

  if (names.length >= 3 && deployed === distHash && !opts.redeploy) {
    say(`cluster already running (${names.length} nodes) with the current contract build; skipping deploy`);
  } else {
    if (names.length >= 3) say('contract build changed; redeploying');
    fs.writeFileSync(shaFile, distHash, 'utf8');
    const deployLog = path.join(OUT, 'deploy.log');
    const deployEnv = { ...process.env, HP_CLUSTER_SIZE: '3', HP_DEFAULT_NODE: '0' };
    if (opts.roundtime && Number.isFinite(opts.roundtime) && opts.roundtime >= 200) {
      const ovFile = path.join(ROOT, 'contract', 'hp.cfg.override');
      const ov = JSON.parse(fs.readFileSync(ovFile, 'utf8'));
      ov.consensus = { ...(ov.consensus || {}), roundtime: Math.floor(opts.roundtime) };
      const tmpOv = path.join(OUT, 'hp.cfg.override.tmp');
      fs.writeFileSync(tmpOv, JSON.stringify(ov, null, 2) + '\n', 'utf8');
      deployEnv.HP_OVERRIDE_CFG_PATH = tmpOv;
    }
    const dr = run(process.execPath, [hpkIndex, 'deploy', opts.dist], {
      cwd: path.join(ROOT, 'contract'), env: deployEnv, captureTo: deployLog, quiet: true,
    });
    const tail = dr.combined.split(/\r?\n/).filter((l) => !/Pulling|Download|Extracting/.test(l)).slice(-25).join('\n');
    if (tail) say(tail);
    const deadline = Date.now() + 3 * 60 * 1000;
    do {
      sleepSync(10000);
      names = listNodes();
      say(`  hotpocket nodes up: ${names.length}`);
    } while (Date.now() < deadline && names.length < 3);
    sleepSync(25000);
  }
  run('docker', ['ps', '--format', '{{.Names}}  {{.Status}}  {{.Ports}}']);

  step('node logs');
  for (const n of names) {
    say(`--- ${n}`);
    run('docker', ['logs', '--tail', '12', n]);
  }

  if (opts.skipDemo) {
    step('ledger-observe soak: letting the cluster run rounds against Xahau for 4 minutes (no demo)');
    sleepSync(240000);
  } else {
    step('peer demo (Alice on node 1, Bob on node 2)');
    const demoEnv = { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
    run(process.execPath, [path.join(HERE, 'demo-real.js'), 'wss://localhost:8081', 'wss://localhost:8082'], {
      cwd: ROOT, env: demoEnv, captureTo: path.join(OUT, 'demo.log'),
    });
  }

  step('node logs after the run');
  for (const n of listNodes()) {
    run('docker', ['logs', '--since', '12m', n], { captureTo: path.join(OUT, `${n}.log`), quiet: true });
  }
  const diagEnv = { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
  run(process.execPath, [path.join(HERE, 'diag-local.js')], {
    cwd: ROOT, env: diagEnv, captureTo: path.join(OUT, 'diag.log'),
  });

  step('done');
  fs.writeFileSync(doneFile, `finished ${new Date().toISOString()}\n`, 'utf8');
}

main();
