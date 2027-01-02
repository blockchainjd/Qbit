import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { relayRpc } from '../core/relay-cli.mjs';
import { applyBatch, blockBatch, GENESIS, locatorFor, MAX_BLOCKS, startPrivateRelay, verifyLab } from '../core/private-relay.mjs';

const sha = b => createHash('sha256').update(b).digest();
const unknown = '01'.repeat(32);

// These headers model framing and RPC responses only. Native consensus is
// exercised separately with mined blocks in core/check-relay.mjs.
function fixture(n=2) {
  const ids = [GENESIS], raws = [null], submissions = [];
  for (let i=1; i<=n; i++) {
    const b = Buffer.alloc(81);
    Buffer.from(ids.at(-1),'hex').reverse().copy(b,4);
    b.writeUInt32LE(i,76);
    ids.push(sha(sha(b.subarray(0,80))).reverse().toString('hex'));
    raws.push(b.toString('hex'));
  }
  const rpc = async (method,arg)=>{
    const index = ids.indexOf(arg);
    switch (method) {
      case 'getnetworkinfo': return {networkactive:false,connections:0,version:320100};
      case 'getblockchaininfo': return {blocks:n,bestblockhash:ids[n],pruned:false,chain:'regtest'};
      case 'help': return 'getnewqbitaddress ( "label" )';
      case 'getblockheader':
        if (index === -1) throw Object.assign(new Error('Unknown block'),{code:-5});
        return {height:index,confirmations:n-index+1};
      case 'getblockhash': return ids[arg];
      case 'getblock': return raws[index];
      case 'submitblock': submissions.push(arg); return null;
      default: assert.fail('Unexpected RPC: '+method);
    }
  };
  return {rpc,ids,raws,submissions};
}

test('relay requires unpruned QBIT lab with native networking disabled',async ()=>{
  const {rpc} = fixture();
  await verifyLab(rpc);
  for (const [method,change] of [
    ['getnetworkinfo',{connections:1}],['getnetworkinfo',{networkactive:true}],
    ['getnetworkinfo',{version:310000}],['getblockchaininfo',{chain:'main'}],
    ['getblockchaininfo',{pruned:true}],['getblockhash',unknown],['help','Unknown command'],
  ]) {
    await assert.rejects(verifyLab(async (op,...args)=>{
      const value = await rpc(op,...args);
      return op !== method ? value : typeof change === 'string' ? change : {...value,...change};
    }),/qbitd-lab/);
  }
});

test('locator falls back from unknown or inactive blocks and preserves the genesis anchor',async ()=>{
  const {rpc,ids} = fixture(500);
  const locator = await locatorFor(rpc,unknown);
  assert.deepEqual(locator.slice(0,4),[unknown,ids[500],ids[499],ids[498]]);
  assert.equal(locator.at(-1),GENESIS);
  assert.ok(locator.length < 32);
  const batch = await blockBatch(async (op,id,...args)=>
    op === 'getblockheader' && id === ids[500] ? {height:500,confirmations:-1} : rpc(op,id,...args),locator);
  assert.equal(batch.anchor,ids[499]);
  assert.equal(batch.blocks.length,1);
  for (const bad of [[],[unknown],[GENESIS,GENESIS],[unknown.toUpperCase().replace('0','G'),GENESIS],ids.slice(1,65).concat(GENESIS)]) {
    await assert.rejects(blockBatch(rpc,bad));
  }
});

test('raw pages stop at 128 blocks, then resume and settle to an empty suffix',async ()=>{
  const {rpc,ids,raws,submissions} = fixture(140);
  const first = await blockBatch(rpc,[GENESIS]);
  assert.equal(first.blocks.length,MAX_BLOCKS);
  const {cursor,accepted} = await applyBatch(rpc,[GENESIS],first);
  assert.equal(accepted,128);
  assert.equal(cursor,ids[128]);
  const next = [cursor,GENESIS];
  const last = await applyBatch(rpc,next,await blockBatch(rpc,next));
  assert.equal(last.accepted,12);
  assert.equal(last.cursor,undefined);
  const current = await locatorFor(rpc);
  const empty = await blockBatch(rpc,current);
  assert.equal((await applyBatch(rpc,current,empty)).accepted,0);
  assert.deepEqual(submissions,raws.slice(1));
});

test('source limits raw bytes and retries if the active chain changed during assembly',async ()=>{
  const {rpc,ids,raws} = fixture();
  const batch = await blockBatch((op,...args)=>op === 'getblock' ? raws[1].padEnd(4_000_002,'0') : rpc(op,...args),[GENESIS]);
  assert.equal(batch.blocks.length,1);
  let changed = false;
  await assert.rejects(blockBatch((op,...args)=>{
    if (op === 'getblock' && args[0] === ids[2]) changed = true;
    if (changed && op === 'getblockhash') return unknown;
    return rpc(op,...args);
  },[GENESIS]),/Inconsistent/);
});

test('inconsistent metadata, discontinuities and oversized frames fail before any RPC submission',async ()=>{
  const {rpc,ids,raws,submissions} = fixture();
  const good = await blockBatch(rpc,[GENESIS]);
  for (const edit of [
    {version:2},{genesis:unknown},{anchor:unknown},{anchorHeight:-1},{anchorHeight:1,tipHeight:3},
    {tip:unknown},{tipHeight:0},{tipHeight:1.5},{tipHeight:3},{blocks:[]},{blocks:[raws[2],raws[1]]},
    {blocks:[raws[1],raws[1]]},{blocks:[raws[1],raws[2]+'0']},{blocks:[raws[1],raws[2]+'xx']},
    {blocks:Array(129).fill(raws[1])},{blocks:[raws[1],raws[2].padEnd(8_000_000,'0')]},
    {blocks:[raws[1]],tip:ids[1],tipHeight:2},
  ]) await assert.rejects(applyBatch(rpc,[GENESIS],{...good,...edit}));
  assert.equal(submissions.length,0);
});

test('native rejections stop the page and an inconclusive response needs the same stored body',async ()=>{
  const {rpc,ids} = fixture();
  const good = await blockBatch(rpc,[GENESIS]);
  for (const refused of ['duplicate-invalid','bad-txns','inconclusive','duplicate',false]) {
    const counts = {accepted:0,duplicate:0};
    await assert.rejects(applyBatch((op,id,...args)=>{
      if (op === 'submitblock' && id === good.blocks[1]) return refused;
      if (op === 'getblock' && id === ids[2]) return '00';
      return rpc(op,id,...args);
    },[GENESIS],good,counts));
    assert.deepEqual(counts,{accepted:1,duplicate:0,staged:0});
  }
  const side = (status)=>(op,id,...args)=>{
    if (op === 'submitblock') return 'inconclusive';
    if (op === 'getblockheader' && id === ids[2]) return {height:2,confirmations:-1};
    if (op === 'getchaintips') return [{hash:ids[2],status}];
    return rpc(op,id,...args);
  };
  await assert.rejects(applyBatch(side('invalid'),[GENESIS],good));
  const stats = await applyBatch(side('valid-headers'),[GENESIS],good);
  assert.equal(stats.accepted,0);
  assert.equal(stats.staged,2);
});

test('a failed peer does not block the healthy peer and overlapping pulls share one round',async t=>{
  const {rpc,submissions} = fixture(0);
  const batch = await blockBatch(fixture(1).rpc,[GENESIS]);
  const local = fixture(1);
  const server = new EventEmitter();
  server.listen = ()=>queueMicrotask(()=>server.emit('listening'));
  server.close = cb=>cb();
  server.closeAllConnections = ()=>{};
  const link = {
    host:'10.5.0.1',remotes:['10.5.0.2','10.5.0.3'],createServer:()=>server,
    forPeer(host) {
      return {get(options,cb) {
        const req = new EventEmitter();
        queueMicrotask(()=>{
          if (host === link.remotes[0]) return req.emit('error',new Error('private diagnostic'));
          const body = Buffer.from(JSON.stringify(batch));
          cb(Object.assign(Readable.from([body]),{
            statusCode:200,complete:true,headers:{'content-type':'application/json','content-length':String(body.length)},
          }));
        });
        return req;
      }};
    },
  };
  const relay = await startPrivateRelay({link,rpc:(op,...args)=>
    op === 'getblockheader' ? local.rpc(op,...args) : rpc(op,...args)});
  t.after(()=>relay.close());
  const first = relay.pull();
  assert.equal(relay.pull(),first);
  const result = await first;
  assert.deepEqual(result.sources.map(s=>s.ok),[false,true]);
  assert.equal(result.accepted,1);
  assert.equal(submissions.length,1);
  assert.doesNotMatch(JSON.stringify(result),/private diagnostic/);
});

test('local RPC client rejects exposed or symlinked cookies and forbids wallet operations',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'qbit-relay-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'regtest'));
  const file = join(dir,'regtest','.cookie');
  writeFileSync(file,'__cookie__:'+'0'.repeat(64));
  chmodSync(file,0o644);
  assert.throws(()=>relayRpc(dir,18443),/private lab cookie/);
  chmodSync(file,0o600);
  const rpc = relayRpc(dir,18443);
  for (const method of ['stop','sendqbit','getnewqbitaddress','help','getwalletinfo']) {
    await assert.rejects(rpc(method,'wallet'),/Disallowed/);
  }
  for (const args of [[], ['hash_serialized_3'], ['none', 10], ['none', null, false]]) {
    await assert.rejects(rpc('gettxoutsetinfo', ...args), /Disallowed/);
  }
  rmSync(file);
  symlinkSync(join(dir,'fake'),file);
  assert.throws(()=>relayRpc(dir,18443),/private lab cookie/);
});

test('an idle shorter branch remains a per-peer checkpoint without repeated body downloads',async t=>{
  const local = fixture(120);
  const short = fixture(3);
  assert.ok(!(await locatorFor(local.rpc)).includes(short.ids[3]));
  const server = new EventEmitter();
  server.listen = ()=>queueMicrotask(()=>server.emit('listening'));
  server.close = cb=>cb();
  server.closeAllConnections = ()=>{};
  const requests = [];
  const link = {
    host:'10.6.0.1',remotes:['10.6.0.2'],createServer:()=>server,
    forPeer:()=>({get({path},cb) {
      const req = new EventEmitter();
      const locator = path.split('=')[1].split(',');
      requests.push(locator);
      blockBatch(short.rpc,locator).then(page=>{
        const body = Buffer.from(JSON.stringify(page));
        cb(Object.assign(Readable.from([body]),{
          statusCode:200,complete:true,headers:{'content-type':'application/json','content-length':String(body.length)},
        }));
      },err=>req.emit('error',err));
      return req;
    }}),
  };
  const relay = await startPrivateRelay({link,rpc:(op,...args)=>
    op === 'submitblock' ? 'duplicate' : local.rpc(op,...args)});
  t.after(()=>relay.close());
  const first = await relay.pull();
  assert.equal(first.sources[0].duplicate,3);
  const second = await relay.pull();
  assert.ok(second.sources[0].ok);
  assert.equal(second.received,0);
  assert.equal(requests[1][0],short.ids[3]);
});
