// Replay the two eight-block transfers in order. The source and receiver
// independently report which request closed before it could carry a body.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GENESIS } from '../core/private-relay.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
// Public revision 26aa286 predates the tied-checkpoint flush RPC.
export const archivedRelayClient = 'e3b65bca9d80f677bfc932c061281be9a3a83ccb4adda60941da8d80f9ab5787';
// The dev.37 trials used the in-memory relay before restart persistence.
export const cancellationRelay = '66cae5e18abab52100de393fa997ad195f97e19240958bde8e8f45b1bafb0081';
// Pin the transport used for those same runs, before optional tip reads.
export const cancellationTransport = '12d177b6558311ca1b7c3d2f2572166a31c4e56164b25502f1396c7d59f6b9bd';
const sources = [
  'link.mjs', 'lab/refresh-guest.mjs', 'core/test-core.mjs', 'core/keypath.mjs',
  'core/bitcoin-rules.mjs', 'core/relay-cli.mjs', 'core/private-relay.mjs',
  'core/relay-transport.mjs', 'core/recovery-relay.mjs', 'lab/cluster.py',
  'lab/accept.py', 'lab/mesh.py', 'lab/native-init.sh', 'lab/archive.py',
  'lab/create-mesh.mjs', 'lab/refresh_trial.py',
];
const hosts = { A: '10.17.17.1', B: '10.17.17.2', C: '10.17.17.3' };
const hash = /^(?!0{64}$)[0-9a-f]{64}$/;
const bootId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fields = {
  ready: ['kernel', 'node', 'core', 'ip', 'peers', 'offline'],
  seed: ['anchor', 'bytes', 'accepted', 'duplicate', 'staged'],
  collect: ['graceMs', 'requests', 'sync'],
  refresh: ['graceMs', 'requests', 'sync'],
  audit: ['verified', 'utxoHash'],
  halt: ['daemonStopped'],
};

// At heights 1–16 each block has a single 248-byte serialized body
// including the header and the coinbase paying the test witness program.
function pageBytes(anchorHeight, tipHeight) {
  const blocks = Array(tipHeight - anchorHeight).fill('00'.repeat(248));
  return Buffer.byteLength(JSON.stringify({
    version: 1, genesis: GENESIS, anchor: GENESIS, anchorHeight, tip: GENESIS, tipHeight, blocks,
  }));
}

function checkTransfer(result, delayed, anchor, tip, height, refresh) {
  const full = pageBytes(height - 8, height);
  const empty = pageBytes(height, height);
  const graceMs = 1500;
  assert.ok(Number.isSafeInteger(delayed.delayMs) && delayed.delayMs > graceMs);
  assert.equal(delayed.closedBeforeHeaders, refresh);
  assert.equal(delayed.fullBytes, full);
  assert.deepEqual(delayed.anchors, refresh ? [anchor, tip] : [anchor]);

  const requests = [
    { host: hosts.A, anchor, bytes: refresh ? 0 : full, cancelled: refresh },
    { host: hosts.B, anchor, bytes: full, cancelled: false },
  ];
  if (refresh) requests.push({ host: hosts.A, anchor: tip, bytes: empty, cancelled: false });
  assert.equal(result.graceMs, graceMs);
  assert.deepEqual(result.requests, requests);

  const common = { ok: true, staged: 0, accepted: 0, received: 8, duplicate: 0, bytes: full };
  const sources = [
    refresh ? { ...common, host: hosts.A, refreshed: true, received: 0, bytes: empty }
            : { ...common, host: hosts.A, duplicate: 8 },
    { ...common, host: hosts.B, accepted: 8 },
  ];
  const bytes = requests.reduce((sum, row) => sum + row.bytes, 0);
  assert.deepEqual(result.sync, {
    sources, accepted: 8, staged: 0, received: refresh ? 8 : 16, duplicate: refresh ? 0 : 8, bytes,
  });
}

export function verifyRefresh(report = JSON.parse(read('evidence/v0.12-dev.37/refresh.json'))) {
  assert.equal(report.result, 'pass');
  assert.equal(report.all_guests_powered_off, true);
  assert.equal(report.topology, 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet');
  assert.equal(report.daemon_sha256, JSON.parse(read('evidence/v0.8/stability.json')).daemon_sha256);
  assert.deepEqual(report.source_sha256, Object.fromEntries(sources.map(path =>
    [path, path === 'core/recovery-relay.mjs' ? cancellationRelay :
      path === 'core/relay-cli.mjs' ? archivedRelayClient :
      path === 'core/relay-transport.mjs' ? cancellationTransport :
      createHash('sha256').update(read(path)).digest('hex')])));
  assert.ok(Date.parse(report.started_utc) < Date.parse(report.completed_utc));
  assert.ok(Array.isArray(report.events) && report.events.length === 22);

  const boots = new Map();
  const seen = new Set([GENESIS]);
  let tip = GENESIS;
  let index = 0;
  function take(id, event, height) {
    const row = report.events[index++];
    const expected = ['id', 'boot', 'event', 'height', 'tip', 'chainwork', 'pending', ...(fields[event] ?? [])];
    if (id === 'A' && event === 'audit') expected.push('anchors', 'delayMs', 'closedBeforeHeaders', 'fullBytes');
    assert.deepEqual(Object.keys(row).sort(), expected.sort());
    if (event === 'ready') {
      assert.match(row.boot, bootId);
      assert.ok(!seen.has(row.boot));
      seen.add(row.boot);
      boots.set(id, row.boot);
      assert.equal(row.ip, hosts[id]);
      assert.deepEqual(row.peers, Object.values(hosts).filter(host => host !== row.ip));
      assert.equal(row.offline, false);
      assert.equal(row.core, 320100);
      assert.match(row.node, /^v24\.\d+\.\d+$/);
      assert.match(row.kernel, /^\d+\.\d+\./);
      assert.equal(row.kernel, report.events[0].kernel);
      assert.equal(row.node, report.events[0].node);
    } else if (event === 'mine') {
      assert.match(row.tip, hash);
      assert.ok(!seen.has(row.tip));
      seen.add(row.tip);
      tip = row.tip;
    }
    const work = (2 * (height + 1)).toString(16).padStart(64, '0');
    assert.deepEqual([row.id, row.boot, row.event, row.height, row.tip, row.chainwork, row.pending],
                     [id, boots.get(id), event, height, tip, work, 0]);
    return row;
  }

  for (const id of 'ABC') take(id, 'ready', 0);
  for (const height of [8, 16]) {
    const anchor = tip;
    const refresh = height === 16;
    take('A', 'mine', height);
    const seed = take('B', 'seed', height);
    assert.deepEqual([seed.anchor, seed.bytes, seed.accepted, seed.duplicate, seed.staged],
                     [anchor, pageBytes(height - 8, height), 8, 0, 0]);
    take('A', refresh ? 'hold-refresh' : 'hold-control', height);
    if (!refresh) {
      take('C', 'control', height);
      take('A', 'release', height);
    }
    const result = take('C', refresh ? 'refresh' : 'collect', height);
    const audit = [...'ABC'].map(id => take(id, 'audit', height));
    const { utxoHash } = audit[0];
    assert.match(utxoHash, hash);
    assert.ok(!seen.has(utxoHash));
    seen.add(utxoHash);
    for (const row of audit) {
      assert.equal(row.verified, true);
      assert.equal(row.utxoHash, utxoHash);
    }
    checkTransfer(result, audit[0], anchor, tip, height, refresh);
  }
  for (const id of 'CBA') assert.equal(take(id, 'halt', 16).daemonStopped, true);
  assert.equal(index, report.events.length);
}
