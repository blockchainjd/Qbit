// Local operator interface. A relay can read confirmed blocks and submit them
// for native validation. No credentials are sent over the private mesh.
import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { debuglog, parseArgs } from 'node:util';
import { loadLink } from '../link.mjs';
import { startPrivateRelay } from './private-relay.mjs';
import { MAX_REPLY } from './relay-transport.mjs';

const usage = `QBIT private block relay for an isolated native lab
node core/relay-cli.mjs --datadir DIR --link DIR [--rpcport 18443] [--port 4719] [--interval 10]

Use one host's preconfigured TLS directory. RPC is restricted to 127.0.0.1.
The interval is in seconds after each round. Stop with Ctrl+C.`;

function number(value) {
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) throw new Error('Invalid number');
  return Number(value);
}

const methods = new Set(['getnetworkinfo','getblockchaininfo','getblockhash','getblockheader',
  'getblock','getchaintips','submitblock']);

export function relayRpc(datadir, port) {
  if (debuglog('http').enabled || debuglog('https').enabled || !Number.isInteger(port) ||
      port < 1 || port > 65535) throw new Error('Unsafe RPC configuration');
  const path = join(datadir,'regtest','.cookie');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 128 || (stat.mode & 0o077)) throw new Error('Expected a private lab cookie');
  const auth = readFileSync(path,'utf8').trim();
  if (!/^__cookie__:[a-f0-9]{64}$/.test(auth)) throw new Error('Invalid lab cookie');
  let seq = 0;
  return async (method,...params) => {
    const allowedQuery = params.length === 1 && (
      (method === 'help' && params[0] === 'getnewqbitaddress') ||
      (method === 'gettxoutsetinfo' && params[0] === 'none'));
    if (!methods.has(method) && !allowedQuery) throw new Error('Disallowed relay RPC');
    const id = ++seq;
    const body = JSON.stringify({jsonrpc:'2.0',method,params,id});
    const answer = await new Promise((resolve,reject)=>{
      const fail = () => reject(new Error('Local relay RPC failed'));
      const req = request({
        hostname:'127.0.0.1',family:4,port,path:'/',method:'POST',auth,agent:false,
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(45_000),
      },async res=>{
        try {
          if (res.statusCode !== 200) { res.destroy(); return fail(); }
          const chunks = [];
          let length = 0;
          for await (const chunk of res) {
            length += chunk.length;
            if (length > MAX_REPLY) return fail();
            chunks.push(chunk);
          }
          if (!res.complete) return fail();
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { fail(); }
      });
      req.on('error',fail);
      req.end(body);
    });
    if (answer?.jsonrpc !== '2.0' || answer.id !== id) throw new Error('Invalid RPC reply');
    if (Number.isInteger(answer.error?.code)) {
      throw Object.assign(new Error('Local node rejected RPC'),{code:answer.error.code});
    }
    if (answer.error || !Object.hasOwn(answer,'result')) throw new Error('Missing RPC result');
    return answer.result;
  };
}

async function main() {
  const {values} = parseArgs({options:{
    datadir:{type:'string'},link:{type:'string'},rpcport:{type:'string',default:'18443'},
    port:{type:'string',default:'4719'},interval:{type:'string',default:'10'},
    help:{type:'boolean',short:'h'},
  }});
  if (values.help) return console.log(usage);
  const validPath = p => p && !/^[\\/]{2}|[\x00-\x1f\x7f]/.test(p);
  if (!validPath(values.datadir) || !validPath(values.link)) throw new Error('Missing local directories');
  const interval = number(values.interval);
  const rpc = relayRpc(values.datadir,number(values.rpcport));
  const link = loadLink(values.link);
  const relay = await startPrivateRelay({rpc,link,port:number(values.port)});
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once('SIGINT',cancel);
  process.once('SIGTERM',cancel);
  try {
    while (!stop.signal.aborted) {
      const stats = await relay.pull();
      const {blocks,bestblockhash} = await rpc('getblockchaininfo');
      console.log(JSON.stringify({time:new Date().toISOString(),height:blocks,tip:bestblockhash,...stats}));
      try { await delay(1000*interval,null,{signal:stop.signal}); }
      catch (err) { if (!stop.signal.aborted) throw err; }
    }
  } finally {
    await relay.close();
  }
}

if (import.meta.main) main().catch(()=>{
  console.error('Relay stopped. Check --help, the local lab, cookie permissions and private link configuration.');
  process.exitCode = 1;
});
