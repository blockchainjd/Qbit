// Explicit offline regtest exercise with two temporary encrypted wallets.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeV2Address, v2Policy } from './witness-v2.mjs';
import { waitFor } from './p2p-node.mjs';

const qbit = { network: 'qbit-regtest', policy: 'ml-dsa-65' };
const bitcoin = 'bcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0s6cwaju';
const payment = 12;
const sats = coins => Math.round(coins * 100_000_000);

// The payment destination and the two wallets are independent of output order.
export function checkAttribution(output, owner, other, change) {
  const { address, hex } = output.scriptPubKey;
  const script = decodeV2Address(address, qbit.network);
  assert.equal(script.toString('hex'), hex);
  assert.equal(v2Policy(script), 'unknown');
  assert.equal(v2Policy(script, qbit), 'ml-dsa-65');
  assert.throws(() => decodeV2Address(address, 'bitcoin-regtest'), /network/);
  for (const info of [owner, other]) {
    assert.equal(info.address, address);
    assert.equal(info.scriptPubKey, hex);
    assert.equal(info.witness_version, 2);
    assert.equal(info.witness_program, hex.slice(4));
  }
  assert.equal(owner.ismine, true);
  assert.equal(other.ismine, false);
  assert.equal(owner.ischange, change);
  assert.equal(other.ischange, false);
  assert.deepEqual(owner.labels, change ? [] : ['receiver']);
}

// QBIT requires confirmation even when Core trusts the sender's own change.
export function checkAccounting(balance, mine, entry, { amount, fee, tip, isChange }) {
  const confirmed = tip !== undefined;
  const trusted = confirmed || isChange;
  assert.equal(balance.wallet_locked, true);
  assert.equal(balance.spendable, confirmed ? amount : 0);
  assert.equal(balance.unconfirmed, confirmed ? 0 : amount);
  assert.equal(mine.trusted, trusted ? amount : 0);
  assert.equal(mine.untrusted_pending, trusted ? 0 : amount);
  assert.equal(entry.confirmations, confirmed ? 1 : 0);
  assert.equal(entry.blockhash, tip);
  assert.equal(entry.amount, isChange ? -payment : payment);
  assert.equal(entry.fee, isChange ? -fee : undefined);
  assert.deepEqual(entry.details.map(d => [d.category, d.amount]),
    [[isChange ? 'send' : 'receive', entry.amount]]);
}

// Replaying the wallet must neither duplicate an output nor replace it with
// a different outpoint of the same value.
export function checkOutput(coins, entry, tx, amount, confirmed) {
  assert.equal(coins.length, 1);
  const [coin] = coins;
  assert.equal(entry.txid, tx.txid);
  assert.equal(entry.hex, tx.hex);
  assert.equal(coin.txid, tx.txid);
  assert.equal(coin.amount, amount);
  assert.equal(coin.confirmations, confirmed ? 1 : 0);
  const out = tx.vout.find(o => o.n === coin.vout);
  assert.ok(out);
  assert.equal(out.value, amount);
  assert.equal(out.scriptPubKey.address, coin.address);
  assert.equal(out.scriptPubKey.hex, coin.scriptPubKey);
  return out;
}

// Check disk replay before either wallet loads. When the dump was moved,
// the first wallet must restore the exact signed bytes on its own.
export async function checkWalletLoad(rpc, pendingTx, recoverFirst) {
  const pool = pendingTx ? [pendingTx.txid] : [];
  assert.deepEqual(await rpc('listwallets'), []);
  assert.deepEqual(await rpc('getrawmempool'), recoverFirst ? [] : pool);
  if (recoverFirst) await assert.rejects(rpc('getrawtransaction', pendingTx.txid), { code: -5 });
  const order = recoverFirst === 'receiver' ? ['receiver', 'sender'] : ['sender', 'receiver'];
  const loaded = [];
  for (const name of order) {
    await rpc('loadwallet', name);
    await rpc('syncwithvalidationinterfacequeue');
    loaded.push(name);
    assert.deepEqual((await rpc('listwallets')).sort(), [...loaded].sort());
    const wallet = rpc.wallet(name);
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    assert.deepEqual(await rpc('getrawmempool'), pool);
    if (pendingTx) {
      assert.equal(await rpc('getrawtransaction', pendingTx.txid), pendingTx.hex);
      const entry = await wallet('gettransaction', pendingTx.txid);
      assert.equal(entry.txid, pendingTx.txid);
      assert.equal(entry.confirmations, 0);
      assert.equal(entry.hex, pendingTx.hex);
    }
  }
}

export async function snapshot(rpc, { txid, change, source, target, fee, tx }, tip) {
  const confirmed = tip !== undefined;
  assert.deepEqual(await rpc('getrawmempool'), confirmed ? [] : [txid]);
  if (confirmed) {
    assert.equal(await rpc('getbestblockhash'), tip);
    assert.deepEqual((await rpc('getblock', tip)).tx.slice(1), [txid]);
    assert.equal((await rpc('getblockstats', tip, ['totalfee'])).totalfee, sats(fee));
    assert.equal(await rpc('getrawtransaction', txid, false, tip), tx.hex);
  } else {
    assert.equal((await rpc('getmempoolentry', txid)).fees.base, fee);
    assert.equal(await rpc('getrawtransaction', txid), tx.hex);
  }
  assert.equal(tx.vout.length, 2);
  const sender = rpc.wallet('sender'), receiver = rpc.wallet('receiver');
  for (const invalid of [bitcoin, 'q' + bitcoin]) {
    assert.equal((await rpc('validateaddress', invalid)).isvalid, false);
    for (const wallet of [sender, receiver])
      await assert.rejects(wallet('getaddressinfo', invalid), { code: -5 });
  }
  async function inspect(wallet, other, isChange, amount) {
    const balance = await wallet('getqbitbalance');
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    const entry = await wallet('gettransaction', txid);
    checkAccounting(balance, (await wallet('getbalances')).mine, entry, { amount, fee, tip, isChange });
    const coins = await wallet('listunspent', 0);
    const out = checkOutput(coins, entry, tx, amount, confirmed);
    const [coin] = coins;
    assert.deepEqual(await wallet('listunspent'), confirmed ? coins : []);
    if (!confirmed) assert.equal(await rpc('gettxout', txid, coin.vout, false), null);
    assert.equal(coin.address === target, !isChange);
    assert.notEqual(coin.address, source);
    assert.equal((await rpc('decodescript', coin.scriptPubKey)).address, coin.address);
    const info = await wallet('getaddressinfo', coin.address);
    checkAttribution(out, info, await other('getaddressinfo', coin.address), isChange);
    return { coin, balance };
  }
  return { receive: await inspect(receiver, sender, false, payment),
    change: await inspect(sender, receiver, true, change) };
}

export async function sendPayment(rpc, beforeSend) {
  async function create(name) {
    const secret = randomBytes(32).toString('hex');
    await rpc('createwallet', name, false, true, secret);
    const wallet = rpc.wallet(name);
    await wallet('walletpassphrase', secret, 120);
    const address = await wallet('getnewqbitaddress', name);
    await wallet('walletlock');
    return { wallet, address, secret };
  }
  const { wallet, address: source, secret } = await create('sender');
  const { address: target } = await create('receiver');
  const { address: miner } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
  await rpc('generatetoaddress', 1, source);
  await rpc('generatetoaddress', 100, miner);
  await rpc('syncwithvalidationinterfacequeue');
  await beforeSend?.();
  await wallet('walletpassphrase', secret, 120);
  const { sent, txid, change, fee } = await wallet('sendqbit', target, payment, 2);
  await wallet('walletlock');
  assert.equal(sent, true);
  assert.ok(change > 0 && fee > 0);
  assert.equal(sats(payment) + sats(change) + sats(fee), sats(50));
  const tx = await rpc('getrawtransaction', txid, true);
  assert.equal(tx.txid, txid);
  return { miner, expected: { txid, change, source, target, fee, tx } };
}

export async function displace(rpc, peer, tip, miner) {
  // A separately mined branch wins on work alone. Neither side invalidates a block.
  for (let h = 1; h <= 101; ++h) {
    const hash = await rpc('getblockhash', h);
    assert.equal(await peer('submitblock', await rpc('getblock', hash, 0)), null);
  }
  const [fork, head] = await peer('generatetoaddress', 2, miner);
  assert.equal(await rpc('submitblock', await peer('getblock', fork, 0)), 'inconclusive');
  assert.equal(await rpc('getbestblockhash'), tip);
  assert.equal(await rpc('submitblock', await peer('getblock', head, 0)), null);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(await rpc('getbestblockhash'), head);
  assert.equal((await rpc('getblockheader', tip)).confirmations, -1);
}

async function reconfirm(rpc, peer, miner) {
  const [replacement] = await rpc('generatetoaddress', 1, miner);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(await peer('submitblock', await rpc('getblock', replacement, 0)), null);
  assert.equal(await peer('getbestblockhash'), replacement);
  assert.equal(await peer('verifychain', 4, 0), true);
  const digest = async call => (await call('gettxoutsetinfo', 'hash_serialized_3')).hash_serialized_3;
  const local = await digest(rpc);
  assert.match(local, /^[0-9a-f]{64}$/);
  assert.equal(await digest(peer), local);
  return replacement;
}

async function run(binary, binarySha256, mode) {
  const poolLoss = mode === '--pool-loss';
  const pending = mode === '--pending' || poolLoss;
  const reorg = mode === '--reorg' || pending;
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  assert.equal(process.env.NODE_USE_ENV_PROXY === '1' || /--use[-_]env[-_]proxy/.test(
    [process.env.NODE_OPTIONS, ...process.execArgv].join(' ')), false);
  const { start } = await import('./test-core.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'qbit-address-'));
  let node;
  try {
    node = await start(binary, dir);
    const { version } = node;
    let { rpc } = node;
    let daemonRestarts = 0;
    async function restart(pendingTx, recoverFirst) {
      const head = await rpc('getbestblockhash');
      assert.equal(await node.shutdown(), 0);
      node = null;
      // Simulate loss of only this clean shutdown's dump. Leave the wallets
      // and chain untouched, and keep the final confirmed restart ordinary.
      if (recoverFirst) renameSync(join(dir, 'regtest', 'mempool.dat'), join(dir, recoverFirst + '.dump'));
      node = await start(binary, dir);
      rpc = node.rpc;
      await waitFor('mempool replay', async () => (await rpc('getmempoolinfo')).loaded);
      assert.equal(await rpc('getbestblockhash'), head);
      await checkWalletLoad(rpc, pendingTx, recoverFirst);
      daemonRestarts++;
    }
    assert.equal(version, 320100);
    const { miner, expected } = await sendPayment(rpc);
    const { tx, change, fee } = expected;
    const pendingHeights = [];
    const firstWallets = [];
    async function checkPending(first) {
      await rpc('syncwithvalidationinterfacequeue');
      const unconfirmed = await snapshot(rpc, expected);
      if (pending) {
        pendingHeights.push(await rpc('getblockcount'));
        await restart(tx, poolLoss ? first : undefined);
        if (poolLoss) firstWallets.push(first);
        assert.deepEqual(await snapshot(rpc, expected), unconfirmed);
      }
    }
    if (pending) await checkPending('sender');
    const [tip] = await rpc('generatetoaddress', 1, miner);
    await rpc('syncwithvalidationinterfacequeue');
    const before = await snapshot(rpc, expected, tip);
    let confirmedTip = tip;
    if (reorg) {
      const peer = await start(binary, mkdtempSync(join(dir, 'fork-')));
      try {
        await displace(rpc, peer.rpc, tip, miner);
        await checkPending('receiver');
        confirmedTip = await reconfirm(rpc, peer.rpc, miner);
        assert.deepEqual(await snapshot(rpc, expected, confirmedTip), before);
      } finally {
        assert.equal(await peer.shutdown(), 0);
      }
    }
    await restart();
    assert.deepEqual(await snapshot(rpc, expected, confirmedTip), before);
    if (reorg) {
      assert.equal((await rpc('getblockheader', tip)).confirmations, -1);
      assert.equal(await rpc('getblockcount'), 104);
    }
    if (pending) assert.deepEqual(pendingHeights, [101, 103]);
    assert.equal(await rpc('verifychain', 4, 0), true);
    return { checkedAt: new Date().toISOString(), node: process.version, coreVersion: version,
      binarySha256, network: qbit.network, connections: 0, height: await rpc('getblockcount'),
      daemonRestarts, lockedWallets: 2, receiveSats: sats(payment), changeSats: sats(change),
      feeSats: sats(fee), confirmedOutputsPreserved: 2, rawPolicy: 'unknown', policy: qbit.policy,
      ...(poolLoss && { poolLoss: { heights: pendingHeights, cleanDumpsMoved: firstWallets.length, beforeWalletLoad: 0,
        firstWallets, afterEachWalletLoad: 1, unchangedTransaction: true,
        explicitSubmissions: 0, confirmedPoolSize: 0 } }),
      ...(mode === '--pending' && { pendingRestart: { heights: pendingHeights, beforeWalletLoad: 1,
        afterEachWalletLoad: 1, unchangedTransaction: true, confirmedPoolSize: 0 } }),
      ...(reorg && { reorg: { forkHeight: 101, detachedHeight: 102, pendingHeight: 103,
        replacementHeight: 104, pendingTransactions: 1, oldBlockInactive: true, matchingUtxoDigest: true } }),
      foreignAddressRejected: true, prefixRewriteRejected: true, verifyChain: true };
  } finally {
    try {
      if (node) assert.equal(await node.shutdown(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  const mode = process.argv[4];
  assert.ok(process.argv.length === 4 ||
    (process.argv.length === 5 && ['--reorg', '--pending', '--pool-loss'].includes(mode)),
    'Expected an offline lab binary, SHA-256 and optional --reorg, --pending or --pool-loss');
  console.log(JSON.stringify(await run(resolve(process.argv[2]), process.argv[3], mode), null, 2));
}
