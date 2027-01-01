import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAccounting, checkAttribution, checkOutput, checkWalletLoad } from '../core/check-address-restart.mjs';

// Two possible wallet roles for the same witness-v2 fixture. No daemon or keys.
const address = 'qbcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0ssn39dp';
const bitcoin = 'bcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0s6cwaju';
const program = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const hex = '5220' + program;
const output = { scriptPubKey: { address, hex } };
const other = { address, scriptPubKey: hex, witness_version: 2, witness_program: program,
  ismine: false, ischange: false, labels: [] };

// The only permitted state change in this fixture is loading a wallet.
const pending = { txid: 'original', hex: '0102' };
function replay(startup = {}, first = {}, both = {}) {
  const loaded = [];
  const state = () => [startup, first, both][loaded.length];
  async function rpc(method, arg) {
    switch (method) {
      case 'listwallets': return state().wallets ?? [...loaded];
      case 'loadwallet': loaded.push(arg); return;
      case 'syncwithvalidationinterfacequeue': return;
      case 'getrawmempool': return state().pool ?? (loaded.length ? [pending.txid] : []);
      case 'getrawtransaction':
        assert.equal(arg, pending.txid);
        if (!loaded.length && !startup.raw) throw Object.assign(new Error('absent'), { code: -5 });
        return state().raw ?? pending.hex;
      default: assert.fail(method);
    }
  }
  rpc.wallet = name => async (method, txid) => {
    assert.equal(name, loaded.at(-1));
    if (method === 'getwalletinfo') return { unlocked_until: state().unlocked ?? 0 };
    assert.equal(method, 'gettransaction');
    assert.equal(txid, pending.txid);
    return { ...pending, confirmations: 0, ...state().entry };
  };
  return { rpc, loaded };
}

test('wallet recovery requires an empty startup, distinct from saved mempool replay', async () => {
  const saved = { pool: [pending.txid] };
  await checkWalletLoad(replay(saved).rpc, pending);
  await assert.rejects(checkWalletLoad(replay().rpc, pending));
  for (const bad of [saved, { wallets: ['sender'] }, { raw: pending.hex }]) {
    const { rpc, loaded } = replay(bad);
    await assert.rejects(checkWalletLoad(rpc, pending, 'sender'));
    assert.deepEqual(loaded, []);
  }
});

for (const order of [['sender', 'receiver'], ['receiver', 'sender']]) {
  test(`locked ${order[0]} alone restores the exact payment and the second load preserves it`, async () => {
    const { rpc, loaded } = replay();
    await checkWalletLoad(rpc, pending, order[0]);
    assert.deepEqual(loaded, order);
    for (const bad of [{ unlocked: 1 }, { pool: [] }, { pool: ['other'] },
      { pool: [pending.txid, pending.txid] }, { raw: '0103' }, { entry: { hex: '0103' } },
      { entry: { txid: 'other' } }, { entry: { confirmations: 1 } }]) {
      await assert.rejects(checkWalletLoad(replay({}, bad).rpc, pending, order[0]));
      await assert.rejects(checkWalletLoad(replay({}, {}, bad).rpc, pending, order[0]));
    }
    await assert.rejects(checkWalletLoad(replay({}, { wallets: order }).rpc, pending, order[0]));
  });
}

for (const change of [false, true]) {
  test(`locked wallet ${change ? 'change' : 'receipt'} must retain its owner, role and v2 program`, () => {
    const owner = { ...other, ismine: true, ischange: change, labels: change ? [] : ['receiver'] };
    checkAttribution(output, owner, other, change);
    for (const altered of [{ ismine: false }, { ischange: !change }, { labels: ['wrong'] },
      { address: bitcoin }, { scriptPubKey: hex.slice(0, -2) + 'ff' }, { witness_version: 1 },
      { witness_program: '00'.repeat(32) }]) {
      assert.throws(() => checkAttribution(output, { ...owner, ...altered }, other, change));
    }
    assert.throws(() => checkAttribution(output, owner, { ...other, ismine: true }, change));
    for (const invalid of [bitcoin, 'q' + bitcoin]) {
      const foreign = { scriptPubKey: { address: invalid, hex } };
      assert.throws(() => checkAttribution(foreign, { ...owner, address: invalid },
        { ...other, address: invalid }, change), /network|checksum/);
    }
  });
}

for (const isChange of [false, true]) {
  test(`detached and reconfirmed ${isChange ? 'change' : 'receipt'} counts once against the active block`, () => {
    const amount = isChange ? 37.99997090 : 12;
    const fee = 0.00002910;
    const entry = isChange
      ? { amount: -12, fee: -fee, details: [{ category: 'send', amount: -12 }] }
      : { amount: 12, details: [{ category: 'receive', amount: 12 }] };
    for (const tip of [undefined, 'replacement']) {
      const balance = { wallet_locked: true, spendable: tip ? amount : 0, unconfirmed: tip ? 0 : amount };
      const mine = tip || isChange ? { trusted: amount, untrusted_pending: 0 }
        : { trusted: 0, untrusted_pending: amount };
      const tx = { ...entry, confirmations: tip ? 1 : 0, blockhash: tip };
      const check = (b, m, t) => checkAccounting({ ...balance, ...b }, { ...mine, ...m },
        { ...tx, ...t }, { amount, fee, tip, isChange });
      check();
      assert.throws(() => check(tip ? { unconfirmed: amount } : { spendable: amount }));
      assert.throws(() => check({ wallet_locked: false }));
      assert.throws(() => check({}, { trusted: amount, untrusted_pending: amount }));
      for (const bad of [{ blockhash: 'disconnected' }, { fee: -2 * fee },
        { confirmations: tip ? 0 : 1 }, { details: [...entry.details, ...entry.details] }]) {
        assert.throws(() => check({}, {}, bad));
      }
    }
  });
}

for (const confirmed of [false, true]) {
  test(`a restarted wallet must expose exactly one original ${confirmed ? 'confirmed' : 'pending'} output`, () => {
    const entry = { txid: 'original', hex: '0102' };
    const out = { ...output, n: 1, value: 12 };
    const tx = { ...entry, vout: [out] };
    const coin = { txid: entry.txid, vout: 1, amount: 12, confirmations: Number(confirmed),
      address, scriptPubKey: hex };
    const check = (coins, fields) => checkOutput(coins, { ...entry, ...fields }, tx, 12, confirmed);
    assert.equal(check([coin]), out);
    assert.throws(() => check([]));
    assert.throws(() => check([coin, coin]));
    assert.throws(() => check([coin], { txid: 'different' }));
    assert.throws(() => check([coin], { hex: '0103' }));
    for (const bad of [{ txid: 'other' }, { vout: 0 }, { amount: 24 }, { address: bitcoin },
      { scriptPubKey: '00' }, { confirmations: Number(!confirmed) }]) {
      assert.throws(() => check([{ ...coin, ...bad }]));
    }
  });
}
