// Replay the three-cycle VM exercises offline. None contributes time
// to a continuous 24-hour or 72-hour run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { archivedRelayClient, cancellationRelay, cancellationTransport, verifyRefresh } from './refresh-evidence.mjs';

const root = new URL('../', import.meta.url);
const read = file => readFileSync(new URL(file, root));
const sha = file => createHash('sha256').update(read(file)).digest('hex');
const record = file => JSON.parse(read(`evidence/${file}.json`));
const hash = /^(?!0{64}$)[0-9a-f]{64}$/;
const count = n => Number.isSafeInteger(n) && n >= 0;
const ids = ['A', 'B', 'C'];
const hosts = ['10.17.17.1', '10.17.17.2', '10.17.17.3'];
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const zero = { rounds: 0, outages: 0, bytes: 0, received: 0, duplicate: 0, failed: false };
const relay = 'core/recovery-relay.mjs';
const originalRelay = '795064985f85202ed5ad7dac3f4d342598b23835ecefc839f23b30085aae0555';
const importRelay = '8f2e013b3bb7493625195419431bbc7d5a5c8640707920cfc1b74725d9794819';
const originalTransport = '31f63943cc9e01e9afc546cacfc0f7598c1fdb0d40cccc5d4615b254dc7f2c8e';
const files = [
  'link.mjs', 'lab/stability-guest.mjs', 'core/test-core.mjs', 'core/keypath.mjs',
  'core/bitcoin-rules.mjs', 'core/relay-cli.mjs', 'core/private-relay.mjs', 'core/relay-transport.mjs',
  relay, 'lab/cluster.py', 'lab/accept.py', 'lab/mesh.py', 'lab/native-init.sh',
  'lab/archive.py', 'lab/create-mesh.mjs', 'lab/stability.py',
];

function checkBaseline() {
  assert.deepEqual(record('v0.8/unsaved'), {
    network: 'private regtest', signal: 'SIGKILL', restarts: 2, explicitMempoolSaves: 0,
    dumpAbsentAtBothInterruptions: true, checkpointHeights: [102, 103],
    poolSizes: {
      beforeCrash: 2, beforeWalletLoad: 0, senderLoaded: 1, bothLoaded: 1,
      externalResubmitted: 2, confirmed: 0, afterRestart: 0,
    },
    lockedSenderReacceptedIdenticalBytes: true, externalAbsentFromBothWallets: true,
    externalResubmittedFromTestProcess: true, confirmedBothExactlyOnce: true,
    walletPaymentSats: 825_000_001, walletChangeSats: 4_174_997_089, walletFeeSats: 2910,
    externalFeeSats: 3000, tipsAndUtxoHashesMatched: true, verifyChainLevel4BothRestarts: true,
  });

  const baseline = record('native-relay/mesh-a');
  assert.equal(baseline.result, 'pass');
  assert.match(baseline.daemon_sha256, hash);
  if (existsSync(new URL('bin/qbitd-lab', root))) assert.equal(baseline.daemon_sha256, sha('bin/qbitd-lab'));
  const previous = baseline.events.find(e => e.id === 'C' && e.event === 'rejoin');
  const old = previous.sync;
  assert.deepEqual([previous.height, old.accepted, old.received, old.bytes], [102, 101, 202, 127840]);
  assert.deepEqual(old.sources.map(s => [s.host, s.ok, s.received, s.bytes]),
    hosts.slice(0, 2).map(host => [host, true, 101, 63920]));
  for (const key of ['duplicate', 'accepted']) {
    assert.equal(old.sources.reduce((sum, s) => sum + s[key], 0), 101);
  }
  const empty = baseline.events.find(e => e.id === 'C' && e.event === 'pull' && e.height === 102).sync;
  assert.deepEqual(empty.sources.map(s => [s.received, s.bytes]), [[0, 286], [0, 286]]);
  return baseline;
}

function checkPull({ id, sync }, received, bytes, alternateBytes) {
  const [first, second] = hosts.filter(host => host !== hosts[ids.indexOf(id)]);
  const totals = { accepted: received, staged: 0, received, duplicate: 0, bytes };
  const alternate = {
    host: second, ok: alternateBytes > 0, accepted: 0, staged: 0, received: 0, duplicate: 0, bytes: alternateBytes,
  };
  if (alternateBytes === 0) alternate.error = 'peer unavailable';
  assert.deepEqual(sync, {
    sources: [{ host: first, ok: true, ...totals }, alternate],
    ...totals, bytes: bytes + alternateBytes,
  });
}

function checkResources(current, prior) {
  const cumulative = (value, previous) => count(value) && (previous === undefined || value >= previous);
  assert.ok(count(current.usedDiskBytes) && current.usedDiskBytes > 0 && current.usedDiskBytes < 2 ** 31);
  for (const key of ['rxBytes', 'txBytes']) {
    assert.ok(current[key] > 0 && cumulative(current[key], prior?.[key]));
  }
  for (const name of ['daemon', 'relay']) {
    assert.ok(count(current[name].rssKiB) && current[name].rssKiB > 0);
    for (const key of ['cpuTicks', 'readBytes', 'writeBytes']) {
      assert.ok(cumulative(current[name][key], prior?.[name][key]));
    }
  }
}

function checkFollower(totals, prior, height) {
  assert.equal(totals.failed, false);
  assert.equal(totals.duplicate, 0);
  for (const key of ['rounds', 'outages', 'received', 'bytes']) {
    assert.ok(count(totals[key]) && totals[key] >= prior[key]);
  }
  const rounds = totals.rounds - prior.rounds;
  const outages = totals.outages - prior.outages;
  assert.ok(outages <= rounds);
  assert.ok(totals.received <= Math.max(0, height - 102));
  if (rounds === 0) assert.deepEqual(totals, prior);
}

function checkMeasurement(m, cycle, rows, started, last, archived) {
  const height = 102 + cycle;
  // Only the historical archive retained the supervisor process number.
  // Do not infer the version from the contents of the submitted report.
  assert.equal(Object.hasOwn(m, 'pid'), archived);
  if (archived) {
    assert.ok(count(m.pid) && m.pid > 0);
    if (last) assert.ok(m.pid === last.pid);
  }
  assert.deepEqual(m, {
    event: 'measurement', samples: cycle, cycles: cycle, hours: 0, height, tip: rows[0].tip,
    started_utc: m.started_utc, observed_utc: m.observed_utc, elapsed_seconds: m.elapsed_seconds,
    longest_gap_seconds: m.longest_gap_seconds, resources: rows.map(row => row.resources),
    follower: rows[2].totals, ...(archived && { pid: m.pid }),
  });
  // A tip can advance just before the corresponding poll finishes.
  assert.ok(m.follower.received >= cycle - 1);
  assert.ok(Date.parse(started) < Date.parse(m.started_utc));
  if (last) {
    assert.equal(m.started_utc, last.started_utc);
    assert.ok(Date.parse(last.observed_utc) < Date.parse(m.observed_utc));
  }
  const wall = (Date.parse(m.observed_utc) - Date.parse(m.started_utc)) / 1000;
  assert.ok(Number.isFinite(m.elapsed_seconds) && Math.abs(wall - m.elapsed_seconds) <= 15.01);
  const gap = m.elapsed_seconds - (last ? last.elapsed_seconds : 0);
  assert.ok(gap > 0 && gap <= 150);
  assert.ok(Number.isFinite(m.longest_gap_seconds) && m.longest_gap_seconds <= 150);
  return gap;
}

function checkPayment(take) {
  const verified = ids.map(id => take(id, 'verify', 102));
  const { txid, script, utxoHash, vout } = verified[0];
  assert.match(script, /^5220[0-9a-f]{64}$/);
  assert.match(utxoHash, hash);
  assert.ok([0, 1].includes(vout));
  for (const row of verified) {
    assert.equal(row.verified, true);
    assert.deepEqual(row.witnessBytes, [3309, 1952]);
    assert.equal(row.valueSats, 700_000_000);
    assert.deepEqual([row.txid, row.script, row.utxoHash, row.vout], [txid, script, utxoHash, vout]);
  }
  assert.equal(verified[1].walletSpendableSats, 700_000_000);
  return verified[0];
}

function checkRun(run, sources, daemon, archived) {
  assert.deepEqual(run.source_sha256, sources);
  assert.equal(run.result, 'pass');
  assert.equal(run.all_guests_powered_off, true);
  assert.equal(run.topology, 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet');
  assert.equal(run.daemon_sha256, daemon);
  assert.ok(Array.isArray(run.events));
  const active = new Map(), boots = new Set(), resources = new Map();
  const tips = new Map([[0, genesis]]);
  let index = 0, follower = zero;

  function take(id, event, height) {
    const row = run.events[index++];
    assert.deepEqual([row.id, row.event, row.height, row.pending], [id, event, height, 0]);
    assert.match(row.tip, hash);
    if (!tips.has(height)) tips.set(height, row.tip);
    assert.equal(row.tip, tips.get(height));
    assert.equal(row.chainwork, ((height + 1) * 2).toString(16).padStart(64, '0'));
    if (event === 'ready') {
      assert.match(row.boot, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.ok(!boots.has(row.boot) && !active.has(id));
      boots.add(row.boot);
      active.set(id, row.boot);
      assert.equal(row.offline, height === 1);
      assert.equal(row.ip, hosts[ids.indexOf(id)]);
      assert.deepEqual(row.peers, hosts.filter(host => host !== row.ip));
      assert.equal(row.core, 320100);
      assert.match(row.node, /^v24\./);
    } else if (id === 'C') {
      checkFollower(row.totals, follower, height);
      follower = row.totals;
    } else {
      assert.deepEqual(row.totals, zero);
    }
    assert.equal(active.get(id), row.boot);
    if (event === 'halt') {
      assert.equal(row.daemonStopped, true);
      active.delete(id);
    }
    if (event === 'sample') {
      checkResources(row.resources, resources.get(id));
      resources.set(id, row.resources);
    }
    return row;
  }

  take('A', 'ready', 0);
  const { recipient } = take('B', 'ready', 0);
  assert.match(recipient, /^qbcrt1z[a-z0-9]{58}$/);
  take('C', 'ready', 0);
  take('A', 'mine', 1);
  checkPull(take('B', 'pull', 1), 1, 804, 282);
  checkPull(take('C', 'pull', 1), 1, 804, 282);
  take('C', 'halt', 1);
  const payment = take('A', 'pay ' + recipient, 102);
  assert.match(payment.txid, hash);
  assert.deepEqual([payment.mempoolBeforeMining, payment.vsize, payment.feeSats], [1, 1455, 2910]);
  checkPull(take('B', 'pull', 102), 101, 63920, 0);
  take('C', 'ready', 1);
  const rejoin = take('C', 'rejoin', 102);
  checkPull(rejoin, 101, 63920, 286);
  assert.ok(rejoin.sync.bytes < 127840);
  const verified = checkPayment(take);
  assert.equal(verified.txid, payment.txid);

  take('C', 'watch 1000', 102);
  let last, longest = 0;
  for (let cycle = 1; cycle <= 3; ++cycle) {
    const h = 102 + cycle;
    const before = take('C', 'sample', h - 1).totals.outages;
    take('A', 'pause', h - 1);
    take('B', 'pause', h - 1);
    take('C', 'outage ' + (before + 1), h - 1);
    assert.ok(follower.outages > before);
    take('A', 'mine', h);
    take('A', 'resume', h);
    take('B', 'resume', h - 1);
    checkPull(take('B', 'pull', h), 1, 808, 286);
    if (cycle % 2) take('A', 'pause', h);
    take('C', 'caught ' + h, h);
    if (cycle % 2) take('A', 'resume', h);
    const rows = ids.map(id => take(id, 'sample', h));
    const measurement = run.events[index++];
    const gap = checkMeasurement(measurement, cycle, rows, run.started_utc, last, archived);
    longest = Math.max(longest, gap);
    assert.ok(Math.abs(longest - measurement.longest_gap_seconds) <= 0.011);
    last = measurement;
  }
  assert.ok(Date.parse(last.observed_utc) < Date.parse(run.completed_utc));
  const audits = ids.map(id => take(id, 'audit', 105));
  const final = audits[0].utxoHash;
  assert.match(final, hash);
  for (const row of audits) assert.equal(row.utxoHash, final);
  for (const id of ['C', 'B', 'A']) take(id, 'halt', 105);
  assert.equal(index, run.events.length);
  assert.equal(active.size, 0);
  assert.equal(boots.size, 4);
  assert.equal(tips.size, 6);
  assert.equal(follower.received, 3);
  assert.ok(follower.outages >= 3 && follower.bytes >= 3 * 808);
  tips.delete(0); // Both runs share the same genesis block.
  return [recipient, payment.txid, verified.script, verified.utxoHash, final, ...boots, ...tips.values()];
}

export function verifyStability(legacy = record('v0.8/stability'), prior = record('v0.12-dev.36/stability'),
                                current = record('v0.12-dev.37/stability')) {
  const baseline = checkBaseline();
  const sources = Object.fromEntries(files.map(file => [file, file === relay ? cancellationRelay :
    file === 'core/relay-cli.mjs' ? archivedRelayClient :
    file === 'core/relay-transport.mjs' ? cancellationTransport : sha(file)]));
  const historical = { ...sources, 'core/relay-transport.mjs': originalTransport };
  assert.equal(new Set([sources[relay], originalRelay, importRelay]).size, 3);
  assert.notEqual(sources['core/relay-transport.mjs'], originalTransport);
  assert.ok(Date.parse(baseline.completed_utc) < Date.parse(legacy.started_utc));
  assert.ok(Date.parse(legacy.completed_utc) < Date.parse(prior.started_utc));
  assert.ok(Date.parse(prior.completed_utc) < Date.parse(current.started_utc));
  const initial = checkRun(legacy, { ...historical, [relay]: originalRelay }, baseline.daemon_sha256, true);
  const imported = checkRun(prior, { ...historical, [relay]: importRelay }, baseline.daemon_sha256, false);
  const fresh = checkRun(current, sources, baseline.daemon_sha256, false);
  const observations = [genesis, ...initial, ...imported, ...fresh];
  assert.equal(new Set(observations).size, observations.length, 'Expected independent payment, ledger and guest records');
}

// The two controls delay the first reply. Only the import case has a
// page already available when the next source becomes eligible.
export function verifyImportGrace(previous = record('v0.12-dev.36/import-previous'),
                                  prior = record('v0.12-dev.36/import-current'),
                                  current = record('v0.12-dev.37/import-current')) {
  const daemonSha256 = record('v0.8/stability').daemon_sha256;
  const driverSha256 = sha('core/check-import-grace.mjs');
  const overlap = {
    alternateAnchor: genesis, received: 16, accepted: 8, duplicate: 8, responseBodyBytes: 8546,
  };
  assert.equal(new Set([cancellationRelay, originalRelay, importRelay]).size, 3);
  assert.ok(Date.parse(previous.completedUTC) < Date.parse(prior.completedUTC));
  assert.ok(Date.parse(prior.completedUTC) < Date.parse(current.completedUTC));
  const observations = new Set([genesis]);
  for (const [run, relaySha256] of [[previous, originalRelay], [prior, importRelay], [current, cancellationRelay]]) {
    const { tip, utxoHash, completedUTC } = run;
    for (const value of [tip, utxoHash]) {
      assert.match(value, hash);
      assert.ok(!observations.has(value));
      observations.add(value);
    }
    assert.deepEqual(run, {
      daemonSha256, driverSha256, relaySha256, processes: 4, blocks: 8, graceMs: 250, delayMs: 500,
      tip, utxoHash, completedUTC, stopped: true, slowReply: overlap,
      slowImport: relaySha256 === originalRelay ? overlap : {
        alternateAnchor: tip, received: 8, accepted: 8, duplicate: 0, responseBodyBytes: 4555,
      },
    });
  }
}

if (import.meta.main) {
  verifyStability();
  verifyImportGrace();
  verifyRefresh();
  console.log('Verified eight repeats in the guest control and none after refreshing the unanswered request.');
  console.log('Verified eight repeats for a late in-memory reply without cancellation, zero during a slow import.');
  console.log('Verified unsaved payments and three VM trials with three cycles and 64,206 rejoin bytes each.');
}
