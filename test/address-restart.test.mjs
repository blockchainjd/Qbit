import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

// Exercise the host verifier without starting a VM or needing any real wallet.
function trial(syncPending, receiverFirst, reorg) {
  const payment = { txid: 'a'.repeat(64), input: 'b'.repeat(64), signedSha256: 'c'.repeat(64),
    receiveVout: 1, changeVout: 0, receiveSats: 1_200_000_000, changeSats: 3_799_997_090, feeSats: 2910 };
  const ledger = height => ({ height, tip: String(height % 10).repeat(64),
    utxoHash: String(height % 10 + 1).repeat(64), verified: true, noDump: true });
  const pending = reorg ? 103 : 101;
  const branch = reorg ? { parent: ledger(101).tip, detached: ledger(102).tip,
    fork: 'f'.repeat(64), head: ledger(103).tip } : undefined;
  const ready = (boot, height) => ({ ...ledger(height), id: 'A', event: 'ready', boot, wallets: 0,
    size: 0, sequence: 1, core: 320100, node: 'v24.0.0' });
  const cut = boot => ({ id: 'A', event: 'power-cut', boot, status: -9 });
  function observation(boot, event, confirmations, sequence, guestSync, height = pending + confirmations) {
    const size = 1 - confirmations;
    const order = receiverFirst ? ['receiver', 'sender'] : ['sender', 'receiver'];
    const loads = ['recover', 'reopen'].includes(event) ? order.map(name => ({
      name, locked: true, size, sequence,
      receipt: receiverFirst ? { txid: payment.txid, signedSha256: payment.signedSha256,
        vout: payment.receiveVout, sats: payment.receiveSats, outputs: 1, confirmations } : undefined,
    })) : undefined;
    return { id: 'A', event, boot, ...ledger(height), sequence, size, loads, guestSync,
      branch: height >= 103 ? { ...branch } : undefined,
      networkactive: false, connections: 0, lockedWallets: 2, payment: { ...payment },
      confirmations, changeConfirmations: confirmations };
  }
  return {
    start: ready('one', 0),
    sent: observation('one', syncPending && !reorg ? 'send-sync' : 'send', 0, 2, syncPending && !reorg, 101),
    ...(reorg && {
      original: observation('one', 'confirm', 1, 3, true, 102),
      pending: observation('one', syncPending ? 'reorg-sync' : 'reorg', 0, 4, syncPending),
    }),
    firstCut: cut('one'),
    cold: { ...ready('two', pending), ...(reorg && !syncPending && { preload: {
      height: pending, tip: branch.head, utxoHash: ledger(pending).utxoHash, verified: true, wallets: 0,
      size: 1, txid: payment.txid, signedSha256: payment.signedSha256, dumpMoved: true,
    } }) },
    recovered: observation('two', 'recover', 0, 2, false),
    confirmed: observation('two', 'confirm', 1, 3, true),
    secondCut: cut('two'),
    final: ready('three', pending + 1),
    reopened: observation('three', 'reopen', 1, 1, false),
    halt: { id: 'A', event: 'halt', boot: 'three', daemonStopped: true },
  };
}

function rejectChanges(changes, receiverFirst = false, reorg = false) {
  const cases = [false, true].flatMap(sync => [null, ...changes].map(change => {
    const trace = trial(sync, receiverFirst, reorg);
    change?.(trace);
    if (reorg) return [sync, Object.values(trace), receiverFirst, reorg];
    return receiverFirst ? [sync, Object.values(trace), true] : [sync, Object.values(trace)];
  }));
  const result = execFileSync('python3', ['-B', 'test-support/wallet-cut.py'], {
    cwd: new URL('../', import.meta.url), input: JSON.stringify(cases), encoding: 'utf8', timeout: 10_000,
  });
  const expected = ['accepted', ...changes.map(() => 'rejected')];
  assert.deepEqual(result.trim().split('\n'), [...expected, ...expected]);
}

test('wallet power loss requires two SIGKILLs and three boots on matching ledgers', () => {
  rejectChanges([
    t => { t.firstCut.status = 0; }, t => { t.secondCut.status = -15; }, t => { t.final.boot = 'two'; },
    t => { t.sent.guestSync = !t.sent.guestSync; }, t => { t.confirmed.guestSync = false; },
    t => { t.cold.utxoHash = 'd'.repeat(64); }, t => { t.reopened.tip = 'd'.repeat(64); },
    t => { t.recovered.networkactive = true; }, t => { t.final.verified = false; }, t => { delete t.halt; },
  ]);
});

test('only a locked wallet may restore the pending payment once after power loss', () => {
  for (const receiverFirst of [false, true]) rejectChanges([
    t => { t.sent.noDump = false; }, t => { t.cold.noDump = false; },
    t => { t.cold.size = 1; }, t => { t.cold.wallets = 1; },
    t => { t.recovered.loads.reverse(); }, t => { t.reopened.loads.reverse(); },
    t => { t.recovered.loads[0].locked = false; }, t => { t.recovered.loads[0].size = 0; },
    t => { t.recovered.loads[1].size = 2; }, t => { t.recovered.loads[1].sequence++; },
    t => { t.recovered.lockedWallets = 1; }, t => { t.confirmed.sequence++; }, t => { t.reopened.size = 1; },
  ], receiverFirst);
});

test('a receiver loaded first must retain one original credit before and after loading the sender', () => {
  const changes = [];
  for (const stage of ['recovered', 'reopened']) {
    for (const index of [0, 1]) {
      changes.push(t => { delete t[stage].loads[index].receipt; });
      for (const bad of [{ outputs: 0 }, { outputs: 2 }, { sats: 0 }, { sats: 2_400_000_000 },
        { signedSha256: 'd'.repeat(64) }, { txid: 'e'.repeat(64) }, { vout: 0 },
        { confirmations: stage === 'recovered' ? 1 : 0 }]) {
        changes.push(t => { Object.assign(t[stage].loads[index].receipt, bad); });
      }
    }
  }
  rejectChanges(changes, true);
});

test('a second cut must preserve the same signed bytes, payment, change and single confirmation', () => {
  rejectChanges([
    t => { t.recovered.payment.signedSha256 = 'f'.repeat(64); }, t => { t.reopened.payment.txid = 'e'.repeat(64); },
    t => { t.recovered.payment.changeVout = 1; }, t => { t.reopened.payment.feeSats++; },
    t => { t.confirmed.confirmations = 0; }, t => { t.reopened.changeConfirmations = 2; },
    t => { for (const row of Object.values(t)) if (row.payment) row.payment.receiveSats *= 2; },
  ]);
});

test('a heavier branch must displace the first confirmation before the receiver restores the payment', () => {
  rejectChanges([
    t => { t.cold.preload = { ...t.cold.preload, wallets: 1 }; },
    t => { t.cold.preload = { ...t.cold.preload, dumpMoved: false }; },
    t => { t.cold.preload = { ...t.cold.preload, signedSha256: 'd'.repeat(64) }; },
    t => { t.cold.size = 1; }, t => { t.final.preload = { size: 1 }; },
    t => { delete t.original; }, t => { t.original.height = 103; }, t => { t.original.confirmations = 0; },
    t => { t.pending.confirmations = 1; }, t => { t.pending.size = 0; }, t => { t.pending.sequence++; },
    t => { t.pending.branch.detached = t.pending.branch.fork; }, t => { t.pending.branch.parent = t.pending.tip; },
    t => { t.recovered.branch.head = t.original.tip; }, t => { t.confirmed.tip = t.original.tip; },
    t => { t.reopened.branch.fork = t.original.tip; }, t => { t.recovered.loads.reverse(); },
    t => { t.recovered.loads[1].receipt.outputs++; }, t => { t.recovered.loads[0].receipt.confirmations++; },
    t => { t.reopened.loads[0].receipt.sats *= 2; }, t => { t.reopened.payment.feeSats *= 2; },
  ], true, true);
});
