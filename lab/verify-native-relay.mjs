// Offline consistency check of the two archived VM runs. This does not rerun Core.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { archivedRelayClient } from './refresh-evidence.mjs';

const root = new URL('../',import.meta.url);
const read = path => readFileSync(new URL(path,root));
const sha = path => createHash('sha256').update(read(path)).digest('hex');
const files = ['link.mjs','core/test-core.mjs','core/keypath.mjs','core/bitcoin-rules.mjs',
  'core/private-relay.mjs','core/relay-transport.mjs','core/relay-cli.mjs',
  'lab/native-guest.mjs','lab/native-init.sh','lab/native-mesh.py','lab/mesh.py',
  'lab/accept.py','lab/create-mesh.mjs','lab/archive.py'];
const sources = Object.fromEntries(files.map(path => [path,sha(path)]));
sources['core/relay-cli.mjs'] = archivedRelayClient;
// Both mesh reports predate the optional pre-header cancellation signal.
sources['core/relay-transport.mjs'] = '31f63943cc9e01e9afc546cacfc0f7598c1fdb0d40cccc5d4615b254dc7f2c8e';
const ips = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hash = /^[0-9a-f]{64}$/;
const boots = new Set();
// This fixture pays from one input to two 34-byte witness programs.
const stripped = 4 + 1 + 41 + 1 + 2 * (8 + 1 + 34) + 4;
const witness = 2 + 1 + (3 + 3309) + (3 + 1952);

function responseBytes(start,end) {
  // Header and tx count, then a fixed-size regtest coinbase with a payout
  // and a witness commitment. Block 102 also carries the signed payment.
  const coinbaseBlock = 80 + 1 + 4 + 2 + 1 + 43 + 1 + 43 + 47 + 34 + 4;
  const blocks = Array.from({length:end-start},(_,i) => {
    const size = coinbaseBlock + (start+i+1 === 102 ? stripped+witness : 0);
    return '00'.repeat(size);
  });
  return Buffer.byteLength(JSON.stringify({version:1,genesis,anchor:genesis,
    anchorHeight:start,tip:genesis,tipHeight:end,blocks}));
}

function outputScript(address) {
  assert.match(address,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  const bits = [...address.slice(7,-6)].map(c =>
    'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.indexOf(c).toString(2).padStart(5,'0')).join('');
  assert.equal(bits.slice(256),'0000');
  return '5220' + BigInt('0b'+bits.slice(0,256)).toString(16).padStart(64,'0');
}

function verify(label) {
  const report = JSON.parse(read('evidence/native-relay/mesh-'+label+'.json'));
  assert.equal(report.result,'pass');
  assert.ok(Number.isFinite(Date.parse(report.completed_utc)));
  assert.equal(report.topology,'Three QEMU TCG Linux VMs on one host, isolated socketpair Ethernet');
  assert.equal(report.transport,'Mutual TLS with pinned private peers; P2P disabled; RPC on guest loopback');
  assert.equal(report.independent_ext4_bytes_each,2 * 1024**3);
  assert.equal(report.all_guests_powered_off,true);
  assert.deepEqual(report.source_sha256,sources);
  assert.match(report.daemon_sha256,hash);
  if (existsSync(new URL('bin/qbitd-lab',root))) assert.equal(sha('bin/qbitd-lab'),report.daemon_sha256);
  const active = {}, tips = {0:genesis}, bytes = {};
  let index = 0;
  function take(id,event,height) {
    const row = report.events[index++];
    assert.deepEqual([row.id,row.event,row.height,row.pending],[id,event,height,0]);
    assert.match(row.tip,hash);
    tips[height] ??= row.tip;
    assert.equal(row.tip,tips[height]);
    assert.equal(row.chainwork,((height+1)*2).toString(16).padStart(64,'0'));
    if (event === 'ready') {
      assert.match(row.boot,/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.ok(!boots.has(row.boot));
      boots.add(row.boot);
      active[id] = row.boot;
      assert.equal(row.ip,ips[id]);
      assert.deepEqual(row.peers,Object.values(ips).filter(ip => ip !== row.ip));
      assert.equal(row.offline,height === 1);
      assert.match(row.node,/^v24\./);
      assert.match(row.kernel,/^\d+\.\d+\./);
      assert.equal(row.core,320100);
    }
    assert.equal(row.boot,active[id]);
    if (event === 'halt') {
      assert.equal(row.daemonStopped,true);
      delete active[id];
    }
    return row;
  }

  function pull(id,height,accepted,counts,rejoin=false) {
    const sync = take(id,rejoin ? 'rejoin' : 'pull',height).sync;
    const peers = Object.keys(ips).filter(name => name !== id);
    assert.equal(sync.sources.length,2);
    for (const [i,row] of sync.sources.entries()) {
      const count = counts[i];
      assert.equal(row.host,ips[peers[i]]);
      assert.equal(row.ok,count !== null);
      assert.equal(row.received,count ?? 0);
      assert.equal(row.staged,0);
      assert.ok([0,row.received].includes(row.accepted));
      assert.equal(row.duplicate,row.received-row.accepted);
      if (count === null) {
        assert.equal(row.error,'peer unavailable');
        assert.equal(row.bytes,0);
      } else {
        // On B's first pull, C still serves only the genesis block.
        const end = height === 1 && count === 0 ? 0 : height;
        assert.equal(row.bytes,responseBytes(end-count,end));
        bytes[(end-count)+'-'+end] = row.bytes;
      }
    }
    for (const key of ['accepted','received','bytes','staged']) {
      assert.equal(sync[key],sync.sources.reduce((n,row) => n+row[key],0));
    }
    assert.equal(sync.accepted,accepted);
  }

  take('A','ready',0);
  const {recipient} = take('B','ready',0);
  take('C','ready',0);
  take('A','mine',1);
  const pins = take('B','pins',0);
  for (const key of ['clientRejected','serverRejected','pairAccepted']) assert.equal(pins[key],true);
  pull('B',1,1,[1,0]);
  pull('C',1,1,[1,1]);
  take('C','halt',1);
  const pay = take('A','pay '+recipient,102);
  assert.match(pay.txid,hash);
  assert.equal(pay.mempoolBeforeMining,1);
  assert.equal(pay.vsize,Math.ceil((4*stripped+witness)/4));
  assert.equal(pay.feeSats,2 * pay.vsize);
  pull('B',102,101,[101,null]);
  take('C','ready',1);
  pull('C',102,101,[101,101],true);
  let utxo;
  for (const id of Object.keys(ips)) {
    pull(id,102,0,[0,0]);
    const row = take(id,'verify',102);
    assert.equal(row.verified,true);
    assert.equal(row.txid,pay.txid);
    assert.deepEqual(row.witnessBytes,[3309,1952]);
    assert.ok([0,1].includes(row.vout));
    assert.match(row.utxoHash,hash);
    assert.equal(row.script,outputScript(recipient));
    assert.equal(row.valueSats,700_000_000);
    if (id === 'B') assert.equal(row.walletSpendableSats,row.valueSats);
    utxo ??= {index:row.vout,digest:row.utxoHash};
    assert.deepEqual({index:row.vout,digest:row.utxoHash},utxo);
  }
  for (const id of ['C','B','A']) take(id,'halt',102);
  assert.equal(index,report.events.length);
  assert.equal(new Set(Object.values(tips)).size,3);
  return {bytes,daemon:report.daemon_sha256,recipient,txid:pay.txid,tip:pay.tip,
    first:tips[1],utxo:utxo.digest,completed:report.completed_utc};
}

const a = verify('a'), b = verify('b');
assert.equal(boots.size,8);
assert.equal(a.daemon,b.daemon);
assert.deepEqual(a.bytes,b.bytes);
for (const key of ['recipient','txid','tip','first','utxo','completed']) assert.notEqual(a[key],b[key]);
console.log('PASS: two independent native relay reports, eight boots, matching sources and payment checks.');
