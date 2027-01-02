// Model header linkage, block storage and relay scheduling. The independent
// native lab runs exercise proof of work and consensus on mined blocks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { requestFreshBlocks } from '../core/body-refresh.mjs';
import { GENESIS, locatorFor, MAX_BLOCKS } from '../core/private-relay.mjs';
import { recoveryPuller, follow } from '../core/recovery-relay.mjs';
import { PeerTipChangedError, StaleLocatorError } from '../core/relay-transport.mjs';

const A = '10.20.0.1', B = '10.20.0.2', C = '10.20.0.3';
const sha = b => createHash('sha256').update(b).digest();
const idOf = b => sha(sha(b.subarray(0,80))).reverse().toString('hex');

function branch(length,seed=1,shared=0) {
  const ids=[GENESIS], bodies=[null];
  for (let height=1; height<=length; ++height) {
    const raw = Buffer.alloc(81);
    Buffer.from(ids.at(-1),'hex').reverse().copy(raw,4);
    raw.writeUInt32LE(height <= shared ? 1 : seed,36);
    raw.writeUInt32LE(height,76);
    ids.push(idOf(raw));
    bodies.push(raw.toString('hex'));
  }
  return {ids,bodies};
}

function response(data) {
  return {data,bytes:Buffer.byteLength(JSON.stringify(data))};
}

function page({ids,bodies},locator,height=ids.length-1) {
  const anchor = locator.find(id => ids.slice(0,height+1).includes(id));
  const start = ids.indexOf(anchor);
  assert.notEqual(start,-1);
  return response({version:1,genesis:GENESIS,anchor,anchorHeight:start,tip:ids[height],tipHeight:height,
    blocks:bodies.slice(start+1,Math.min(height,start+MAX_BLOCKS)+1)});
}

function receiver(chain=branch(0)) {
  const active = chain.ids.slice();
  const stored = new Map(active.map((id,height)=>[id,{height,raw:chain.bodies[height]}]));
  const submitted = [];
  const rpc = async (method,arg)=>{
    switch (method) {
      case 'getblockchaininfo': return {blocks:active.length-1,bestblockhash:active.at(-1)};
      case 'getblockhash': return active[arg];
      case 'getblockheader': {
        if (!stored.has(arg)) throw Object.assign(new Error('Block not found'), { code: -5 });
        const {height} = stored.get(arg);
        return {height,confirmations:active[height] === arg ? active.length-height : -1};
      }
      case 'getblock': return stored.get(arg).raw;
      case 'getchaintips': return [{hash:submitted.at(-1),status:'valid-headers'}];
      case 'submitblock': {
        const b = Buffer.from(arg,'hex');
        const id = idOf(b);
        submitted.push(id);
        if (stored.has(id)) return 'duplicate';
        const previous = b.subarray(4,36).reverse().toString('hex');
        const height = stored.get(previous).height+1;
        stored.set(id,{height,raw:arg,previous});
        if (height < active.length) return 'inconclusive';
        let cursor = id;
        for (let i=height; active[i] !== cursor; --i) {
          active[i] = cursor;
          cursor = stored.get(cursor).previous;
        }
        return null;
      }
      default: assert.fail('Unexpected RPC '+method);
    }
  };
  return {active,rpc,submitted};
}

test('recovery refreshes the tip before asking the next peer for the same suffix',async ()=>{
  const target = receiver();
  const source = branch(101);
  const calls = [];
  const pull = recoveryPuller({rpc:target.rpc,hosts:[A,B],fetchPage:(host,locator)=>{
    const reply = page(source,locator);
    calls.push([host,locator[0],reply.bytes]);
    return reply;
  }});
  const first = await pull();
  assert.deepEqual(first.sources.map(s=>s.received),[101,0]);
  assert.deepEqual([first.accepted,first.received,first.duplicate],[101,101,0]);
  assert.equal(first.bytes,calls[0][2]+calls[1][2]);
  assert.ok(first.bytes < 2*calls[0][2]);
  const idle = await pull();
  assert.equal(idle.received,0);
  const tip = source.ids.at(-1);
  assert.deepEqual(calls.map(([host,id])=>[host,id]),[[A,GENESIS],[B,tip],[A,tip],[B,tip]]);
  assert.deepEqual(target.submitted,source.ids.slice(1));
});

test('recovery rejects bad and oversized pages and still imports a later valid source',async ()=>{
  const target = receiver();
  const source = branch(2);
  const pull = recoveryPuller({rpc:target.rpc,hosts:[A,B,C],fetchPage:(host,locator)=>{
    const {data} = page(source,locator);
    if (host === A) data.blocks = Array(MAX_BLOCKS+1).fill(data.blocks[0]);
    if (host === B) data.tip = GENESIS;
    return response(data);
  }});
  const stats = await pull();
  assert.deepEqual(stats.sources.map(s=>s.ok),[false,false,true]);
  assert.deepEqual(stats.sources.map(s=>s.accepted),[0,0,2]);
  for (const row of stats.sources.slice(0,2)) assert.equal(row.error,'block validation failed');
  assert.deepEqual(target.submitted,source.ids.slice(1));
  assert.deepEqual(target.active,source.ids);
});

test('recovery promotes a healthy alternate and resumes after every peer goes offline',async ()=>{
  const target = receiver();
  const source = branch(3);
  const online = new Map([[B,1]]);
  const calls = [];
  const pull = recoveryPuller({rpc:target.rpc,hosts:[A,B],fetchPage:(host,locator)=>{
    calls.push(host);
    if (!online.has(host)) throw new Error('private peer diagnostic');
    return page(source,locator,online.get(host));
  }});
  const initial = await pull();
  assert.equal(initial.accepted,1);
  assert.deepEqual(initial.sources.map(s=>s.ok),[false,true]);
  assert.doesNotMatch(JSON.stringify(initial),/private peer diagnostic/);
  online.set(A,2);
  online.set(B,2);
  const second = await pull();
  assert.deepEqual(calls,[A,B,B,A]);
  assert.deepEqual(second.sources.map(s=>[s.host,s.accepted]),[[A,0],[B,1]]);
  online.clear();
  const outage = await pull();
  assert.ok(outage.sources.every(s=>!s.ok && s.error === 'peer unavailable'));
  assert.equal(outage.bytes,0);
  assert.equal(target.active.at(-1),source.ids[2]);
  online.set(A,3);
  const restored = await pull();
  assert.equal(restored.accepted,1);
  assert.deepEqual(target.active,source.ids);
});

test('a slow primary allows alternate progress while concurrent callers share one pull',{timeout:3000},async ()=>{
  const target = receiver();
  const source = branch(2);
  const parked = Promise.withResolvers();
  const progressed = Promise.withResolvers();
  const calls = [];
  const rpc = async (op,...args)=>{
    const result = await target.rpc(op,...args);
    if (op === 'getblockchaininfo' && result.blocks === 2) progressed.resolve();
    return result;
  };
  const pull = recoveryPuller({rpc,hosts:[A,B],graceMs:1,fetchPage:(host,locator)=>{
    calls.push(host);
    return host === A ? parked.promise : page(source,locator);
  }});
  const pending = pull();
  assert.equal(pending,pull());
  await progressed.promise;
  assert.deepEqual(calls,[A,B]);
  assert.equal(pending,pull());
  parked.resolve(page(source,[GENESIS]));
  const stats = await pending;
  assert.deepEqual(stats.sources.map(s=>[s.accepted,s.duplicate]),[[0,2],[2,0]]);
  assert.deepEqual(target.active,source.ids);
});

for (const phase of ['last block', 'locator refresh', 'rejected tail']) {
  test('alternate requests use the accepted prefix when grace expires during ' + phase, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const target = receiver();
    const source = branch(4);
    const importing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const requests = [];
    const rpc = async (method, arg) => {
      const refresh = method === 'getblockchaininfo' && target.active.length === 4;
      const third = method === 'submitblock' && arg === source.bodies[3];
      if (phase === 'locator refresh' ? refresh : third) {
        importing.resolve();
        await resume.promise;
        if (phase === 'rejected tail') return 'refused';
      }
      return target.rpc(method, arg);
    };
    const rejected = phase === 'rejected tail';
    const accepted = rejected ? 2 : 3;
    const alternateHeight = rejected ? 2 : 4;
    const pull = recoveryPuller({
      rpc, hosts: [A, B], graceMs: 10,
      fetchPage(host, locator) {
        requests.push([host, locator[0]]);
        return page(source, locator, host === A ? 3 : alternateHeight);
      },
    });
    const pending = pull();
    await importing.promise;
    t.mock.timers.tick(10);
    await nextTurn();
    resume.resolve();
    const stats = await pending;
    assert.deepEqual(requests, [[A, GENESIS], [B, source.ids[accepted]]]);
    assert.equal(stats.sources[0].ok, !rejected);
    assert.equal(stats.sources[1].received, alternateHeight - accepted);
    assert.equal(stats.duplicate, 0);
    assert.equal(stats.accepted, alternateHeight);
    assert.deepEqual(target.active, source.ids.slice(0, alternateHeight + 1));
  });
}

test('a third peer waits for both imports when the slow first reply joins a busy queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = branch(4);
  const target = receiver();
  const primary = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const requests = [];
  const rpc = async (method, arg) => {
    if (method === 'submitblock' && arg === source.bodies[1]) await resume.promise;
    return target.rpc(method, arg);
  };
  const pull = recoveryPuller({
    rpc, hosts: [A, B, C], graceMs: 10,
    fetchPage(host, locator) {
      requests.push([host, locator[0]]);
      if (host === A) return primary.promise;
      return page(source, locator, host === B ? 2 : 4);
    },
  });
  const pending = pull();
  await nextTurn();
  t.mock.timers.tick(10); // A has not replied, so B may start.
  await nextTurn();
  t.mock.timers.tick(10); // Core is importing B's page.
  await nextTurn();
  primary.resolve(page(source, [GENESIS], 3));
  await nextTurn();
  resume.resolve();
  const stats = await pending;
  assert.deepEqual(requests, [[A, GENESIS], [B, GENESIS], [C, source.ids[3]]]);
  assert.deepEqual(stats.sources.map(s => s.received), [3, 2, 1]);
  // The two pages already on the wire overlap. Never hide those downloads.
  assert.equal(stats.duplicate, 2);
  assert.equal(stats.accepted, 4);
  assert.deepEqual(target.active, source.ids);
});

async function expireGrace(t) {
  await nextTurn();
  t.mock.timers.tick(10);
  await nextTurn();
}

test('a cancelled primary can still supply the suffix missing from the alternate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = receiver();
  const source = branch(5);
  const requests = [];
  const pull = recoveryPuller({
    rpc: target.rpc, hosts: [A, B], graceMs: 10,
    fetchPage(host, locator, signal) {
      requests.push({ host, locator, signal });
      if (requests.length === 1) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new StaleLocatorError()), { once: true });
        });
      }
      return page(source, locator, host === B ? 2 : 5);
    },
  });
  const pending = pull();
  await expireGrace(t);
  assert.equal(requests[0].signal.aborted, true);
  const stats = await pending;
  assert.deepEqual(requests.map(r => [r.host, r.locator[0]]), [[A, GENESIS], [B, GENESIS], [A, source.ids[2]]]);
  assert.ok(requests[1].signal instanceof AbortSignal);
  assert.equal(requests[2].signal, undefined);
  assert.deepEqual(stats.sources.map(s => [s.refreshed, s.accepted]), [[true, 3], [undefined, 2]]);
  assert.equal(stats.bytes, page(source, [GENESIS], 2).bytes + page(source, [source.ids[2]]).bytes);
  assert.deepEqual([stats.received, stats.accepted, stats.duplicate], [5, 5, 0]);
  assert.deepEqual(target.submitted, source.ids.slice(1));
});

test('one retry counts the overlap, then both checkpoints survive an idle poll and a disconnect at 33', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = receiver();
  let source = branch(24);
  const slow = [];
  const release = Promise.withResolvers();
  const heights = new Map([[A, 24], [B, 8], [C, 16]]);
  let requests;
  let offline;
  const pull = recoveryPuller({
    rpc: target.rpc, hosts: [...heights.keys()], graceMs: 10,
    async fetchPage(host, locator, signal) {
      if (host === C) await release.promise;
      if (host === offline) {
        requests.push([host, locator, null]);
        throw new Error('disconnected');
      }
      const response = page(source, locator, heights.get(host));
      requests?.push([host, locator, response.data.anchor]);
      if (requests || host !== A) return response;
      // Deliver valid headers to the real client but hold both bodies.
      const { data, bytes } = response;
      const reply = Object.assign(new Readable({ read() {} }), {
        statusCode: 200, complete: false,
        headers: { 'content-type': 'application/json', 'content-length': String(bytes) },
      });
      slow.push({ anchor: locator[0], reply, data, signal });
      const link = { host: '10.20.0.4', forPeer: () => ({
        get(options, accept) { accept(reply); return new EventEmitter(); },
      }) };
      return requestFreshBlocks(link, host, 4719, locator, signal);
    },
  });
  const pending = pull();
  await expireGrace(t);
  assert.deepEqual(slow.map(row => row.anchor), [GENESIS, source.ids[8]]);
  const [first, retry] = slow;
  assert.ok(first.signal.aborted && first.reply.destroyed);
  assert.equal(retry.signal, undefined);
  release.resolve();
  await nextTurn();
  assert.equal(target.active.at(-1), source.ids[16]);
  assert.equal(retry.reply.destroyed, false);
  retry.reply.complete = true;
  retry.reply.push(Buffer.from(JSON.stringify(retry.data)));
  retry.reply.push(null);
  const stats = await pending;
  assert.equal(slow.length, 2);
  const sizes = [page(source, [source.ids[8]]), page(source, [GENESIS], 8),
    page(source, [source.ids[8]], 16)].map(p => p.bytes);
  assert.deepEqual(stats.sources.map(row => row.bytes), sizes);
  assert.equal(stats.bytes, sizes.reduce((a, b) => a + b));
  assert.equal(stats.sources[0].refreshed, true);
  assert.deepEqual([stats.received, stats.accepted, stats.duplicate, stats.staged], [32, 24, 8, 0]);
  assert.deepEqual(target.submitted, [...source.ids.slice(1, 17), ...source.ids.slice(9)]);
  assert.deepEqual(target.active, source.ids);

  // The first idle poll should still contact all sources and count only empty pages.
  const submitted = target.submitted.slice();
  const at24 = await locatorFor(target.rpc);
  requests = [];
  const idle = await pull();
  const empty = { received: 0, accepted: 0, duplicate: 0, staged: 0 };
  const sources = Array.from(heights, ([host, height]) => ({
    host, ok: true, ...empty, bytes: page(source, [source.ids[height]], height).bytes,
  }));
  assert.deepEqual(requests, Array.from(heights, ([host, height]) =>
    [host, at24, source.ids[height]]));
  assert.deepEqual(idle, { ...empty, sources, bytes: sources.reduce((n, row) => n + row.bytes, 0) });
  assert.deepEqual(target.submitted, submitted);
  assert.deepEqual(target.active, source.ids);

  // Only A advances. At 33 neither lagging tip is in the ordinary locator.
  source = branch(33);
  heights.set(A, 33);
  requests = [];
  const growth = await pull();
  const [tip, ...tail] = await locatorFor(target.rpc);
  const { ids } = source;
  assert.equal(tip, ids[33]);
  assert.ok(!tail.includes(ids[8]) && !tail.includes(ids[16]));
  assert.deepEqual(requests, [
    [A, at24, ids[24]],
    [B, [tip, ids[8], ...tail], ids[8]],
    [C, [tip, ids[16], ...tail], ids[16]],
  ]);
  const delta = { ...empty, received: 9, accepted: 9 };
  const live = { host: A, ok: true, ...delta, bytes: page(source, [ids[24]]).bytes };
  const expected = [live, ...sources.slice(1)];
  assert.deepEqual(growth, { ...delta, sources: expected, bytes: expected.reduce((n, row) => n + row.bytes, 0) });
  assert.deepEqual(target.submitted, [...submitted, ...ids.slice(25)]);
  assert.deepEqual(target.active, ids);

  // A failed request must not discard the height-16 source's checkpoint.
  const at33 = { host: A, ok: true, ...empty, bytes: page(source, [tip]).bytes };
  const unavailable = { host: C, ok: false, ...empty, bytes: 0, error: 'peer unavailable' };
  for (const connected of [false, true]) {
    offline = connected ? undefined : C;
    requests = [];
    const poll = await pull();
    assert.deepEqual(requests, [
      [A, [tip, ...tail], tip],
      [B, [tip, ids[8], ...tail], ids[8]],
      [C, [tip, ids[16], ...tail], connected ? ids[16] : null],
    ]);
    const replies = [at33, sources[1], connected ? sources[2] : unavailable];
    assert.deepEqual(poll, { ...empty, sources: replies, bytes: replies.reduce((n, row) => n + row.bytes, 0) });
    assert.deepEqual(target.submitted, [...submitted, ...ids.slice(25)]);
    assert.deepEqual(target.active, ids);
  }
});

async function checkpointLab(t, length = 34) {
  const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-relay-'));
  t.after(() => rmSync(checkpointDir, { recursive: true, force: true }));
  const source = branch(length);
  const heights = new Map([[A, 8], [B, 16], [C, 33]]);
  // Each call starts a fresh puller. Only the checkpoint directory survives.
  async function poll({ target = receiver(branch(33)), fault, requests = [] } = {}) {
    const stats = await recoveryPuller({
      rpc: target.rpc, hosts: [...heights.keys()], checkpointDir, checkpointScope: 'lab-1',
      fetchPage(host, locator) {
        if (host === B && fault === 'offline') throw new Error('disconnected');
        const reply = page(source, locator, heights.get(host));
        requests.push([host, locator, reply.data.anchor]);
        if (host === B && fault === 'invalid') reply.data.tip = GENESIS;
        return reply;
      },
    })();
    return { target, requests, stats };
  }
  const initial = await poll({ target: receiver() });
  assert.deepEqual(initial.stats.sources.map(s => s.accepted), [8, 8, 17]);
  return { poll, heights, ids: source.ids, file: join(checkpointDir, 'relay-checkpoints.json') };
}

test('a fresh receiver restores both sparse checkpoints after an outage and pulls only new work', async t => {
  const { poll, heights, ids } = await checkpointLab(t);
  const outage = await poll({ fault: 'offline' });
  assert.deepEqual(outage.stats.sources.map(s => s.ok), [true, false, true]);
  const { target, requests, stats } = await poll();
  const [tip, ...tail] = await locatorFor(target.rpc);
  assert.deepEqual(requests, [
    [A, [tip, ids[8], ...tail], ids[8]],
    [B, [tip, ids[16], ...tail], ids[16]],
    [C, [tip, ...tail], ids[33]],
  ]);
  assert.ok(stats.sources.every(s => s.ok));
  assert.deepEqual([stats.received, stats.duplicate, stats.staged], [0, 0, 0]);
  assert.deepEqual(target.submitted, []);
  assert.deepEqual(target.active, ids.slice(0, 34));
  heights.set(C, 34);
  const next = await poll();
  assert.deepEqual([next.stats.received, next.stats.accepted, next.stats.duplicate], [1, 1, 0]);
  assert.deepEqual(next.target.submitted, [ids[34]]);
  assert.deepEqual(next.target.active, ids);
});

test('a partial replacement leaves the last active checkpoint usable after Core advances', async t => {
  const { poll, file, heights, ids } = await checkpointLab(t, 49);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.tip, ids[33]);
  const partial = JSON.stringify({ ...saved, tip: ids[41] }).slice(0, -1);
  writeFileSync(file + '.partial', partial, { mode: 0o600 });
  for (const height of [41, 49]) {
    heights.set(C, height);
    const { target, requests, stats } = await poll({ target: receiver(branch(41)) });
    assert.deepEqual(requests.map(([, , anchor]) => anchor), [ids[8], ids[16], ids[41]]);
    assert.ok(stats.sources.every(s => s.ok));
    assert.deepEqual([stats.received, stats.accepted, stats.duplicate, stats.staged],
      [height - 41, height - 41, 0, 0]);
    assert.deepEqual(target.submitted, ids.slice(42, height + 1));
    assert.deepEqual(target.active, ids.slice(0, height + 1));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).tip, ids[height]);
  }
});

for (const tip of [33, 41, 512]) {
  test(`a lagging source advances during receiver power loss with live tip ${tip}`, async t => {
    const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-moving-'));
    t.after(() => rmSync(checkpointDir, { recursive: true, force: true }));
    const source = branch(tip);
    const heights = new Map([[A, 24], [B, 16], [C, 8]]);
    const requests = [];
    const open = target => recoveryPuller({
      rpc: target.rpc, hosts: [...heights.keys()], checkpointDir,
      fetchPage(host, locator) {
        const reply = page(source, locator, heights.get(host));
        requests.push({ host, locator, anchor: reply.data.anchor });
        return reply;
      },
    });
    const saved = await open(receiver())();
    assert.deepEqual(saved.sources.map(s => s.accepted), [24, 0, 0]);
    requests.length = 0;

    // Core persisted a later prefix than the last completed relay poll.
    const prior = tip === 512 ? tip : 33;
    const moving = tip === 512 ? tip - 13 : 28;
    heights.set(A, tip);
    heights.set(B, moving);
    const target = receiver(branch(prior));
    const poll = open(target);
    const stats = await poll();
    assert.deepEqual(requests.map(r => r.anchor), [prior, moving, 8].map(h => source.ids[h]));
    assert.ok(stats.sources.every(s => s.ok));
    assert.deepEqual([stats.received, stats.accepted, stats.duplicate, stats.staged],
      [tip - prior, tip - prior, 0, 0]);
    assert.deepEqual(target.submitted, source.ids.slice(prior + 1));
    const sparse = await locatorFor(target.rpc);
    for (const { locator } of requests.slice(1)) {
      assert.ok(locator.length <= 64);
      assert.equal(locator.length, new Set(locator).size);
      assert.deepEqual(locator.filter(id => sparse.includes(id)), sparse);
      assert.equal(locator.at(-1), GENESIS);
    }
    requests.length = 0;
    const idle = await poll();
    assert.equal(idle.received, 0);
    assert.ok(idle.sources.every(s => s.ok));
    assert.deepEqual(requests[0].locator, sparse);
  });
}

for (const outages of [1, 3]) {
  test(`a moving peer returns after ${outages} missed recovery poll(s) without replaying its suffix`, async t => {
    const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-return-'));
    t.after(() => rmSync(checkpointDir, { recursive: true, force: true }));
    const source = branch(49);
    const heights = new Map([[A, 24], [B, 16], [C, 8]]);
    const requests = new Map();
    const open = target => recoveryPuller({
      rpc: target.rpc, hosts: [...heights.keys()], checkpointDir,
      fetchPage(host, locator) {
        requests.set(host, locator);
        if (!heights.get(host)) throw new Error('offline');
        return page(source, locator, heights.get(host));
      },
    });
    assert.equal((await open(receiver())()).accepted, 24);
    const target = receiver(branch(33));
    const poll = open(target);
    heights.set(B, 0);
    for (let i = 0; i < outages; ++i) {
      heights.set(A, i < 2 ? 41 : 49);
      const stats = await poll();
      assert.deepEqual(stats.sources.map(s => s.ok), [true, false, true]);
      assert.equal(stats.duplicate, 0);
      assert.equal(stats.received, stats.accepted);
    }
    heights.set(B, 28);
    const back = await poll();
    assert.ok(back.sources.every(s => s.ok));
    assert.deepEqual([back.received, back.duplicate, back.staged], [0, 0, 0]);
    assert.deepEqual(target.submitted, source.ids.slice(34, heights.get(A) + 1));
    const sparse = await locatorFor(target.rpc);
    assert.deepEqual(requests.get(A), sparse);
    assert.deepEqual(requests.get(C), [sparse[0], source.ids[8], ...sparse.slice(1)]);
    assert.deepEqual(requests.get(B).slice(0, heights.get(A) - 27),
      source.ids.slice(28, heights.get(A) + 1).reverse());
    assert.equal((await poll()).received, 0);
    assert.deepEqual(requests.get(B), [sparse[0], source.ids[28], ...sparse.slice(1)]);
  });
}

for (const height of [33, 41]) {
  test(`a second restart at ${height} remembers only the peer that missed recovery`, async t => {
    const { file, heights, ids, poll } = await checkpointLab(t, 41);
    const state = JSON.parse(readFileSync(file));
    // The old file is at 24, Core at 33. B moved from 16 to 28.
    state.tip = state.peers[2][1] = ids[24];
    writeFileSync(file, JSON.stringify(state));
    heights.set(B, 28);
    heights.set(C, height);
    const first = await poll({ fault: 'offline' });
    assert.deepEqual(first.stats.sources.map(s => s.ok), [true, false, true]);
    assert.deepEqual(first.target.submitted, ids.slice(34, height + 1));
    const persisted = readFileSync(file, 'utf8');
    const { target, requests, stats } = await poll({ target: receiver(branch(height)) });
    assert.deepEqual([stats.received, stats.duplicate, stats.staged], [0, 0, 0]);
    assert.ok(stats.sources.every(s => s.ok));
    assert.deepEqual(target.submitted, []);
    assert.deepEqual(target.active, ids.slice(0, height + 1));
    assert.deepEqual(JSON.parse(persisted).pending, [B]);
    assert.equal(JSON.parse(persisted).tip, ids[height]);
    const sparse = await locatorFor(target.rpc);
    assert.deepEqual(requests[0][1], [sparse[0], ids[8], ...sparse.slice(1)]);
    assert.deepEqual(requests[1][1], [...ids.slice(16, height + 1).reverse(),
      ...sparse.filter(id => ids.indexOf(id) < 16)]);
    assert.equal(requests[1][2], ids[28]);
    assert.deepEqual(requests[2][1], sparse);
    const settled = JSON.parse(readFileSync(file));
    assert.equal(Object.hasOwn(settled, 'pending'), false);
    assert.deepEqual(settled.peers[1], [B, ids[28]]);
    assert.equal((await poll({ target })).stats.received, 0);
  });
}

test('only verified peer hints can resume pending recovery at an unchanged tip', async t => {
  const { poll, file, ids } = await checkpointLab(t);
  const state = JSON.parse(readFileSync(file));
  for (const pending of [null, B, [B, B], [B, 'unknown'], [1]]) {
    writeFileSync(file, JSON.stringify({ ...state, pending }));
    const { requests, stats } = await poll();
    assert.equal(stats.received, 0);
    assert.equal(requests[1][1][1], ids[16]);
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(file)), 'pending'), false);
  }
  state.peers[1][1] = ids[34];
  writeFileSync(file, JSON.stringify({ ...state, pending: [B] }));
  const { requests, target } = await poll();
  assert.deepEqual(requests[1][1], await locatorFor(target.rpc));
});

test('an inactive or mismatched saved tip invalidates even individually active hints', async t => {
  const { poll, file, ids } = await checkpointLab(t);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.peers.find(([host]) => host === C)[1] = ids[32];
  const tip = branch(32, 2).ids[32];
  for (const confirmations of [-1, 2]) {
    writeFileSync(file, JSON.stringify({ ...saved, tip }));
    const target = receiver(branch(33));
    const rpc = target.rpc;
    target.rpc = (method, arg) => method === 'getblockheader' && arg === tip
      ? { confirmations, height: 32 } : rpc(method, arg);
    const { requests } = await poll({ target });
    const base = await locatorFor(rpc);
    assert.ok(requests.every(([, locator]) => !locator.includes(tip)));
    assert.deepEqual(requests.map(([, locator]) => locator), [base, base, base]);
  }
});

test('missing, malformed, unknown, inconsistent and unrelated caches use the ordinary locator', async t => {
  const { poll, file, ids } = await checkpointLab(t);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  rmSync(file);
  for (const contents of [undefined, '{', JSON.stringify({ ...saved, tip: ids[34] }),
    JSON.stringify({ ...saved, tip: ids[32] }),
    JSON.stringify({ ...saved, scope: 'another-lab' })]) {
    if (contents !== undefined) writeFileSync(file, contents, { mode: 0o600 });
    const { target, requests, stats } = await poll();
    const base = await locatorFor(target.rpc);
    assert.deepEqual(requests, [[A, base, GENESIS], [B, base, ids[9]], [C, base, ids[33]]]);
    assert.ok(stats.sources.every(s => s.ok));
    assert.deepEqual([stats.received, stats.duplicate, stats.accepted], [15, 15, 0]);
    assert.deepEqual(target.active, ids.slice(0, 34));
  }
});

test('an unknown block cannot seed a locator and a rejected page clears only its own checkpoint', async t => {
  const { poll, file, ids } = await checkpointLab(t);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.peers.find(([host]) => host === B)[1] = ids[34];
  writeFileSync(file, JSON.stringify(saved));
  const fallback = await poll();
  assert.ok(fallback.requests.every(([, locator]) => !locator.includes(ids[34])));
  assert.equal(fallback.stats.sources.find(s => s.host === B).duplicate, 7);
  const bad = await poll({ fault: 'invalid' });
  assert.deepEqual(bad.stats.sources.map(s => s.ok), [true, false, true]);
  const retry = await poll();
  assert.deepEqual(retry.stats.sources.map(s => s.duplicate), [0, 7, 0]);
  assert.deepEqual(retry.target.active, ids.slice(0, 34));
});

test('a checkpoint symlink stops recovery before any peer request and leaves its target untouched', async t => {
  const { poll, file } = await checkpointLab(t);
  const original = readFileSync(file);
  const target = file + '.other';
  renameSync(file, target);
  symlinkSync(target, file);
  const requests = [];
  await assert.rejects(poll({ requests }));
  assert.deepEqual(requests, []);
  assert.deepEqual(readFileSync(target), original);
});

test('a rejected tail refreshes a waiting primary once from the accepted prefix', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = receiver();
  const source = branch(4);
  const alternate = page(source, [GENESIS], 3);
  // Keep the header linked, but have the node reject the last block body.
  const refused = source.bodies[3].slice(0, 160) + 'ff';
  alternate.data.blocks[2] = refused;
  const requests = [];
  const pull = recoveryPuller({
    hosts: [A, B], graceMs: 10,
    rpc(method, ...args) {
      if (method === 'submitblock' && args[0] === refused) return 'refused';
      return target.rpc(method, ...args);
    },
    fetchPage(host, locator, signal) {
      requests.push([host, locator[0]]);
      if (host === B) return alternate;
      if (!signal) return page(source, locator);
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new StaleLocatorError()), { once: true });
      });
    },
  });
  const pending = pull();
  await expireGrace(t);
  const stats = await pending;
  assert.deepEqual(requests, [[A, GENESIS], [B, GENESIS], [A, source.ids[2]]]);
  assert.deepEqual(stats.sources.map(s => [s.ok, s.received, s.accepted]), [[true, 2, 2], [false, 3, 2]]);
  assert.equal(stats.sources[1].error, 'block validation failed');
  assert.equal(stats.bytes, alternate.bytes + page(source, [source.ids[2]]).bytes);
  assert.equal(stats.duplicate, 0);
  assert.deepEqual(target.active, source.ids);
});

test('a refreshed request keeps the lagging peer checkpoint outside the sparse locator', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = receiver();
  const source = branch(121);
  const locators = [];
  const stalled = Promise.withResolvers();
  let height = 120;
  const pull = recoveryPuller({
    rpc: target.rpc, hosts: [A, B], graceMs: 10,
    fetchPage(host, locator) {
      if (host === B) return page(source, locator, height);
      locators.push(locator);
      return locators.length === 2 ? stalled.promise : page(source, locator, 3);
    },
  });
  assert.equal((await pull()).accepted, 120);
  height++;
  const pending = pull();
  await expireGrace(t);
  stalled.reject(new StaleLocatorError());
  const stats = await pending;
  assert.deepEqual(locators.slice(1).map(ids => ids.slice(0, 2)), [
    [source.ids[120], source.ids[3]], [source.ids[121], source.ids[3]],
  ]);
  assert.deepEqual([stats.sources[0].refreshed, stats.received, stats.duplicate], [true, 1, 0]);
});

for (const condition of ['offline', 'unchanged', 'on a shorter fork']) {
  test('a stalled primary stays open when the alternate is ' + condition, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const target = receiver(branch(3));
    const source = branch(4);
    const stalled = Promise.withResolvers();
    let primary;
    const pull = recoveryPuller({
      rpc: target.rpc, hosts: [A, B], graceMs: 10,
      fetchPage(host, locator, signal) {
        if (host === A) {
          primary = signal;
          return stalled.promise;
        }
        if (condition === 'offline') throw new Error('unavailable');
        return condition === 'unchanged' ? page(source, locator, 3) : page(branch(1, 2), locator);
      },
    });
    const pending = pull();
    await expireGrace(t);
    assert.equal(primary.aborted, false);
    stalled.resolve(page(source, [source.ids[3]]));
    const stats = await pending;
    assert.ok(stats.sources.every(s => !Object.hasOwn(s, 'refreshed')));
    assert.equal(stats.sources[1].ok, condition !== 'offline');
    assert.equal(stats.staged, condition === 'on a shorter fork' ? 1 : 0);
    assert.equal(stats.accepted, 1);
    assert.deepEqual(target.active, source.ids);
  });
}

for (const failure of ['an unsolicited stale error', 'an ordinary failure after cancellation', 'a failed refresh']) {
  test('a peer gets no further requests after ' + failure, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const target = receiver();
    const stalled = Promise.withResolvers();
    const signals = [];
    const pull = recoveryPuller({
      rpc: target.rpc, hosts: [A, B], graceMs: 10,
      fetchPage(host, locator, signal) {
        if (host === B) return page(branch(1), locator);
        signals.push(signal);
        if (signals.length === 1) return stalled.promise;
        if (signals.length === 2) throw new StaleLocatorError();
        throw new Error('unexpected additional retry');
      },
    });
    const pending = pull();
    await nextTurn();
    const cancelled = failure !== 'an unsolicited stale error';
    if (cancelled) await expireGrace(t);
    assert.equal(signals[0].aborted, cancelled);
    const ordinary = Object.assign(new Error('private detail'), { name: 'StaleLocatorError' });
    stalled.reject(failure === 'an ordinary failure after cancellation' ? ordinary : new StaleLocatorError());
    const stats = await pending;
    const retry = failure === 'a failed refresh';
    assert.equal(signals.length, retry ? 2 : 1);
    if (retry) assert.equal(signals[1], undefined);
    assert.equal(stats.sources[0].refreshed, retry ? true : undefined);
    assert.equal(stats.sources[0].error, 'peer unavailable');
    assert.equal(stats.sources[1].accepted, 1);
  });
}

test('a late body counts in full even after another stalled request refreshes out of order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = receiver();
  const source = branch(4);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const requests = [];
  const pull = recoveryPuller({
    rpc: target.rpc, hosts: [A, B, C], graceMs: 10,
    fetchPage(host, locator, signal) {
      requests.push({ host, locator, signal });
      if (host === A) return first.promise;
      if (host === B && signal) return second.promise;
      return page(source, locator, host === C ? 2 : 3);
    },
  });
  const pending = pull();
  await expireGrace(t);
  await expireGrace(t);
  assert.ok(requests.slice(0, 2).every(r => r.signal.aborted));
  second.reject(new StaleLocatorError());
  await nextTurn();
  const late = page(source, [GENESIS]);
  first.resolve(late);
  const stats = await pending;
  assert.deepEqual(requests.map(r => r.host), [A, B, C, B]);
  assert.equal(requests[3].locator[0], source.ids[2]);
  assert.deepEqual(stats.sources.map(s => [s.received, s.duplicate, s.refreshed]), [
    [4, 3, undefined], [1, 0, true], [2, 0, undefined],
  ]);
  assert.equal(stats.sources[0].bytes, late.bytes);
  assert.deepEqual([stats.received, stats.accepted, stats.duplicate], [7, 4, 3]);
  assert.deepEqual(target.active, source.ids);
});

test('a shorter fork keeps its own checkpoint across outages, idle rounds and eventual takeover',async ()=>{
  const target = receiver(branch(140,2));
  const source = branch(150);
  const localTip = target.active.at(-1);
  let height = 137;
  const locators = [];
  const pull = recoveryPuller({rpc:target.rpc,hosts:[A],fetchPage:(_,locator)=>{
    locators.push(locator);
    if (!height) throw new Error('offline');
    return page(source,locator,height);
  }});
  const first = await pull();
  assert.deepEqual([first.staged,first.accepted],[128,0]);
  height = 0;
  assert.equal((await pull()).sources[0].ok,false);
  height = 137;
  assert.equal((await pull()).staged,9);
  assert.equal((await pull()).received,0);
  assert.equal(target.active.at(-1),localTip);
  height = 150;
  const final = await pull();
  assert.deepEqual([final.staged,final.accepted,final.duplicate],[3,10,0]);
  assert.deepEqual(locators.slice(1).map(l=>l.slice(0,2)),
    [128,128,137,137].map(h=>[localTip,source.ids[h]]));
  assert.deepEqual(target.active,source.ids);
  assert.equal((await pull()).received,0);
  assert.equal(locators.at(-1)[0],source.ids.at(-1));
});

test('follow closes the stale RPC client and reopens after a cookie rotation',{timeout:3000},async ()=>{
  const control = new AbortController();
  const events = [], reports = [];
  let attempts = 0;
  const open = async ()=>{
    const generation = ++attempts;
    events.push('open'+generation);
    if (generation === 2) throw new Error('no cookie while restarting');
    return {
      relay:{
        async pull() { events.push('poll'+generation); return {accepted:generation}; },
        async close() { events.push('close'+generation); },
      },
      async rpc() {
        if (generation === 1) throw new Error('old cookie rejected');
        return {blocks:3,bestblockhash:'ab'.repeat(32)};
      },
    };
  };
  await follow({open,interval:1,signal:control.signal,report:record=>{
    reports.push(record);
    if (reports.length === 3) control.abort();
  }});
  assert.deepEqual(events,['open1','poll1','close1','open2','open3','poll3','close3']);
  assert.deepEqual(reports,[{status:'waiting for local lab'},{status:'waiting for local lab'},
    {height:3,tip:'ab'.repeat(32),accepted:3}]);
});

test('follow recovers from a failed read and then a failed pull on the replacement relay',{timeout:3000},async t=>{
  const control = new AbortController();
  const events = [];
  let attempts = 0, reports = 0;
  const open = async ()=>{
    const generation = ++attempts;
    events.push('open'+generation);
    let pulls = 0;
    return {
      relay:{
        async pull() {
          events.push('pull'+generation);
          if (++pulls === 2 && generation === 2) throw new Error('relay unavailable');
          return {accepted:generation};
        },
        async close() { events.push('close'+generation); },
      },
      async rpc() {
        events.push('read'+generation);
        if (generation === 1) throw new Error('local read failed');
        return {blocks:10+generation,bestblockhash:String(generation).repeat(64)};
      },
    };
  };
  const signal = AbortSignal.any([control.signal,t.signal]);
  await follow({open,interval:1,signal,report:record=>{
    events.push(record);
    if (++reports === 4) control.abort();
  }});
  assert.deepEqual(events,[
    'open1','pull1','read1','close1',{status:'waiting for local lab'},
    'open2','pull2','read2',{height:12,tip:'2'.repeat(64),accepted:2},
    'pull2','close2',{status:'waiting for local lab'},
    'open3','pull3','read3',{height:13,tip:'3'.repeat(64),accepted:3},'close3',
  ]);
});

test('follow refuses to retry an initial identity failure',async ()=>{
  const control = new AbortController();
  let attempts = 0;
  const open = async ()=>{ ++attempts; throw new Error('wrong lab'); };
  await assert.rejects(follow({open,interval:1,signal:control.signal,report:()=>control.abort()}),/wrong lab/);
  assert.equal(attempts,1);
});

test('a lagging peer keeps its last checkpoint after the sparse active locator moves past it',async ()=>{
  const target = receiver();
  const source = branch(120);
  const shortRequests = [];
  const pull = recoveryPuller({rpc:target.rpc,hosts:[A,B],fetchPage:(host,locator)=>{
    if (host === A) shortRequests.push(locator);
    return page(source,locator,host === A ? 3 : 120);
  }});
  const sync = await pull();
  assert.deepEqual(sync.sources.map(s=>s.accepted),[3,117]);
  const settled = await pull();
  assert.ok(settled.sources.every(s=>s.ok));
  assert.equal(settled.received,0);
  assert.deepEqual(shortRequests[1].slice(0,2),[source.ids[120],source.ids[3]]);
  assert.deepEqual(target.submitted,source.ids.slice(1));
});

test('a rejected tail leaves its accepted prefix available to the next source',async ()=>{
  const target = receiver();
  const source = branch(3);
  const rpc = (op,arg)=>op === 'submitblock' && arg === source.bodies[3] ?
    'refused' : target.rpc(op,arg);
  const pull = recoveryPuller({rpc,hosts:[A,B],fetchPage:(host,locator)=>
    page(source,locator,host === A ? 3 : 2)});
  const stats = await pull();
  assert.deepEqual(stats.sources.map(s=>[s.ok,s.received,s.accepted]),[[false,3,2],[true,0,0]]);
  assert.equal(stats.duplicate,0);
  assert.deepEqual(target.active,source.ids.slice(0,3));
  assert.deepEqual(target.submitted,source.ids.slice(1,3));
});

test('a returning peer between sparse entries sends no old bodies across a two-page catch-up', async t => {
  const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-distance-'));
  t.after(() => rmSync(checkpointDir, {recursive:true, force:true}));
  const source = branch(241);
  const target = receiver(branch(16));
  let a = 16, b = 16;
  const pulls = [];
  const open = () => recoveryPuller({
    rpc:target.rpc, hosts:[A,B], checkpointDir,
    fetchTip:host => response(source.ids[host === A ? a : b]),
    fetchPage(host, locator) {
      if (host === B && !b) throw new Error('offline');
      const reply = page(source, locator, host === A ? a : b);
      pulls.push([host, reply.data.anchorHeight, reply.data.blocks.length]);
      return reply;
    },
  });
  assert.equal((await open()()).received, 0);
  pulls.length = 0;
  a = 241;
  b = 0;
  const pull = open();
  for (const count of [128, 97]) {
    const result = await pull();
    assert.deepEqual([result.received, result.accepted, result.duplicate], [count, count, 0]);
    assert.equal(result.sources[1].ok, false);
  }
  b = 28;
  const sparse = await locatorFor(target.rpc);
  assert.ok(!sparse.includes(source.ids[b]));
  assert.equal(page(source, [sparse[0], source.ids[16], ...sparse.slice(1)], b).data.blocks.length, 12);
  const back = await open()();
  assert.ok(back.sources.every(s => s.ok));
  assert.equal(back.sources[1].tipBytes, 66);
  assert.equal(back.received, 0);
  assert.deepEqual(pulls, [[A,16,128], [A,144,97], [A,241,0], [B,28,0]]);
  assert.deepEqual(target.submitted, source.ids.slice(17));
});

test('a full crash locator can prioritize a verified tip without losing the cursor or sparse fallback', async t => {
  const {file, ids} = await checkpointLab(t, 241);
  const source = branch(241);
  const target = receiver(source);
  const sparse = await locatorFor(target.rpc);
  for (const height of [28, 107, 240]) {
    const saved = readFileSync(file);
    let sent;
    const stats = await recoveryPuller({
      rpc:target.rpc, hosts:[A,B,C], checkpointDir:join(file, '..'), checkpointScope:'lab-1',
      fetchTip:() => response(ids[height]),
      fetchPage(host, locator) {
        if (host === B) sent = locator;
        return page(source, locator, height);
      },
    })();
    assert.ok(stats.sources.every(s => s.ok));
    assert.equal(stats.received, 0);
    assert.equal(sent.length, 64);
    assert.equal(new Set(sent).size, 64);
    assert.deepEqual(sent.slice(0, 2), [ids[241], ids[height]]);
    assert.ok(sent.includes(ids[16]) && sparse.every(id => sent.includes(id)));
    assert.equal(sent.at(-1), GENESIS);
    writeFileSync(file, saved);
  }
});

test('missing, invalid or inactive tip hints cannot suppress a normal block page or change its anchor', async () => {
  const source = branch(121);
  const fork = branch(12, 2);
  for (const hint of [undefined, 'invalid', GENESIS, fork.ids[1], fork.ids[5], source.ids[121]]) {
    const target = receiver(branch(120));
    await target.rpc('submitblock', fork.bodies[1]);
    const base = await locatorFor(target.rpc);
    let sent;
    const stats = await recoveryPuller({
      rpc:target.rpc, hosts:[B],
      fetchTip() {
        if (hint === undefined) throw new Error('legacy peer');
        return response(hint);
      },
      fetchPage(_, locator) { sent = locator; return page(source, locator); },
    })();
    assert.deepEqual(sent, base);
    assert.deepEqual([stats.received, stats.accepted, stats.duplicate], [1, 1, 0]);
    assert.equal(target.active.at(-1), source.ids[121]);
  }
});

test('a tip probe interrupted by another import retries once with the new local head', async () => {
  const source = branch(241);
  const target = receiver(branch(120));
  const waiting = Promise.withResolvers();
  const requests = [];
  let probes = 0;
  const stats = await recoveryPuller({
    rpc:target.rpc, hosts:[A,B], graceMs:2,
    fetchTip(host, signal) {
      if (host === A) return response(source.ids[241]);
      if (++probes === 2) return response(source.ids[28]);
      waiting.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new StaleLocatorError())));
    },
    async fetchPage(host, locator) {
      if (host === A) await waiting.promise;
      else requests.push(locator.slice(0, 2));
      return page(source, locator, host === A ? 241 : 28);
    },
  })();
  assert.deepEqual(requests, [[source.ids[241], source.ids[28]]]);
  assert.equal(probes, 2);
  assert.equal(stats.sources[1].refreshed, true);
  assert.ok(stats.sources.every(s => s.ok));
  assert.deepEqual([stats.received, stats.accepted, stats.duplicate], [121, 121, 0]);
});

test('a peer that advances in the gap gets one guarded retry and sends only unseen work', async () => {
  const source = branch(44);
  for (const next of [28, 32, 44]) {
    const target = receiver(branch(41));
    let height = 16;
    const sent = [];
    const poll = recoveryPuller({
      rpc:target.rpc, hosts:[B],
      fetchTip:() => ({...response(source.ids[height]), guarded:true}),
      fetchPage(_, locator, signal, expectedTip) {
        sent.push([source.ids.indexOf(locator[1]), source.ids.indexOf(expectedTip)]);
        height = next;
        if (expectedTip && expectedTip !== source.ids[height]) throw new PeerTipChangedError();
        return page(source, locator, height);
      },
    });
    const stats = await poll();
    assert.deepEqual(sent, [[16,16], next > 41 ? [40,-1] : [next,next]]);
    assert.equal(stats.sources[0].tipChanges, 1);
    assert.equal(stats.sources[0].tipBytes, 132);
    assert.equal(stats.sources[0].ok, true);
    assert.equal(stats.duplicate, 0);
    assert.equal(stats.received, Math.max(0,next-41));
    assert.deepEqual(target.submitted, source.ids.slice(42,next+1));
    assert.equal((await poll()).received, 0);
  }
});

test('a second peer advance or lost guard defers safely without a third request or checkpoint update', async t => {
  const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-moving-'));
  t.after(() => rmSync(checkpointDir, {recursive:true, force:true}));
  const file = join(checkpointDir, 'relay-checkpoints.json');
  const source = branch(41);
  for (const change of ['twice','downgrade','offline']) {
    const target = receiver(source);
    const state = JSON.stringify({version:1, genesis:GENESIS, scope:'', tip:source.ids[41], peers:[[B,source.ids[16]]]});
    writeFileSync(file, state, {mode:0o600});
    let probes = 0, requests = 0, moving = true;
    const poll = recoveryPuller({
      rpc:target.rpc, hosts:[B], checkpointDir,
      fetchTip() {
        probes++;
        if (moving && probes === 2 && change === 'offline') throw new Error('no tip');
        return {...response(source.ids[probes === 1 ? 16 : 28]), guarded:!(probes === 2 && change === 'downgrade')};
      },
      fetchPage(_, locator, signal, expectedTip) {
        requests++;
        assert.ok(expectedTip);
        if (moving) throw new PeerTipChangedError();
        return page(source, locator, 28);
      },
    });
    const first = await poll();
    assert.equal(probes, 2);
    assert.equal(requests, change === 'twice' ? 2 : 1);
    assert.equal(first.sources[0].tipChanges, requests);
    assert.equal(first.sources[0].ok, false);
    assert.equal(first.received, 0);
    assert.equal(readFileSync(file,'utf8'), state);
    moving = false;
    const settled = await poll();
    assert.ok(settled.sources[0].ok);
    assert.equal(settled.received, 0);
    assert.deepEqual(JSON.parse(readFileSync(file)).peers, [[B,source.ids[28]]]);
  }
});

test('legacy tip replies retain the ordinary locator and expose repeated downloads', async () => {
  const source = branch(41);
  const target = receiver(source);
  const stats = await recoveryPuller({
    rpc:target.rpc, hosts:[B], fetchTip:() => response(source.ids[16]),
    fetchPage(_, locator, signal, expectedTip) {
      assert.equal(expectedTip, undefined);
      return page(source, locator, 28);
    },
  })();
  assert.equal(stats.sources[0].ok, true);
  assert.deepEqual([stats.received, stats.accepted, stats.duplicate], [12, 0, 12]);
});

for (const [winner, offline] of [[A, false], [B, false], [A, true]]) {
  const label = offline ? 'after a failed tip probe' : 'with ' + winner + ' winning';
  test('competing miners share a prefix once ' + label, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const target = receiver(branch(16));
    const forks = new Map([[A, branch(30, 2, 28)], [B, branch(30)]]);
    const pages = [];
    const heights = new Map([[A, 16], [B, 16]]);
    let delayed = false;
    const poll = recoveryPuller({
      rpc:target.rpc, hosts:[A,B], graceMs:10,
      fetchTip(host) {
        if (offline) throw new Error('tip probe unavailable');
        return {...response(forks.get(host).ids[heights.get(host)]), guarded:true};
      },
      fetchPage(host, locator, signal) {
        if (delayed && host === A && signal) {
          delayed = false;
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new StaleLocatorError()), {once:true});
          });
        }
        const reply = page(forks.get(host), locator, heights.get(host));
        pages.push([host, reply.data.anchorHeight, reply.data.blocks.length]);
        return reply;
      },
    });
    assert.equal((await poll()).received, 0);
    pages.length = 0;
    delayed = true;
    heights.set(A, 29).set(B, 29);
    const pending = poll();
    await expireGrace(t);
    const tie = await pending;
    assert.equal(tie.sources[0].refreshed, true);
    assert.equal(tie.sources[0].tipBytes, offline ? undefined : 66);
    assert.deepEqual(pages, [[B, 16, 13], [A, 28, 1]]);
    assert.deepEqual([tie.received, tie.duplicate, tie.staged, tie.accepted], [14, 0, 1, 13]);
    assert.equal(target.active.at(-1), forks.get(B).ids[29]);
    assert.equal((await poll()).received, 0);
    heights.set(winner, 30);
    const decided = await poll();
    assert.deepEqual([decided.received, decided.accepted, decided.duplicate], [1, 1, 0]);
    assert.deepEqual(target.active, forks.get(winner).ids);
    assert.equal((await poll()).received, 0);
    assert.equal(new Set(target.submitted).size, 15);
    assert.equal(target.submitted.length, 15);
  });
}

for (const [a, b] of [[16, 16], [16, 4], [4, 16], [4, 10],
  [16, null], [null, 16], [null, null], ['truncated', null]]) {
  test(`a streaming page finishes before the other miner gets a locator (checkpoints ${a}/${b})`, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const target = receiver(branch(16));
    const first = branch(29);
    const other = branch(29, 2, 28);
    const stream = Promise.withResolvers();
    const requests = [];
    const restart = a === null || b === null;
    const checkpointDir = restart ? mkdtempSync(join(tmpdir(), 'qbit-race-')) : undefined;
    if (restart) t.after(() => rmSync(checkpointDir, {recursive:true, force:true}));
    let racing = false;
    const height = host => racing ? 29 : host === A ? a : b;
    const pull = recoveryPuller({
      checkpointDir, rpc:target.rpc, hosts:[A, B], graceMs:10,
      fetchTip:host => response((host === A ? first : other).ids[height(host)]),
      async fetchPage(host, locator) {
        const result = page(host === A ? first : other, locator, height(host));
        if (racing) {
          requests.push([host, result.data.anchorHeight]);
          if (host === A) await stream.promise;
        }
        return result;
      },
    });
    if (restart) {
      const file = join(checkpointDir, 'relay-checkpoints.json');
      if (a === 'truncated') writeFileSync(file, '{"version":', {mode:0o600});
      else if (a || b) {
        const tip = first.ids[16];
        writeFileSync(file, JSON.stringify({version:1, genesis:GENESIS, scope:'', tip,
          peers:[[A, a && tip], [B, b && tip]]}), {mode:0o600});
      }
    } else {
      const initial = await pull();
      assert.ok(initial.sources.every(s => s.ok));
      assert.equal(initial.received, 0);
    }
    racing = true;
    const pending = pull();
    await expireGrace(t);
    const beforeCompletion = requests.slice();
    stream.resolve();
    const result = await pending;
    assert.deepEqual(beforeCompletion, [[A, 16]]);
    assert.deepEqual(requests, [[A, 16], [B, 28]]);
    assert.deepEqual([result.received, result.duplicate, result.staged], [14, 0, 1]);
    requests.length = 0;
    assert.equal((await pull()).received, 0);
    assert.deepEqual(target.submitted, [...first.ids.slice(17), other.ids[29]]);
  });
}

test('an unavailable alternate releases the deferred peer once and preserves the last common checkpoint', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const target = receiver(branch(16));
  const source = branch(29);
  const requests = [];
  let height = 16;
  const pull = recoveryPuller({
    rpc:target.rpc, hosts:[A,B], graceMs:10,
    fetchTip:() => response(source.ids[height]),
    fetchPage(host, locator, signal) {
      if (height > 16) {
        requests.push(host);
        if (host === B) throw new Error('offline');
        if (signal) return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new StaleLocatorError()), {once:true});
        });
      }
      return page(source, locator, height);
    },
  });
  assert.equal((await pull()).received, 0);
  height = 29;
  const pending = pull();
  await expireGrace(t);
  const result = await pending;
  assert.deepEqual(requests, [A,B,A]);
  assert.deepEqual(result.sources.map(s => s.ok), [true, false]);
  assert.deepEqual([result.accepted, result.duplicate], [13,0]);
  assert.deepEqual(target.active, source.ids);
});

test('a checkpoint in a sparse gap still precedes older entries when the new fork starts there', async () => {
  const target = receiver(branch(16));
  const a = branch(29);
  const b = branch(29, 2, 16);
  let height = 16;
  let sent;
  const pull = recoveryPuller({
    rpc:target.rpc, hosts:[A,B],
    fetchTip:host => response((host === A ? a : b).ids[height]),
    fetchPage(host, locator) {
      if (host === B) sent = locator;
      return page(host === A ? a : b, locator, height);
    },
  });
  assert.equal((await pull()).received, 0);
  height = 29;
  const result = await pull();
  const cursor = sent.indexOf(a.ids[16]);
  assert.deepEqual(sent.slice(cursor - 1, cursor + 2), [a.ids[17], a.ids[16], a.ids[13]]);
  assert.deepEqual([result.received, result.staged, result.duplicate], [26, 13, 0]);
});
async function tiedRestart(t, flush) {
  const checkpointDir = mkdtempSync(join(tmpdir(), 'qbit-tie-'));
  t.after(() => rmSync(checkpointDir, {recursive:true, force:true}));
  const target = receiver(branch(28));
  const forks = new Map([[A, branch(30)], [B, branch(30, 2, 28)]]);
  const tip = forks.get(A).ids[29], sibling = forks.get(B).ids[29];
  const parent = forks.get(A).ids[28];
  const heights = new Map([[A, 29], [B, 29]]);
  const requests = [];
  const work = 'a'.repeat(64);
  const info = {height:29, previousblockhash:parent, chainwork:work};
  const file = join(checkpointDir, 'relay-checkpoints.json');
  const side = {hash:sibling, height:29, branchlen:1, status:'valid-headers'};
  const block = {...info, hash:sibling, confirmations:-1, tx:['c'.repeat(64)]};
  const rpc = async (method, id, verbosity) => {
    if (method === 'gettxoutsetinfo') {
      assert.equal(id, 'none');
      return flush ? flush(file, tip) : {bestblock:tip};
    }
    if (method === 'getchaintips') return [side];
    if (method === 'getblock' && verbosity === 1) {
      assert.equal(id, block.hash);
      return block;
    }
    const result = await target.rpc(method, id, verbosity);
    if (method === 'getblockheader' && (id === tip || id === sibling)) return {...info, hash:id, ...result};
    return result;
  };
  const open = (local=rpc) => recoveryPuller({
    rpc:local, hosts:[A,B], checkpointDir,
    fetchTip:host => ({...response(forks.get(host).ids[heights.get(host)]), guarded:true}),
    fetchPage(host, locator) {
      const reply = page(forks.get(host), locator, heights.get(host));
      requests.push([host, locator, reply.data.anchorHeight]);
      return reply;
    },
  });
  if (flush) return {pull:open(), file, target, tip, sibling};
  const tie = await open()();
  assert.deepEqual([tie.accepted, tie.staged, tie.duplicate], [1, 1, 0]);
  assert.deepEqual(target.submitted, [tip, sibling]);
  requests.length = 0;
  return {open, rpc, target, sibling, tip, forks, heights, requests, side, block};
}

for (const winner of [A,B]) {
  test('restart at a tie reuses the stored sibling before ' + winner + ' wins', async t => {
    const {open, target, sibling, tip, forks, heights, requests} = await tiedRestart(t);
    const pull = open();
    const resumed = await pull();
    assert.ok(resumed.sources.every(s => s.ok));
    assert.equal(resumed.received, 0);
    assert.deepEqual(requests.map(([host, , anchor]) => [host, anchor]), [[A,29],[B,29]]);
    assert.deepEqual(requests[1][1].slice(0,2), [tip,sibling]);
    assert.equal(target.active.at(-1), tip);
    heights.set(winner, 30);
    const extension = await pull();
    assert.deepEqual([extension.accepted, extension.received, extension.duplicate], [1,1,0]);
    assert.deepEqual(target.active, forks.get(winner).ids);
    assert.equal((await pull()).received, 0);
    assert.deepEqual(target.submitted, [tip, sibling, forks.get(winner).ids[30]]);
  });
}

test('restart at a tie can follow a sibling already extended while offline', async t => {
  const {open, target, forks, heights} = await tiedRestart(t);
  heights.set(B, 30);
  const resumed = await open()();
  assert.deepEqual([resumed.received, resumed.accepted, resumed.duplicate], [1,1,0]);
  assert.deepEqual(target.active, forks.get(B).ids);
});

test('restart at a tie requires a stored eligible tip, matching parent and equal work', async t => {
  const {open, rpc, sibling, requests, side, block} = await tiedRestart(t);
  for (const [tipChange, bodyChange] of [
    [{status:'headers-only'}], [{status:'invalid'}], [{branchlen:2}], [{height:28}],
    [{}, {chainwork:'b'.repeat(64)}], [{}, {previousblockhash:GENESIS}],
    [{}, {hash:GENESIS}], [{}, {tx:[]}], [{}, null],
  ]) {
    requests.length = 0;
    let restoring = true;
    const pull = open((method, id, verbosity) => {
      if (method === 'submitblock') restoring = false;
      if (restoring && method === 'getchaintips') return [{...side, ...tipChange}];
      if (method === 'getblock' && verbosity === 1) {
        if (bodyChange === null) throw Object.assign(new Error('Block not available'), {code:-1});
        return {...block, ...bodyChange};
      }
      return rpc(method, id, verbosity);
    });
    const resumed = await pull();
    assert.ok(resumed.sources.every(s => s.ok));
    assert.ok(!requests[1][1].includes(sibling));
    assert.equal(resumed.duplicate, 1);
  }
});

test('a crash can switch active siblings without losing the old tip as a paging cursor', async t => {
  const {open, target, tip, sibling, side, block, requests, heights, forks} = await tiedRestart(t);
  target.active[29] = sibling;
  side.hash = block.hash = tip;
  const pull = open();
  assert.equal((await pull()).received, 0);
  assert.deepEqual(requests[0][1].slice(0,2), [sibling,tip]);
  assert.equal(target.active.at(-1), sibling);
  heights.set(A, 30);
  assert.equal((await pull()).received, 1);
  assert.deepEqual(target.active, forks.get(A).ids);
  assert.deepEqual(target.submitted, [tip, sibling, forks.get(A).ids[30]]);
});

test('a flipped checkpoint still requires a locally verified sibling body', async t => {
  const {open, target, tip, sibling, side, block, requests} = await tiedRestart(t);
  target.active[29] = sibling;
  side.hash = block.hash = tip;
  block.tx = [];
  const resumed = await open()();
  assert.ok(!requests[0][1].includes(tip));
  assert.equal(resumed.duplicate, 1);
});

test('a new tied checkpoint waits for Core once, before either cursor is published', async t => {
  let calls = 0;
  const {pull, file, tip, sibling} = await tiedRestart(t, (path, active) => {
    ++calls;
    assert.throws(() => readFileSync(path), {code:'ENOENT'});
    return {bestblock:active};
  });
  assert.equal((await pull()).staged, 1);
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(readFileSync(file)), {
    version:1, genesis:GENESIS, scope:'', tip, peers:[[A,tip],[B,sibling]],
  });
  assert.equal((await pull()).received, 0);
  assert.equal(calls, 1);
});

test('failed or stale disk flush keeps the previous checkpoint until a verified retry', async t => {
  let calls = 0;
  const {pull, file, target, tip} = await tiedRestart(t, (path, active) => {
    if (++calls === 1) throw new Error('disk unavailable');
    return {bestblock:calls === 2 ? GENESIS : active};
  });
  const previous = JSON.stringify({version:1, genesis:GENESIS, scope:'', tip:target.active.at(-1),
    peers:[[A,target.active.at(-1)],[B,target.active.at(-1)]]});
  writeFileSync(file, previous, {mode:0o600});
  await assert.rejects(pull(), /disk unavailable/);
  assert.equal(readFileSync(file, 'utf8'), previous);
  await assert.rejects(pull(), /tip changed/i);
  assert.equal(readFileSync(file, 'utf8'), previous);
  assert.equal((await pull()).received, 0);
  assert.equal(JSON.parse(readFileSync(file)).tip, tip);
  assert.equal(target.submitted.length, 2);
  assert.equal(calls, 3);
});
