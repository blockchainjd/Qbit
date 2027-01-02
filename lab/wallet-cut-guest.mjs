// Disposable VM only. No wallet data or signed bytes cross the serial console.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { release } from 'node:os';
import { createInterface } from 'node:readline';
import { checkAccounting, checkOutput, displace, sendPayment, snapshot } from '../core/check-address-restart.mjs';
import { waitFor } from '../core/p2p-node.mjs';
import { start } from '../core/test-core.mjs';

const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const dump = '/data/regtest/mempool.dat';
const receiverFirst = existsSync('/receiver-first');
const sats = coins => Math.round(coins * 100_000_000);
const signedHash = tx => createHash('sha256').update(tx.hex, 'hex').digest('hex');
const emit = (event, fields) => writeSync(1, 'QBIT ' + JSON.stringify({ id: 'A', event, boot, ...fields }) + '\n');
let stage = 'startup';

async function ledger(rpc) {
  assert.equal(await rpc('verifychain', 4, 0), true);
  const { height, bestblock: tip, hash_serialized_3: utxoHash } =
    await rpc('gettxoutsetinfo', 'hash_serialized_3');
  return { height, tip, utxoHash, verified: true };
}

async function pool(rpc) {
  await rpc('syncwithvalidationinterfacequeue');
  const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
  return { txids, sequence };
}

// Check the receiver before the sender can repopulate the pool, and again
// after loading the sender. Keep signed bytes and wallet details in the VM.
async function receipt(wallet, tx, tip) {
  const entry = await wallet('gettransaction', tx.txid);
  const coins = await wallet('listunspent', 0);
  checkOutput(coins, entry, tx, 12, tip !== undefined);
  checkAccounting(await wallet('getqbitbalance'), (await wallet('getbalances')).mine, entry,
    { amount: 12, tip, isChange: false });
  return { txid: entry.txid, signedSha256: signedHash(entry), outputs: coins.length,
    vout: coins[0].vout, sats: sats(coins[0].amount), confirmations: entry.confirmations };
}

// Reconstruct the payment from the first locked wallet or the sole non-coinbase
// transaction in the tip. The host sends no transaction, locator or resubmit RPC.
async function recover(rpc, tip) {
  const loads = [];
  let tx;
  const order = receiverFirst ? ['receiver', 'sender'] : ['sender', 'receiver'];
  for (const name of order) {
    assert.equal((await rpc('loadwallet', name)).name, name);
    const { txids, sequence } = await pool(rpc);
    const wallet = rpc.wallet(name);
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    if (!tx) {
      const ids = tip ? (await rpc('getblock', tip)).tx.slice(1) : txids;
      assert.equal(ids.length, 1);
      tx = tip ? await rpc('getrawtransaction', ids[0], true, tip)
        : await rpc('getrawtransaction', ids[0], true);
    }
    assert.deepEqual(txids, tip ? [] : [tx.txid]);
    assert.equal((await wallet('gettransaction', tx.txid)).hex, tx.hex);
    const wallets = await rpc('listwallets');
    assert.deepEqual(wallets.sort(), loads.length ? ['receiver', 'sender'] : [name]);
    const load = { name, locked: true, size: txids.length, sequence };
    if (receiverFirst) load.receipt = await receipt(rpc.wallet('receiver'), tx, tip);
    loads.push(load);
  }
  const reward = (await rpc('getblock', await rpc('getblockhash', 1), 2)).tx[0];
  const source = reward.vout[0].scriptPubKey.address;
  const target = tx.vout.find(out => out.value === 12).scriptPubKey.address;
  const change = tx.vout.find(out => out.value !== 12).value;
  const fee = -(await rpc.wallet('sender')('gettransaction', tx.txid)).fee;
  return { loads, expected: { source, target, change, fee, tx, txid: tx.txid } };
}

async function inspect(rpc, expected, state, sync) {
  const { tx, txid, fee } = expected;
  const tip = [102, 104].includes(state.height) ? state.tip : undefined;
  assert.equal(await rpc('getbestblockhash'), state.tip);
  const { receive, change } = await snapshot(rpc, expected, tip);
  const { txids, sequence } = await pool(rpc);
  assert.deepEqual(txids, tip ? [] : [txid]);
  assert.equal(tx.vin.length, 1);
  const { txid: input, vout } = tx.vin[0];
  assert.equal(vout, 0);
  assert.equal(input, (await rpc('getblock', await rpc('getblockhash', 1))).tx[0]);
  assert.equal(await rpc('gettxout', input, vout, true), null);
  for (const { coin } of [receive, change]) {
    const output = await rpc('gettxout', txid, coin.vout, true);
    assert.equal(output.value, coin.amount);
    assert.equal(output.scriptPubKey.hex, coin.scriptPubKey);
  }
  // Recheck both branches from the local disk after each cut.
  let branch;
  if (state.height >= 103) {
    const [old] = (await rpc('getchaintips')).filter(t => t.height === 102 && t.status === 'valid-fork');
    const detached = await rpc('getblock', old.hash);
    const parent = await rpc('getblockhash', 101);
    assert.equal(detached.confirmations, -1);
    assert.equal(detached.previousblockhash, parent);
    assert.deepEqual(detached.tx.slice(1), [txid]);
    const fork = await rpc('getblockhash', 102);
    const head = await rpc('getblockhash', 103);
    for (const block of [fork, head]) assert.equal((await rpc('getblock', block)).tx.length, 1);
    assert.ok((await rpc('getblockheader', head)).chainwork > detached.chainwork);
    branch = { parent, detached: old.hash, fork, head };
  }
  if (sync) execFileSync('/bin/sync');
  assert.equal(existsSync(dump), false);
  const { networkactive, connections } = await rpc('getnetworkinfo');
  return { ...state, branch, networkactive, connections, guestSync: sync, noDump: true, sequence,
    size: txids.length, lockedWallets: 2, payment: { txid, input,
      signedSha256: signedHash(tx),
      receiveVout: receive.coin.vout, changeVout: change.coin.vout,
      receiveSats: sats(receive.coin.amount), changeSats: sats(change.coin.amount), feeSats: sats(fee) },
    confirmations: receive.coin.confirmations, changeConfirmations: change.coin.confirmations };
}

async function run() {
  execFileSync('/bin/ip', ['link', 'set', 'eth0', 'down']);
  assert.equal(existsSync(dump), false);
  // As in retry-guest, a dead daemon's cookie can race the next startup
  // probe. Remove only that transient file on this disposable VM's reboot.
  if (existsSync('/data/regtest')) rmSync('/data/regtest/.cookie', { force: true });
  async function coldStart() {
    assert.equal(existsSync(dump), false);
    const node = await start('/bin/qbitd', '/data');
    const { rpc } = node;
    await waitFor('mempool replay', async () => (await rpc('getmempoolinfo')).loaded);
    assert.equal(existsSync(dump), false);
    assert.deepEqual(await rpc('listwallets'), []);
    return { node, rpc, state: await ledger(rpc), ...await pool(rpc) };
  }
  let cold = await coldStart();
  let preload;
  if (cold.state.height === 103 && cold.txids.length) {
    // Core may reaccept the detached payment during chain replay, even
    // without a saved pool. Record it before creating a separate cold
    // start with the clean shutdown's dump set aside and no wallets.
    assert.equal(cold.txids.length, 1);
    const [txid] = cold.txids;
    const tx = await cold.rpc('getrawtransaction', txid, true);
    assert.equal(await cold.node.shutdown(), 0);
    renameSync(dump, '/data/reorg.dump');
    preload = { ...cold.state, txid, signedSha256: signedHash(tx), size: 1, wallets: 0, dumpMoved: true };
    const before = cold.state;
    cold = await coldStart();
    assert.deepEqual(cold.state, before);
  }
  let { node, rpc, state, txids, sequence } = cold;
  assert.deepEqual(txids, []);
  emit('ready', { ...state, preload, kernel: release(), node: process.version, core: node.version,
    noDump: true, wallets: 0, size: txids.length, sequence });
  let expected;
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    stage = command;
    let loads;
    switch (command) {
      case 'send':
      case 'send-sync':
        ({ expected } = await sendPayment(rpc, async () => {
          // Persist the funded chain in both trials, before creating any payment.
          state = await ledger(rpc);
          assert.equal(state.height, 101);
          execFileSync('/bin/sync');
        }));
        await rpc('syncwithvalidationinterfacequeue');
        break;
      case 'recover':
      case 'reopen':
        ({ loads, expected } = await recover(rpc, command === 'reopen' ? state.tip : undefined));
        break;
      case 'confirm': {
        const { address } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
        const [tip] = await rpc('generatetoaddress', 1, address);
        await rpc('syncwithvalidationinterfacequeue');
        assert.equal((await rpc('getblockheader', tip)).previousblockhash, state.tip);
        state = await ledger(rpc);
        assert.equal(state.tip, tip);
        break;
      }
      case 'reorg':
      case 'reorg-sync': {
        const peer = await start('/bin/qbitd', mkdtempSync('/fork-'));
        try {
          const { address } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
          await displace(rpc, peer.rpc, state.tip, address);
          state = await ledger(rpc);
          assert.deepEqual(state, await ledger(peer.rpc));
        } finally {
          assert.equal(await peer.shutdown(), 0);
        }
        break;
      }
      case 'halt':
        assert.equal(await node.shutdown(), 0);
        emit(command, { daemonStopped: true });
        return;
      default: assert.fail();
    }
    emit(command, { loads, ...await inspect(rpc, expected, state, ['send-sync', 'confirm', 'reorg-sync'].includes(command)) });
  }
  assert.fail();
}

try {
  await run();
  process.exit(0);
} catch (error) {
  const line = error.stack?.match(/(?:native-guest|check-address-restart)\.mjs:(\d+):/)?.[1];
  emit('error', { stage, line, code: error.code });
  process.exit(1);
}
