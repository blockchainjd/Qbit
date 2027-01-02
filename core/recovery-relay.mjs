// v0.8 receiver. Preserve the original wire format and validation path.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { loadLink } from '../link.mjs';
import { relayRpc } from './relay-cli.mjs';
import { listenTransport, requestBlocks, requestTip, PeerTipChangedError, StaleLocatorError } from './relay-transport.mjs';
import { GENESIS, applyBatch, blockBatch, locatorFor, verifyLab } from './private-relay.mjs';

async function localHeader(rpc, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || hash === GENESIS) return;
  let header;
  try { header = await rpc('getblockheader', hash); }
  catch (error) {
    if (error.code === -5) return;
    throw error;
  }
  if (header.confirmations > 0 && await rpc('getblockhash', header.height) !== hash) return;
  return header;
}

async function activeHeight(rpc, hash) {
  const header = await localHeader(rpc, hash);
  if (header?.confirmations > 0) return header.height;
}

// A side tip is only a paging cursor. Never use it to select a chain or
// lower the recovery floor. Require Core to have the sibling body on disk.
async function storedSibling(rpc, hash, tip) {
  const active = await rpc('getblockheader', tip);
  if (active.confirmations !== 1 || active.height < 1 || !active.chainwork) return false;
  const tips = await rpc('getchaintips');
  if (!tips.some(t => t.hash === hash && t.height === active.height && t.branchlen === 1 &&
      (t.status === 'valid-headers' || t.status === 'valid-fork'))) return false;
  let block;
  try { block = await rpc('getblock', hash, 1); }
  catch (error) {
    if (error.code === -1 || error.code === -5) return false;
    throw error;
  }
  return block.hash === hash && block.confirmations === -1 && block.height === active.height &&
    block.previousblockhash === active.previousblockhash && block.chainwork === active.chainwork &&
    Array.isArray(block.tx) && block.tx.length > 0;
}

// The server stops at its first active match. A stale active checkpoint
// must not hide a newer common parent when the tips differ. The other
// entries are ordered newest first. A side branch keeps its paging cursor.
async function rankCheckpoint(rpc, locator, checkpoint) {
  const index = locator.indexOf(checkpoint);
  if (index < 1 || index === locator.length - 2) return;
  const height = await activeHeight(rpc, checkpoint);
  if (height === undefined) return;
  let low = index + 1, high = locator.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((await rpc('getblockheader', locator[mid])).height > height) low = mid + 1;
    else high = mid;
  }
  locator.splice(index, 1);
  locator.splice(low - 1, 0, checkpoint);
}

// This file is a locator hint. Only Core can establish local chain membership.
function checkpointFile(directory, scope, hosts) {
  const path = join(directory, 'relay-checkpoints.json');
  const limit = 4096;
  let saved;
  function read() {
    let fd;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Expected a private checkpoint file');
      if (stat.size > limit) return;
      saved = readFileSync(fd, 'utf8');
      return JSON.parse(saved);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return {
    async restore(rpc, tip) {
      const state = read();
      const valid = new Map();
      if (state?.version !== 1 || state.genesis !== GENESIS || state.scope !== scope ||
          !Array.isArray(state.peers) || state.peers.length !== hosts.length ||
          !state.peers.every((pair, i) => Array.isArray(pair) && pair.length === 2 && pair[0] === hosts[i])) {
        return;
      }
      // On a tied restart Core can select either sibling. Only reuse the
      // old tip as a cursor if Core still has its body and both peers are
      // accounted for. Never use a checkpoint to choose the active chain.
      let ceiling = Infinity;
      let floor = Infinity;
      const flipped = state.tip !== tip && state.peers.some(([,id]) => id === tip) &&
        state.peers.some(([,id]) => id === state.tip) &&
        (await localHeader(rpc, state.tip))?.confirmations === -1 && await storedSibling(rpc, state.tip, tip);
      if (state.tip !== tip && !flipped) {
        // A crash can also leave Core ahead of the last atomic replacement.
        ceiling = await activeHeight(rpc, state.tip);
        if (ceiling === undefined || !(ceiling < await activeHeight(rpc, tip))) return;
      }
      // Even at the current tip, an unavailable peer may still be using
      // an older hint. Never restore a hash or a height from this list.
      const pending = new Set();
      const outstanding = Array.isArray(state.pending) && state.pending.length <= hosts.length &&
        new Set(state.pending).size === state.pending.length && state.pending.every(h => hosts.includes(h))
        ? state.pending : [];
      for (const [host, hash] of state.peers) {
        const header = await localHeader(rpc, hash);
        if (header?.confirmations === -1 && !outstanding.includes(host) &&
            (flipped ? hash === state.tip : state.tip === tip && await storedSibling(rpc, hash, tip))) {
          valid.set(host, hash);
          continue;
        }
        if (!(header?.confirmations > 0)) continue;
        const {height} = header;
        if (height > ceiling) return;
        valid.set(host, hash);
        if (ceiling !== Infinity || outstanding.includes(host)) {
          pending.add(host);
          floor = Math.min(floor, height);
        }
      }
      return { peers: valid, floor, pending: ceiling === Infinity ? pending : new Set(hosts) };
    },
    save(tip, checkpoints, outstanding) {
      const peers = hosts.map(host => [host, checkpoints.get(host) ?? null]);
      const state = { version: 1, genesis: GENESIS, scope, tip, peers };
      const pending = hosts.filter(host => outstanding?.has(host) && checkpoints.has(host));
      if (pending.length) state.pending = pending;
      const data = JSON.stringify(state);
      if (data === saved) return;
      if (Buffer.byteLength(data) > limit) throw new Error('Checkpoint size limit exceeded');
      const temp = path + '.' + randomUUID();
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, data); fsyncSync(fd); }
        finally { closeSync(fd); }
        renameSync(temp, path);
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
      const parent = openSync(directory, 'r');
      try { fsyncSync(parent); }
      finally { closeSync(parent); }
      saved = data;
    },
  };
}

// A lagging peer can advance while we are down. Until it replies after
// restoring an older snapshot, offer recent active hashes newest first.
// Keep the sparse fallback and reserve one of the 64 slots for a distant hint.
async function recoveryLocator(rpc, sparse, floor) {
  const { height } = await rpc('getblockheader', sparse[0]);
  const recent = new Set([sparse[0]]);
  const all = new Set(sparse);
  for (let h = height - 1; h >= floor && all.size < 63; --h) {
    const id = await rpc('getblockhash', h);
    recent.add(id);
    all.add(id);
  }
  return { base: [...recent, ...sparse.filter(id => !recent.has(id))], insertAt: recent.size };
}

// Give the first peer a head start. A slow peer must not hold up all others.
// Imports are serialized, including when the timer triggers overlapping reads.
export function recoveryPuller({rpc,hosts,fetchPage,fetchTip,graceMs=15_000,checkpointDir,checkpointScope=''}) {
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 4 ||
      new Set(hosts).size !== hosts.length || !Number.isInteger(graceMs) || graceMs < 1 || graceMs > 30_000) {
    throw new Error('Invalid recovery configuration');
  }
  const file = checkpointDir === undefined ? null : checkpointFile(checkpointDir, checkpointScope, hosts);
  let checkpoints, recovery, checkStaged = false;
  let inFlight, preferred = hosts[0];
  async function round() {
    let queue = Promise.resolve();
    const rows = new Map();
    const waiting = new Set();
    let sparse = await locatorFor(rpc);
    if (!checkpoints) {
      const saved = await file?.restore(rpc, sparse[0]);
      checkpoints = saved?.peers ?? new Map();
      if (Number.isFinite(saved?.floor)) {
        recovery = { pending: saved.pending, floor: saved.floor };
      }
    }
    // Cache one bounded locator while a peer is offline. A new active
    // tip invalidates it even if no block was imported by this puller.
    async function updateRecovery(current) {
      if (recovery && recovery.locator?.base[0] !== current[0]) {
        recovery.locator = await recoveryLocator(rpc, current, recovery.floor);
      }
    }
    await updateRecovery(sparse);

    // Missing hints do not mean the next peer has disjoint blocks.
    // A persistent receiver must finish or yield the first page even
    // when it could not restore any cursors from disk.
    const ordered = fetchTip && (file !== null || checkpoints.size >= 2);
    const yieldPage = Symbol('yield to next peer');
    const deferred = [];

    // A second import can join while the first refreshes the locator.
    async function drainImports() {
      let tail;
      do {
        tail = queue;
        await tail;
      } while (tail !== queue);
    }

    function locatorForHost(host) {
      const checkpoint = checkpoints.get(host);
      const { base, insertAt } = recovery?.pending.has(host)
        ? recovery.locator : { base: sparse, insertAt: 1 };
      // Always offer our current tip before an older checkpoint. Keep the
      // latter for paging over a fork before it has accumulated more work.
      const locator = base.slice();
      if (checkpoint && !locator.includes(checkpoint)) locator.splice(base.length > 1 ? insertAt : 0,0,checkpoint);
      return locator;
    }

    // A peer can advance into a gap between locator entries while offline.
    // Its tip is only a hint. Require local active membership and still
    // request a normal page, even for an apparent match or an older server.
    async function locate(row, signal) {
      const locator = locatorForHost(row.host);
      // locatorFor lists ten predecessors densely before it starts skipping.
      if (!fetchTip || sparse.length < 12 || checkpoints.get(row.host) === sparse[0]) return {locator};
      let hint;
      try { hint = await fetchTip(row.host, signal); }
      catch (error) {
        if (signal?.aborted) throw new StaleLocatorError();
        if (row.tipChanges) throw error;
        // The ordinary page can still use the locally ranked checkpoint.
      }
      // After a conflict, never silently downgrade to an unguarded retry.
      if (row.tipChanges && !hint?.guarded) throw new Error('Lost private tip guard');
      if (hint) row.tipBytes = (row.tipBytes ?? 0) + hint.bytes;
      const id = hint?.data;
      if (id === locator[0]) return {locator};
      if (await activeHeight(rpc, id) === undefined) {
        const checkpoint = checkpoints.get(row.host);
        if (checkpoint && !sparse.includes(checkpoint)) await rankCheckpoint(rpc, locator, checkpoint);
        return {locator};
      }
      const index = locator.indexOf(id);
      if (index >= 0) locator.splice(index, 1);
      // Keep the fork cursor and every sparse fallback, including genesis.
      if (locator.length === 64) {
        const checkpoint = checkpoints.get(row.host);
        const spare = locator.findLastIndex(hash => hash !== checkpoint && !sparse.includes(hash));
        if (spare < 0) return {locator};
        locator.splice(spare, 1);
      }
      locator.splice(1, 0, id);
      return {locator, expectedTip:hint.guarded ? id : undefined};
    }

    async function pageFor(row, signal) {
      const {locator, expectedTip} = await locate(row, signal);
      if (signal?.aborted) throw new StaleLocatorError();
      try {
        const page = await fetchPage(row.host, locator, signal, expectedTip);
        return {locator, page};
      } catch (error) {
        if (expectedTip && error instanceof PeerTipChangedError) {
          row.tipChanges = (row.tipChanges ?? 0) + 1;
        }
        throw error;
      }
    }

    async function fetch(row) {
      const controller = new AbortController();
      waiting.add(controller);
      try {
        return await pageFor(row, controller.signal);
      } catch (error) {
        if (!row.tipChanges && !(controller.signal.aborted && error instanceof StaleLocatorError)) throw error;
        if (controller.signal.reason === yieldPage) {
          deferred.push(row);
          return;
        }
      } finally {
        waiting.delete(controller);
      }

      // Revisit the same peer once. Its branch may extend beyond the
      // alternate's tip. A busy chain cannot keep restarting this request.
      await drainImports();
      row.refreshed = true;
      return pageFor(row);
    }

    async function read(row) {
      const {host} = row;
      try {
        const reply = row.refreshed ? await pageFor(row) : await fetch(row);
        if (!reply) return;
        const {locator, page:{data,bytes}} = reply;
        row.bytes = bytes;
        if (Array.isArray(data?.blocks)) row.received = data.blocks.length;
        const work = queue.then(async ()=>{
          let result;
          // A valid prefix survives a rejected tail. Advertise that progress too.
          try { result = await applyBatch(rpc,locator,data,row); }
          finally {
            if (row.accepted) {
              const previous = sparse[0];
              const current = await locatorFor(rpc);
              await updateRecovery(current);
              sparse = current;
              if (sparse[0] !== previous) {
                for (const controller of waiting) controller.abort();
              }
            }
          }
          const next = result.cursor ?? data.tip;
          if (file && row.staged && next !== sparse[0]) checkStaged = true;
          if (next !== GENESIS) checkpoints.set(host,next);
          else checkpoints.delete(host);
          if (recovery?.pending.delete(host) && !recovery.pending.size) recovery = undefined;
          row.ok = true;
        });
        queue = work.catch(()=>{});
        await work;
      } catch {
        if (row.bytes) checkpoints.delete(host);
        row.error = row.bytes ? 'block validation failed' : 'peer unavailable';
      }
    }
    const order = [preferred,...hosts.filter(h=>h !== preferred)];
    const pending = [];
    for (const [index,host] of order.entries()) {
      if (index > 0) await drainImports();
      const row = {host,ok:false,received:0,accepted:0,staged:0,duplicate:0,bytes:0};
      rows.set(host,row);
      const task = read(row);
      pending.push(task);
      if (index+1 === order.length) break;
      let timer;
      try {
        await Promise.race([task,new Promise(resolve=>{ timer=setTimeout(resolve,graceMs); })]);
      } finally { clearTimeout(timer); }
      if (ordered) {
        // Before headers, yield and retry after the other peers. Once a
        // response has started, finish and account for it before asking
        // another peer. The transport deadline still bounds that read.
        for (const controller of waiting) controller.abort(yieldPage);
        await task;
      }
    }
    await Promise.all(pending);
    for (const row of deferred) {
      row.refreshed = true;
      await read(row);
    }
    // Core 32.1 flushes the block index and chainstate before returning
    // UTXO statistics. Do this only for a newly stored sibling. An idle
    // retry must not publish either cursor if the previous flush failed.
    if (checkStaged) {
      for (const hash of checkpoints.values()) {
        if (hash === sparse[0] || !await storedSibling(rpc, hash, sparse[0])) continue;
        const state = await rpc('gettxoutsetinfo', 'none');
        if (state.bestblock !== sparse[0]) throw new Error('Relay tip changed during flush');
        break;
      }
      checkStaged = false;
    }
    file?.save(sparse[0], checkpoints, recovery?.pending);
    const sources = hosts.map(host=>rows.get(host));
    const healthy = order.filter(h=>rows.get(h).ok);
    preferred = healthy.find(h=>rows.get(h).accepted > 0) ?? healthy[0] ?? hosts[0];
    const sum = key => sources.reduce((n,row)=>n+row[key],0);
    return {sources,accepted:sum('accepted'),staged:sum('staged'),received:sum('received'),
      duplicate:sum('duplicate'),bytes:sum('bytes')};
  }
  return () => inFlight ??= round().finally(()=>{ inFlight=undefined; });
}

export async function startRecoveryRelay({rpc,link,port=4719,checkpointDir}) {
  await verifyLab(rpc);
  const run = recoveryPuller({
    rpc, hosts:link.remotes, checkpointDir, checkpointScope:JSON.stringify([link.host, port]),
    fetchTip:(host, signal) => requestTip(link, host, port, signal),
    fetchPage:(host, locator, signal, expectedTip) => requestBlocks(link, host, port, locator, signal, expectedTip),
  });
  const stop = await listenTransport({link, port, serve:locator=>blockBatch(rpc,locator),
    serveTip:async () => (await rpc('getblockchaininfo')).bestblockhash});
  let pending, closed=false;
  return {
    pull() {
      if (closed) throw new Error('Relay closed');
      return pending=run();
    },
    async close() {
      closed=true;
      await Promise.allSettled([pending,stop()]);
    },
  };
}

// Only retry after a successful initial identity check. A daemon restart
// rotates its RPC cookie, so rebuild and revalidate the client before serving.
export async function follow({open,interval,signal,report}) {
  let current = await open();
  try {
    while (!signal.aborted) {
      try {
        current ??= await open();
        const stats = await current.relay.pull();
        const {blocks,bestblockhash} = await current.rpc('getblockchaininfo');
        report({height:blocks,tip:bestblockhash,...stats});
      } catch {
        await current?.relay.close();
        current = undefined;
        report({status:'waiting for local lab'});
      }
      try { await delay(interval,null,{signal}); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  } finally { await current?.relay.close(); }
}

if (import.meta.main) {
  try {
    const {values:v} = parseArgs({options:{
      datadir:{type:'string'},link:{type:'string'},rpcport:{type:'string',default:'18443'},
      port:{type:'string',default:'4719'},interval:{type:'string',default:'10'},
      help:{type:'boolean',short:'h'},
    }});
    if (v.help) console.log('node core/recovery-relay.mjs --datadir DIR --link DIR [--rpcport 18443] [--port 4719] [--interval 10]');
    else {
      for (const n of [v.rpcport,v.port,v.interval]) if (!/^[1-9][0-9]{0,4}$/.test(n) || +n>65535) throw new Error();
      for (const path of [v.datadir,v.link]) if (!path || /^[\\/]{2}|[\x00-\x1f\x7f]/.test(path)) throw new Error();
      const stop = new AbortController();
      for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>stop.abort());
      const open = async ()=>{
        const rpc = relayRpc(v.datadir,+v.rpcport);
        return {rpc,relay:await startRecoveryRelay({rpc,link:loadLink(v.link),port:+v.port,
          checkpointDir:join(v.datadir,'regtest')})};
      };
      await follow({open,interval:+v.interval*1000,signal:stop.signal,
        report:data=>console.log(JSON.stringify({time:new Date().toISOString(),...data}))});
    }
  } catch {
    console.error('Cannot start recovery relay. Check --help, private link and local lab.');
    process.exitCode=1;
  }
}
