// Trace complete pages before native validation and count submissions independently.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, rmSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { start } from '../core/test-core.mjs';
import { relayRpc } from '../core/relay-cli.mjs';
import { blockBatch, locatorFor, verifyLab } from '../core/private-relay.mjs';
import { recoveryPuller } from '../core/recovery-relay.mjs';
import { listenTransport, PeerTipChangedError, requestBlocks, requestTip, StaleLocatorError } from '../core/relay-transport.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const link = loadLink('/link');
const port = 4719;
const offline = () => !(Number(readFileSync('/sys/class/net/eth0/flags')) & 1);
const sha = bytes => createHash('sha256').update(bytes).digest();
function sequence(blocks) {
  const headers = blocks.map(hex => sha(sha(Buffer.from(hex.slice(0, 160), 'hex'))).reverse());
  return sha(Buffer.concat(headers)).toString('hex');
}

// Measure bytes entering the response without consuming any on the
// transport's behalf. Sample when the puller exhausts its grace.
function observeBody(host, signal, request) {
  return {
    host: link.host,
    forPeer: () => ({
      get: (options, accept) => link.forPeer(host).get(options, reply => {
        let bytes = 0;
        const push = reply.push.bind(reply);
        reply.push = (chunk, encoding) => {
          bytes += chunk?.length ?? 0;
          return push(chunk, encoding);
        };
        signal.addEventListener('abort', () => {
          request.bytesAtGrace = bytes;
          request.reading = reply.readableDidRead && !reply.complete && !reply.destroyed;
        }, {once: true});
        accept(reply);
      }),
    }),
  };
}

async function run() {
  // A previous daemon can leave its transient RPC cookie behind after
  // a guest power cut. Only the returning VM owns this disposable disk.
  if (id === 'C' && offline()) rmSync('/data/regtest/.cookie', { force: true });
  const node = await start('/bin/qbitd', '/data');
  const rpc = relayRpc('/data', node.port);
  await verifyLab(rpc);
  async function mine(count) {
    const { address } = await node.rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
    return node.rpc('generatetoaddress', count, address);
  }
  const pages = [], submitted = [], probes = [], requests = [];
  let armed, movement, hold, sample, control = false;
  // A can follow C, B follows A and C checks both peers.
  const hosts = id === 'A' ? link.remotes.slice(-1) : id === 'B' ? link.remotes.slice(0, 1) : link.remotes;
  const checkpoint = '/data/regtest/relay-checkpoints.json';
  const openPuller = () => recoveryPuller({
    hosts,
    checkpointDir: '/data/regtest', checkpointScope: JSON.stringify([link.host, port]),
    rpc(method, ...args) {
      if (method === 'submitblock') submitted.push(args[0]);
      return rpc(method, ...args);
    },
    async fetchTip(host, signal) {
      const tip = await requestTip(link, host, port, signal);
      probes.push({ host, ...tip });
      return tip;
    },
    async fetchPage(host, locator, signal, expectedTip) {
      if (control && host === hosts[1]) expectedTip = undefined;
      const request = { host, expectedTip, locator };
      requests.push(request);
      let page;
      try {
        const client = sample && requests.length === 1 ? observeBody(host, signal, request) : link;
        page = await requestBlocks(client, host, port, locator, signal, expectedTip);
      } catch (error) {
        if (error instanceof PeerTipChangedError) request.changed = true;
        if (error instanceof StaleLocatorError && signal?.aborted) request.cancelled = true;
        throw error;
      }
      const { anchor, anchorHeight, tip, blocks } = page.data;
      pages.push({ host, locator, bytes: page.bytes, anchor, anchorHeight, tip,
        count: blocks.length, sequence: sequence(blocks) });
      return page;
    },
  });
  let pull = openPuller();
  async function download() {
    const sync = await pull();
    return { sync, pages: pages.splice(0), submissions: submitted.length, sequence: sequence(submitted.splice(0)),
      probes: probes.splice(0), requests: requests.splice(0) };
  }
  // Delay only the first page of the competing-miner trial. Tip probes
  // and subsequent requests use the ordinary transport.
  const observed = {
    host: link.host,
    createServer: handler => link.createServer((req, res) => {
      if (hold && !hold.locator && req.socket.remoteAddress === hosts[0]) hold.response = res;
      handler(req, res);
    }),
  };
  const stop = await listenTransport({ link: observed, port,
    serveTip: async () => (await rpc('getblockchaininfo')).bestblockhash,
    async serve(locator) {
      if (hold && !hold.locator) {
        const { response } = hold;
        hold.locator = locator;
        const start = performance.now();
        if (hold.streaming) {
          // The authenticated handler still serializes the exact same page.
          // Split its body after one byte, keeping the connection open.
          const end = response.end.bind(response);
          response.end = body => {
            const bytes = Buffer.from(body);
            hold.fullBytes = bytes.length;
            response.write(bytes.subarray(0, 1));
            const sent = performance.now();
            setTimeout(() => {
              hold.delayMs = Math.floor(performance.now() - sent);
              hold.closedBeforeHeaders = !response.headersSent || response.destroyed;
              end(bytes.subarray(1));
            }, 19_000);
          };
        } else {
          await once(response, 'close', { signal: AbortSignal.timeout(45_000) });
          hold.delayMs = Math.floor(performance.now() - start);
          hold.closedBeforeHeaders = response.destroyed && !response.headersSent;
        }
      }
      // Trigger the move only after the page request arrives, before the
      // server takes the snapshot that determines which blocks it can send.
      if (armed) {
        const action = armed;
        armed = undefined;
        const before = (await rpc('getblockchaininfo')).bestblockhash;
        const transfer = await download();
        const parent = (await rpc('getblockchaininfo')).bestblockhash;
        const mined = action === 'arm-mine' ? await mine(3) : [];
        movement = { action, locator, before, transfer, parent, mined };
      }
      return blockBatch(rpc, locator);
    },
  });
  async function emit(event, details) {
    const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
    const { size: pending } = await node.rpc('getmempoolinfo');
    if (event === 'halt') {
      await stop();
      assert.equal(await node.shutdown(), 0);
    }
    console.log('QBIT ' + JSON.stringify({ id, boot, event, height, tip, chainwork, pending,
      offline: offline(), ...details }));
  }

  await emit('ready', { node: process.version, core: node.version, ip: link.host, peers: link.remotes });
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    let details;
    switch (command) {
      case 'partial-seed':
      case 'seed':
      case 'advance':
      case 'extend':
      case 'lead': {
        assert.equal(id, command === 'lead' ? 'C' : 'A');
        const count = { 'partial-seed': 4, seed: 16, advance: 12, extend: 213, lead: 13 }[command];
        details = { mined: await mine(count) };
        break;
      }
      case 'compete':
      case 'outwork': {
        assert.ok(command === 'compete' ? id === 'A' || id === 'B' : id === 'A');
        const [block] = await mine(1);
        const { previousblockhash: parent } = await rpc('getblockheader', block);
        details = { mined: [block], parent };
        break;
      }
      case 'hold-page':
      case 'stream-page':
        assert.ok(id === 'A' && !hold);
        hold = { streaming: command === 'stream-page' };
        break;
      case 'held-page': {
        assert.equal(hold.closedBeforeHeaders, !hold.streaming);
        const { locator, delayMs, closedBeforeHeaders, fullBytes } = hold;
        details = { locator, delayMs, closedBeforeHeaders, fullBytes };
        hold = undefined;
        break;
      }
      case 'forks':
        details = { sides: [] };
        for (const {hash, height, status} of await rpc('getchaintips')) {
          if (status === 'active') continue;
          details.sides.push({ hash, height, status, sequence: sequence([await rpc('getblock', hash, 0)]) });
        }
        break;
      case 'arm-sync':
      case 'arm-mine':
        assert.ok(id === 'B' && !armed && !movement);
        armed = command;
        break;
      case 'movement':
        assert.ok(id === 'B' && movement);
        details = movement;
        movement = undefined;
        break;
      case 'disconnect':
      case 'reconnect':
        assert.equal(offline(), command === 'reconnect');
        execFileSync('/bin/ip', ['link', 'set', 'eth0', offline() ? 'up' : 'down']);
        break;
      case 'lose-checkpoints':
        assert.equal(id, 'C');
        unlinkSync(checkpoint);
        assert.throws(() => readFileSync(checkpoint), {code:'ENOENT'});
        pull = openPuller();
        details = { checkpointMissing: true };
        break;
      case 'stream-pull':
      case 'unconditional':
      case 'pull': {
        assert.ok(!offline());
        control = command === 'unconditional';
        sample = command === 'stream-pull';
        if (control || sample) assert.equal(id, 'C');
        details = await download();
        control = sample = false;
        break;
      }
      case 'audit': {
        await verifyLab(rpc);
        const verified = await node.rpc('verifychain', 4, 0);
        const { hash_serialized_3: utxoHash } = await node.rpc('gettxoutsetinfo', 'hash_serialized_3');
        details = { verified, utxoHash, sparse: await locatorFor(rpc) };
        if (id === 'C') {
          const { peers, tip } = JSON.parse(readFileSync(checkpoint));
          details.checkpoint = { peers, tip };
        }
        break;
      }
      case 'halt': return emit(command, { daemonStopped: true });
      default: throw new Error('Unknown guest command');
    }
    await emit(command, details);
  }
  throw new Error('Closed console');
}

run().then(() => process.exit(0), error => {
  console.log('QBIT ' + JSON.stringify({ id, event: 'error', type: error.name, code: error.code }));
  process.exit(1);
});
