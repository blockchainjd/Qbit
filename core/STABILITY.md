# QBIT v0.8 development build · Recovery and sustained operation

This is a private regtest checkpoint. Use the same offline `qbitd-lab` and pinned link directories as in the [network setup](NETWORK.md#connect-the-lab). Start this process in place of the original relay on each host.

```sh
node core/recovery-relay.mjs --datadir "$HOME/qbit-wallet-lab" --link "$HOME/qbit-link" --interval 10
```

The HTTP block format, legacy paired links, TLS 1.3 identities and Core validation rules are unchanged. A pull gives the preferred source 15 seconds to start a response. An unavailable source falls back to the next peer. Once a page updates Core the next request advertises the new local tip, including a valid prefix preceding a rejected block. The relay tracks lagging and competing branches in memory. The command also [saves locator hints](#restart-the-receiver-at-height-33) for the next startup. With tip probing and a checkpoint directory, [page reads stay ordered](#two-miners-on-the-same-parent) even when the file is missing. A response already in progress may use the remaining transport deadline. Concurrent callers share a single round.

The process reports each source separately. If a previously verified daemon restarts, the follower closes its listener, reloads the local cookie and requires the original chain, genesis, version, wallet capability and disabled P2P checks to succeed before serving again. The first startup requires a working local node. Use Ctrl+C to stop.

## Refresh before the first body byte

An authenticated peer may send valid headers and then stall. When another
peer advances the local chain, the [optional client](body-refresh.mjs)
can close the empty reply. The puller waits for queued imports to settle,
then asks the same peer once for the suffix using the updated locator.
The regular command above still uses the pre-header boundary.

Use the existing verified offline RPC connection and pinned private link
with the puller. The optional client reuses the transport's peer selection,
framing checks, size limit and deadlines.

```js
import { recoveryPuller } from './core/recovery-relay.mjs';
import { requestFreshBlocks } from './core/body-refresh.mjs';

const pull = recoveryPuller({
  rpc,
  hosts: link.remotes,
  fetchPage: (host, locator, signal) =>
    requestFreshBlocks(link, host, 4719, locator, signal),
});
const result = await pull();
```

A queued or consumed byte commits the receiver to finishing the original
page. A timeout, invalid response or peer failure never earns a retry.
The first-byte control keeps the slow source paused until the receiver
has sampled the open response when the locator changes. Reaching the
expected block height alone can precede that observation.

The two runs below need separate fresh report paths, the pinned offline
daemon and the isolated guest tools. Both compare an initial transfer
with a second stage that refreshes a stale request after headers.

```sh
python3 -B lab/body_trial.py "$VM_TOOLS" "$QBIT_OFFLINE" body.json
python3 -B lab/body_trial.py "$VM_TOOLS" "$QBIT_OFFLINE" partial.json --partial
```

| Initial response from the slow peer | Blocks received | Accepted | Repeated | JSON body bytes |
| --- | ---: | ---: | ---: | ---: |
| Original client, headers only at tip change | 24 | 16 | 8 | 12,539 |
| Optional client, one byte read at tip change | 24 | 16 | 8 | 12,539 |
| Optional client, headers only at tip change | 16 | 16 | 0 | 8,550 |

These are observations from two sets of three guests on one host. Each
stage uses a different range of heights. The totals exclude headers,
request traffic and TLS overhead. With the complete local records, run
`node lab/verify-body-refresh.mjs` to replay the checks.

## A second advance during the retry

The [retry trial](../lab/retry_trial.py) checks the one-retry limit in a
single pull. A offers its live chain at height 24 and a frozen page at
height 8 on a second port. Both routes use A's pinned certificate. B has
the first 16 blocks. C starts at genesis.

1. A sends headers and holds the body. C imports the snapshot, cancels
   the empty response and requests blocks 9–24 from A.
2. C waits for the retry headers before fetching blocks 9–16 from B.
   At height 16 it checks that the retry body is still empty. The retry
   has no cancellation signal, so the new tip cannot trigger a third request.
3. A releases the body. C counts blocks 9–16 again and accepts blocks
   17–24. B stays at 16 through the idle poll, the advance and the outage.

| Response at C | New blocks | Repeats | JSON body bytes |
| --- | ---: | ---: | ---: |
| A, original request | 0 | 0 | 0 |
| A, snapshot | 8 | 0 | 4,273 |
| B, intermediate tip | 8 | 0 | 4,274 |
| A, only retry | 8 | 8 | 8,266 |
| **Total** | **24** | **8** | **16,813** |

The overlapping blocks are the cost of finishing the retry. The byte
total excludes HTTP headers, requests, TLS and B's separate downloads.
This short trial uses three isolated guests on one host. It leaves the
default relay and the wire format unchanged.

### First idle poll after the retry

C reuses the same puller and offers height 24 first on all three routes.
Each source must return one successful empty page anchored at its own tip.
The live route at 24 returned 284 bytes, the snapshot at 8 returned 282,
and B at 16 returned 284. The **850 JSON body bytes** contain no blocks.
C submitted no blocks and kept the same tip, chainwork and UTXO digest.
A missing response or failed request fails the check even if the block
count is zero.

### Nine new blocks after the idle poll

A mines blocks 25–33. C requests them from height 24 using the same
puller. For each submission C records the resulting active tip. Those
nine tips must match the nine hashes returned by A in order.

The ordinary locator at 24 already includes heights 8 and 16. At 33 it
omits both. C now offers height 33 first and inserts just the relevant
saved checkpoint second on each lagging route. The trial compares both
outgoing locators with A's ordinary locator and checks the reply anchors.

| Source | Reply anchor height | Blocks received by C | JSON body bytes |
| --- | ---: | ---: | ---: |
| A, live | 24 | 9 | 4,774 |
| A, snapshot | 8 | 0 | 282 |
| B | 16 | 0 | 284 |
| **Total** | | **9** | **5,340** |

C accepted all nine blocks with zero repeats or staged blocks in this
poll. The eight repeats in the initial retry remain counted separately.

### Reconnect a lagging source

With C at 33 and B at 16, the trial disables B's virtual Ethernet
interface. The relay and daemon keep running. C must report B as
unavailable and still get two valid empty pages from A. A failed
request cannot count as a successful empty page.

After the interface comes back up, the same puller offers height 33
followed by B's saved tip at 16. B must record exactly one request
matching C's locator and return an empty page anchored at 16. The
snapshot still uses its own checkpoint at 8.

| Stage | Successful replies | Blocks received | Repeats | JSON body bytes |
| --- | ---: | ---: | ---: | ---: |
| C polls while B is offline | 2 of 3 | 0 | 0 | 566 |
| C polls after B reconnects | 3 of 3 | 0 | 0 | 850 |
| B catches up from A | 1 of 1 | 17 | 0 | 8,766 |

C submits no blocks in either poll. Its UTXO digest must remain unchanged.
B stays at height 16 for a second request after C restarts.

### Restart the receiver at height 33

C shuts down the daemon and powers off. A fresh VM boots from C's disk
with Ethernet disabled. It must report the old tip, chainwork, empty
mempool and UTXO digest and pass `verifychain 4 0` before going online.
On the first poll the ordinary locator omits heights 8 and 16. The relay
adds each source's own saved block hash immediately after the tip.

| First poll after reboot | Replies | Received | Repeats | Submissions | JSON body bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous in-memory relay | 3/3 | 15 | 15 | 15 | 8,332 |
| Relay with saved checkpoints | 3/3 | 0 | 0 | 0 | 850 |

The control downloaded eight blocks from the snapshot and seven from B.
Both versions ended at the same height. Counting bodies and submissions
distinguishes the two outcomes. B independently records both requests
from C and then downloads only blocks 17–33. A, B and C must agree on
the ledger and pass level-four chain verification. Each run uses three
isolated guests on one host. This covers a clean power-off, with no
claim about an interrupted write or a new continuous soak.

The CLI uses `regtest/relay-checkpoints.json` under the node data
directory. Keep the directory private and writable with one relay
writer. Library callers opt in by passing `checkpointDir` to
`startRecoveryRelay` or `recoveryPuller`. For custom routes supply a
stable `checkpointScope` string to the puller that identifies their
endpoints. The file contains no credentials or wallet data.

The relay writes a changed snapshot atomically after a completed poll.
It checks the version, genesis, local tip, scope and ordered sources
before reusing any entries. Core checks active hints against its chain.
At an unchanged tip, a peer with no outstanding recovery can also resume
from a stored sibling. It must be a one-block branch marked
`valid-headers` or `valid-fork`. The receiver reads the local block body
and checks its hash, height, parent and work against the tie. A header
alone is insufficient. The sibling only locates the next page. It cannot
lower the recovery floor or decide which branch wins.
If Core restarts on the other equal-work block, both tips must be in
the saved peer list. The receiver checks the old tip as a stored sibling
of the new one before offering it to its original peer.
Missing, malformed or unrelated data falls back to ordinary synchronization,
which may repeat blocks. Unsafe file types or permissions and I/O errors
fail the poll. If the CLI reports `waiting for local lab`, check the
directory, file permissions and local daemon. Block validation and the
wire format are unchanged.

Run the [self-contained test](../test/recovery-relay.test.mjs) with Node.js
24. The second command also needs the pinned offline daemon, isolated VM
tools and a fresh report path.

```sh
node --test --test-isolation=none --test-reporter=spec test/recovery-relay.test.mjs
python3 -B lab/retry_trial.py "$VM_TOOLS" "$QBIT_OFFLINE" retry.json
```

### Interrupt a checkpoint write

The ledger and relay file can reach disk at different times. After a
crash the last complete file may describe an earlier tip. The puller
now asks Core to confirm that the saved tip is an ancestor of the live
tip on the active chain. Each saved hint must also be active. A hint
above the older snapshot invalidates that snapshot. An unknown or
displaced tip outside the verified tie triggers a normal search, which can repeat
blocks. The reader opens only the committed file.

To reproduce the fault, use fresh report paths and the same pinned lab
tools as above.

```sh
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" fixed.json
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" advancing.json --advance
```

The trial keeps two sources at heights 8 and 16. C saves its last
complete checkpoint at 24 and accepts blocks 25–33. In C's disposable
guest, the harness reads the UTXO digest, writes and syncs half of the
next temporary file, syncs its directory and pauses before rename.
The host kills C's QEMU process without a guest shutdown. On a fresh
boot with networking down, the harness clears the old daemon's temporary
RPC cookie before startup. C must recover height 33 and the same UTXO
digest. The host reconstructs both files and checks their hashes against
the guest's observations before and after the cut.

| First poll after the cut | Received | Repeated | Submitted | JSON body bytes |
| --- | ---: | ---: | ---: | ---: |
| Previous relay, unchanged tip at 33 | 15 | 15 | 15 | 8,332 |
| Verified ancestor, unchanged tip at 33 | 0 | 0 | 0 | 850 |
| Verified ancestor, A advanced to 41 | 8 | 0 | 8 | 4,841 |

C used the committed record at 24 and ignored the 257-byte fragment
of a 514-byte replacement. In the advancing run C downloaded exactly
34–41 in order. Both follow-up polls returned three empty pages. B
caught up independently. All three guests passed full level-four
verification with identical tip, chainwork and UTXO digest and empty
mempools. The initial retry at 24 deliberately overlaps eight blocks.
The table counts only recovery responses and excludes transport overhead.

These short trials used three mutually authenticated VMs on one host.
Reading the UTXO digest flushes Core's chainstate before the cut. This
isolates the checkpoint write from an interrupted ledger flush. The
experiment does not cover physical power loss, a changing lagging
source, or every possible interruption point.

### A lagging peer advances while the receiver is off

Run the same power cut with B catching up from 16 to 28. A captures
a page when it reaches 28. B fetches that page over the authenticated
link after C loses power and before C boots. The separate height-8
snapshot stays fixed. In the second case A also mines blocks 34–41.

```sh
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" moving.json --moving
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" growth.json --moving --advance
```

The first common hash in a request determines the reply. Reusing B's
saved hash at 16 immediately after C's tip caused B to send 17–28
again. At 33 the ordinary locator includes 28 farther down the list.
At 41 it skips 28 entirely.

On the first poll after restoring an **older, verified** checkpoint,
C offers consecutive recent active hashes in descending height order.
It rebuilds this list after imports, retains the sparse fallback through
genesis and reserves room for a distant peer hint. Requests still have
at most 64 hashes. In the original trial all peers answered that poll.
The next section covers a peer that stays offline longer.

| First poll after reboot | Received | Repeated | Submitted | JSON body bytes |
| --- | ---: | ---: | ---: | ---: |
| Prior relay at 33 | 12 | 12 | 12 | 6,837 |
| Updated relay at 33 | 0 | 0 | 0 | 850 |
| Prior relay at 41 | 20 | 12 | 20 | 10,828 |
| Updated relay at 41 | 8 | 0 | 8 | 4,841 |

The controls used the relay from [PR #36](https://github.com/blockchainjd/Qbit/pull/36)
with the same new harness. They failed the download checks even though
the final ledgers agreed. In the passing runs B recorded two empty
replies to C and then fetched just its remaining 5 or 13 blocks.
All three guests passed `verifychain 4 0` with matching tip, chainwork,
empty mempools and UTXO digest. These were short, single-host VM trials.
Counts exclude the initial retry overlap at 24 and transport overhead.

### A moving peer misses the first recovery poll

Use fresh report paths. The first command keeps A at 33. The second
advances A to 41 while C is down. Both require the pinned offline build
and the [isolated VM tools](../lab/README-base.md).

```sh
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" late.json --moving --late
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" late-growth.json --moving --advance --late
```

After the cut, B downloads 17–28. C boots with its interface down and
checks the ledger at 33, the complete checkpoint at 24 and the uncommitted
fragment. B drops its interface before C polls and reconnects only when
that poll finishes. On the second poll B's last saved hash is still at 16.

The [previous relay](https://github.com/blockchainjd/Qbit/pull/38)
went back to sparse requests for everyone after one round. With A at 41
it fetched 17–28 again from B. The final ledgers still matched. To catch
that failure the trial checks both B's replies and C's downloads, block
submissions and resulting tips, including two polls after reconnection.

Each peer now uses the recent locator until its first validated reply.
Other peers return to sparse requests independently. The relay caches one
recent list for the active tip and rebuilds it when the tip changes.
That revision kept the 64-hash limit, on-disk format and block validation unchanged.

| Three guests, A at 41 | C received by poll | Repeats | JSON bytes on B's return |
| --- | --- | ---: | ---: |
| Previous relay | 8, 12, 0 | 12 | 6,837 |
| Updated relay | 8, 0, 0 | 0 | 850 |

With A at 33, C received no blocks on any of the three polls. With A at
41, C submitted exactly 34–41 in order. B served two empty pages anchored
at 28 and fetched 29–41 for itself. All three guests agreed on height,
tip, work, UTXO digest and empty mempools and passed `verifychain 4 0`.
Bytes cover all response bodies on the second poll. Counts start after
C reboots and exclude the deliberate overlap during setup at height 24.

The fixed and advancing three-guest runs took 211.73 s and 176.69 s.
A supplemental run (204.18 s) replaced the fixed snapshot with a fourth
guest D. While C was off, B advanced from 16 to 28 and D from 8 to 24.
C received 8, 0 and 0 blocks, with no repeats. All four ledgers matched
at 41. This run used a separate lab overlay with the same relay code.
The commands above reproduce the three-guest cases.

In those single-restart trials the pending peer set lived only in memory.
The following test checks what happens when the receiver also loses that
memory before the peer returns.

### Restart twice before a peer returns

Run each command with an unused report path and the same isolated setup.

```sh
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" twice.json --moving --late --twice
python3 -B lab/checkpoint_cut.py "$VM_TOOLS" "$QBIT_OFFLINE" twice-growth.json --moving --late --twice --advance
```

The first cut interrupts checkpoint replacement at 33. After reboot,
C verifies its ledger and the last complete file at 24 while offline.
B has advanced from 16 to 28 but misses the first poll. C saves the
new checkpoint and flushes Core before a second VM kill. The next boot
checks the file digest and UTXO digest offline. B then reconnects.

With [the relay from PR #41](https://github.com/blockchainjd/Qbit/pull/41),
the checkpoint tip matched Core on that boot, so C used B's old hint
at 16 and downloaded 17–28 again. The final ledger still matched.
The current checkpoint can also record a short list of pending peer names.
Core must confirm each saved hash on the active chain. Only unresolved
peers with valid hints resume the recent search at a matching tip.
A successful reply clears the name. Files without pending names retain
the previous layout. The 64-hash limit and wire protocol are unchanged.

| Three guests | C received by poll | Repeated blocks | JSON bytes on B's return |
| --- | --- | ---: | ---: |
| PR #41 relay, A at 41 | 8, 12, 0 | 12 | 6,837 |
| Updated relay, A at 33 | 0, 0, 0 | 0 | 850 |
| Updated relay, A at 41 | 8, 0, 0 | 0 | 850 |

The updated runs lasted 199.34 s at 33 and 192.97 s at 41. In the
advancing run C submitted only 34–41, in order. Both replies from B
were empty and anchored at 28. Each run ended with matching height, tip,
chainwork, UTXO digest and empty mempools. All guests passed
`verifychain 4 0`. Counts cover recovery after the first cut and exclude
the deliberate setup overlap. Bytes measure response bodies only.

These two-restart tests use the confirmed-block relay on one host. Physical
power loss and a cut during Core's own flush remain open.

## Recover across a gap in the locator

The locator always reaches genesis. Once it starts skipping heights, a
returning peer's current block can be missing even when we have that
block on disk. In the [three-guest exercise](../lab/distant.py), C shuts
down at 16. B advances to 28, drops its link and stays there while A
reaches 241. C boots offline, checks its saved ledger at 16 and reconnects
to A. Its ordinary locator at 241 contains neither 16 nor 28. The last
saved B checkpoint still names 16. Using that checkpoint alone causes
B to resend blocks 17–28 when its link returns.

The recovery relay can ask for a peer's tip before requesting blocks when
the locator can skip heights and the saved checkpoint differs from the
local tip. It only gives an advertised hash priority after local Core
confirms active-chain membership at that height. The current local tip
stays first. The bounded locator keeps its sparse ancestors, fork cursor
and genesis within 64 entries. Only the ordinary block page can advance
the checkpoint. Core validates every submitted block.

```sh
python3 -B lab/distant.py "$TOOLS" "$OFFLINE_DAEMON" "$NEW_REPORT" --minimum-offline-seconds 90
```

Use the isolated VM tools, pinned offline daemon and a fresh output file.
The harness compares ordered hashes of downloaded headers and submissions
against A's mined sequence. It counts repeats before Core can discard them.

| Receiver | Heights fetched after reconnection | Bodies by page | Repeated bodies |
| --- | --- | --- | ---: |
| C, returning at 16 | 17–241 | 128 + 97 | 0 |
| C, polling B at 28 | none | 0 | 0 |
| B, catching up from 28 | 29–241 | 128 + 85 | 0 |

One run took 306.94 seconds with C powered off for 90.00 seconds. When B
returned, its 66-byte tip response and 284-byte empty page replaced a
repeat download of 12 blocks in a separate three-process control.
`tipBytes` counts successful tip reply bodies separately from page
`bytes`. Neither includes TLS or HTTP framing. Both settled polls were
empty. All three guests agreed on height, tip, chainwork and UTXO digest,
had empty mempools and passed `verifychain 4 0`.

These runs used a stable chain during each tip and page exchange.
The separate day-long outage experiment uses the earlier relay build.
Short runs add no time to that experiment.

## When the peer advances during a request

At height 41, C checks B's tip at 16. B then reaches 28 while handling
C's block request. The old request would send 17–28 even though C already
has them. With both recovery peers upgraded, C sends B's locally verified
tip as a condition on the page. B compares it with the tip of the actual
page snapshot before sending any body. A mismatch returns HTTP 409 with
zero body bytes. A second tip read lets C request an empty page at 28.

A complete, empty conflict on a conditional read shares the single retry
with local locator refresh. Two conflicts defer the peer until the next
round. The old checkpoint survives and `tipChanges` records both conflicts.
In the three-process check B advanced from 28 to 30 and then 32. C retained
28 on disk and settled at the next poll without receiving any blocks from B.
When B subsequently caught up and mined 42–45, C received only those four.

Run the [three-guest comparison](../lab/moving.py) with fresh report names,
the VM tools and the pinned offline daemon. Each run starts a new chain.

```sh
python3 -B lab/moving.py "$TOOLS" "$OFFLINE_DAEMON" "$CONTROL_REPORT" --control
python3 -B lab/moving.py "$TOOLS" "$OFFLINE_DAEMON" "$GUARDED_REPORT"
```

| B during C's request | B's page bytes | B's tip bytes | Bodies at C | Repeats |
| --- | ---: | ---: | --- | ---: |
| 16 to 28, condition omitted | 6,271 | 66 | 17–28 | 12 |
| 16 to 28, conditional | 284 | 132 | none | 0 |
| 28 to 41, then mines to 44, conditional | 1,780 | 132 | 42–44 | 0 |

The control omits the condition only for the first race. In both runs B
imports blocks and mines inside the handler for the second request. All
three nodes finish at 44 with the same tip, chainwork, UTXO digest, empty
mempools and successful level-four chain checks. The final polls are empty.
Counts cover decoded response bodies, excluding headers and TLS framing.

The guard applies to a lagging peer on the local active chain. Older
servers, a failed initial probe, concurrent downloads from multiple
sources and competing branches can still produce repeats. These trials
use an isolated confirmed-block relay on a single host.

## Observe a receiver outage

The dev.49 runner measured 86,400.000313 seconds from C's clean VM
exit to the next boot request. The original supervisor returned an
empty guest list throughout and still records an incomplete run.
Its 28,850 heartbeats establish timing continuity only. The independent
journal recorded 5,859 consecutive samples of the same A and B without C,
spanning 86,396.746 seconds. The largest guest sampling gap was 15.048
seconds rounded up. The next C had a different boot identity. Polling
cannot exclude a brief change between samples.

Replaying the recorded block sequences against the frozen build showed
that C resumed at 16 and received 128 then 97 blocks. B resumed at 28
and received 128 then 85. Both finished at 241 without repeats. All
three UTXO digests, tips and work totals matched. This result applies
only to the original single-host guest run.

For a new Linux trial, use a fresh private directory and the same
isolated tools and pinned daemon as the distant-peer trial. Start the
[observer](../lab/outage.py) before C shuts down. It matches direct
children by parent PID and process start time, including children from
other threads. It does not require the optional per-thread children file.

```sh
set -eu
umask 077
trial=$(mktemp -d)
python3 -B lab/distant.py "$TOOLS" "$OFFLINE_DAEMON" "$trial/run.json" --minimum-offline-seconds 86400 &
runner=$!
observer=0
python3 -B lab/outage.py observe "$runner" > "$trial/guests.jsonl" || observer=$?
wait "$runner"
test "$observer" -eq 0
python3 -B lab/outage.py review "$trial/guests.jsonl" "$trial/run.json"
```

Review checks source digests, the runner's measured interval and the
observation bounds. A short observation earns no day credit. Check the
ledger independently. The read-only `reconcile` command is specific to
the archived supervisor and its independent journal.

## Two miners on the same parent

A and B both extend block 28. Their mining commands overlap and produce
distinct blocks with equal work at height 29. C last saw A at 16 and
B at either 16 or 4. In the unequal case, C first learns both tips at 4,
then follows A to 16 while B stays at 4.
It needs the 12 shared blocks, 17–28, and both siblings. Counting by height
would incorrectly classify one sibling as a repeat.

The server uses the first matching active hash. Previously C could offer
its old checkpoint at 16 before the shared parent at 28. The other peer
then sent the shared blocks again. The receiver now orders an older active
checkpoint by height when the peer tip is unknown or its probe fails.
A stored side branch keeps its own cursor. Only Core selects the best chain.

The recovery command uses tip probes and reads one page at a time.
It rebuilds missing hints from verified responses. Losing one or both
hints used to enable parallel reads of the same blocks. In-memory callers
with tip probing and no checkpoint directory still allow overlapping reads
until they have at least two peer cursors at the start of a round. At the
15-second grace deadline a request still waiting for headers yields to the
next peer and gets one retry after the other reads. If the response has
started, the receiver waits for it to finish or hit the transport deadline
(60 seconds total). This can delay failover. It prevents two peers from
getting the same stale locator before the first page has been checked.

| Transfer to C during the tie | First page | Second page | Repeats | Page bytes |
| --- | --- | --- | ---: | ---: |
| Previous receiver, delayed A | 17–29B | 17–29A | 12 | 13,540 |
| dev.51, unequal checkpoints, A streaming | 17–29B | 17–29A | 12 | 13,540 |
| dev.52, file missing, A streaming | 17–29B | 17–29A | 12 | 13,540 |
| File missing, A streaming | 17–29A | 29B | 0 | 7,552 |
| Ordered reads, delayed A | 17–29B | 29A | 0 | 7,552 |
| Ordered reads, A already streaming | 17–29A | 29B | 0 | 7,552 |

The totals cover decoded JSON block pages only. A later block on the
winning branch takes C to 30 with one more body. A tied poll and the
settled polls return no blocks. The three nodes agree on the tip, work
and UTXO digest, pass level-four verification and have empty mempools.

Use the [guest driver](../lab/competing.py) with fresh report paths and
the same VM tools and pinned offline build as the moving-peer trial.

```sh
python3 -B lab/competing.py "$TOOLS" "$OFFLINE_DAEMON" "$DELAYED_REPORT"
python3 -B lab/competing.py "$TOOLS" "$OFFLINE_DAEMON" "$STREAM_REPORT" --streaming
```

Add `--restart-tie` to either command to shut C down cleanly at 29.
Before reconnecting, the new guest checks both saved hashes, the local
sibling and the active ledger on the same disk. With A streaming, C kept
A active. With A delayed, C kept B active until A mined block 30. Both
trials returned two empty pages on the first poll after reboot (568 JSON
bytes in total). C fetched just one new block when A extended its branch.
All three ledgers matched at 30. The nodes can legitimately disagree on
the active tip during the tie.

For the control, run this host driver in a separate dev.53 checkout with
`--restart-tie --streaming --expect-replay`. The first poll downloaded
B's stored block again (1,066 JSON bytes). The flag checks the expected
repeat and leaves the relay implementation unchanged. These measurements
exclude probes and transport overhead. This reboot used a clean shutdown.

Use `--cut-tie` instead of `--restart-tie` for an abrupt stop.
The host kills C's QEMU process after observing both blocks and an empty
poll. It does not ask C for a UTXO audit at 29 before the cut, since that
query itself can flush Core's index. Core may select either sibling
on restart. The miner matching C's restored tip supplies the reference
UTXO digest. Before reconnecting, C must match that ledger, retain the
other block body and show both original peer hints on the same disk.

| First poll after the cut | Height on disk | Bodies downloaded again | JSON page bytes |
| --- | ---: | ---: | ---: |
| dev.54, A streaming | 16 | 14 | 7,552 |
| A streaming | 29 | 0 | 568 |
| A delayed, B active first | 29 | 0 | 568 |

Run this host driver against dev.54 with `--cut-tie --streaming --expect-rollback`
for the control. Both relay hints survived, yet Core reopened at 16.
It counted zero duplicates because it had forgotten the blocks. Compare
the hashes delivered over both boots to detect all 14 repeats. With the
fix, C fetched only block 30 after the tie broke. All three ledgers agreed.

For a newly staged sibling, the persistent receiver calls the local
`gettxoutsetinfo` RPC with the single argument `none` before writing
the checkpoint. In the pinned Core 32.1 build this flushes the index and
chainstate. The result must match the active tip. A failed call leaves
the previous file intact and the next poll retries while the tie persists.
The call can scan the UTXO set, so normal active-chain downloads and
settled polls skip it. Unindexed large chains may incur significant cost.
The tests cover completed polls with both bodies stored. A crash during
the flush or checkpoint replacement and a physical disk power loss are
outside this measurement.

Use `--missing` to remove the disposable guest's hint file at height 16
and create a fresh puller. The Core data directory stays intact. For the
control, run this driver and guest script against the dev.52 relay with
`--missing --streaming --control`. With `--missing-peer`, B is still at
genesis when C saves its hints. C boots again on the same disk and checks
its ledger and the empty B entry offline before the race.

Add `--unequal` to either command to start the race with checkpoints
16 and 4. For the streaming control, use the same driver and guest
script in a separate checkout of dev.51 with `--unequal --streaming --control`.
For the delayed control use the same driver and guest script in a separate
checkout of dev.50 with `--control`. That flag expects 12 repeats and does
not switch the implementation. In the guest trials A wins. Separate
three-process trials with controlled page delivery exercised either winner.
This is a one-host, confirmed-block relay experiment. It does not establish
zero repeats for arbitrary forks, a lost block database or native Bitcoin P2P.

## Retrieve the remaining blocks from a slow peer

The [longer branch trial](../lab/refresh_suffix.py) uses the authenticated
guest relay from the delayed-header experiment. A first mines eight
blocks and B imports them. A then mines eight more and delays sending
its reply to C. Once the experimental 1.5 second grace period expires,
C receives the first eight blocks from B. Only A can supply the rest.

The control lets the original request finish. The next stage starts
at height 16 with fresh blocks. C cancels the unanswered request and
returns to A using the exact tip it received from B. A reports both
locators and confirms the original socket closed before headers.
Only after C finishes does B ask for the last eight blocks. All three
guests compare chainwork, tips and UTXO digests at 16 and again at 32.

Use the pinned offline daemon and isolated VM tools with a fresh output
path. The driver checks each live stage before saving the result.

```sh
python3 -B lab/refresh_suffix.py "$VM_TOOLS" "$QBIT_OFFLINE" suffix.json
```

Run `node lab/verify-refresh-suffix.mjs` from the project root to replay
the archived observations, including
a separate reboot and link recovery check. The 16-block pages in the
two stages differ by one JSON byte. Received body bytes exclude request
traffic, headers and transport overhead. A reply already past its headers
can still contain duplicates.

## Refresh an unanswered request

The preferred peer can be slow even when Core has no imports in flight.
After the grace period, another peer can supply a page first. When Core
accepts blocks and changes its active tip, the relay cancels outstanding
first requests that are still waiting for headers. This also works when
only a prefix of the page passes validation.

After queued imports finish, the relay offers each affected peer the
latest locator and its own fork checkpoint. A slow peer may still have
a longer branch. Each peer gets at most one refresh per round. A timeout
or a peer error ends that request. Once headers arrive the relay finishes
reading and validating the response and counts any repeated blocks.

The comparison runs on three
isolated Linux guests. A holds its response to C while B supplies eight
blocks over a mutually authenticated link. C uses a 1.5 second grace
period in both stages. The control ignores cancellation. The second stage
enables it and uses the next eight heights. The regular relay still waits
15 seconds. Run with the isolated VM tools and the pinned offline daemon.
Choose a fresh output path.

```sh
python3 -B lab/refresh_trial.py "$VM_TOOLS" "$QBIT_OFFLINE" refresh.json
node lab/verify-stability.mjs
```

The Python driver records a fresh run. The Node verifier checks the
archived runs. C received 8,546 bytes of JSON response bodies and eight
repeated blocks in the control, then 4,558 bytes and zero repeats with
refresh enabled. The latter total includes a 284-byte reply from A.
Requests, headers, TLS and link overhead are outside this comparison.

## An import that outlasts the grace period

If Core is still importing a page when the grace period expires, the old
locator can cause the next source to send that page again. The receiver
now waits for the import queue to drain, including any reply that joined
the queue during the wait. It builds the next request from the updated
tip. A rejected tail still leaves the accepted prefix available.

A peer with no reply in the queue cannot hold up fallback. The in-memory
driver below ignores cancellation, so its outstanding request still
overlaps a second request when the first reply is late. The receiver
counts those duplicates.

Run the following from the project root with Node 24 and the pinned
offline lab daemon. The driver starts four disconnected regtest processes
and passes block pages in memory. Two nodes serve the same eight blocks.
One receiver sees a delayed response and the other delays the first local
submission. Each delay lasts 500 ms with a 250 ms grace period. The numbers
describe JSON response bodies, excluding requests and transport overhead.

```sh
node core/check-import-grace.mjs "$QBIT_OFFLINE"
node lab/verify-stability.mjs
```

The historical control requires an archive containing the original
v0.8 relay. Set `CONTROL_REF` to that revision in your local archive
and use an absolute path to the daemon. The public checkout contains
the build fingerprints used by the driver.

```sh
(
  set -eu
  : "${CONTROL_REF:?Set CONTROL_REF to the original relay revision}"
  prior=$(mktemp -d)
  echo "$prior"
  git archive "$CONTROL_REF" core link.mjs evidence/v0.8/stability.json | tar -x -C "$prior"
  cp core/check-import-grace.mjs "$prior/core/"
  node "$prior/core/check-import-grace.mjs" "$QBIT_OFFLINE"
)
```

The dev.36 private VM run uses
the normal timers and mutual TLS. It records three recovery cycles.
The independent 72-hour exercise continues with the relay it started
with. Keep that run's frozen source files unchanged.

## Reproduction

Run from the repository root with Node 24. The VM exercise also needs [prepared Debian x86-64 tools](../lab/README-base.md), Python 3.11+, OpenSSL and three isolated temporary disks. Only use a trusted daemon because the harness calls `ldd`. Keep disks, wallets and certificates outside source control.

```sh
node --test --test-isolation=none --test-reporter=spec
node core/check-unsaved.mjs bin/qbitd-lab
node lab/verify-stability.mjs
python3 -B lab/stability.py "$HOME/qbit-vm-tools" bin/qbitd-lab "$HOME/recovery.json"
python3 -B lab/stability.py "$HOME/qbit-vm-tools" bin/qbitd-lab "$HOME/soak.json" --hours 72
python3 -B lab/soak-status.py "$HOME/soak.json"
```

Choose a fresh output name each time. The default exercise completes three recovery cycles. With `--hours 24` or `--hours 72`, the timer starts after the payment, reboot and initial catch-up. Every ten minutes both sources stop serving, C observes the outage, A mines a block, B fetches it and C must rejoin automatically. The initial outage uses a full guest shutdown. The repeated outages stop the two relay services. Samples record the three ledger tips, cumulative CPU ticks, RSS, process I/O, disk usage and guest NIC counters. RSS combines the native process and its relay and may count shared pages twice.

The live report uses the same stem with `.status.json` and `.samples.jsonl`. A 24-hour snapshot is written during a 72-hour run. The supervisor rejects gaps over 150 seconds and clock divergence over 15 seconds. A stopped process, a missing interval or a resumed machine with a clock gap cannot be credited as a continuous run. Retain the journal if interrupted and restart under a fresh name. The final report requires full chain and UTXO agreement and clean guest shutdown. Review the resource trend separately before accepting long-run stability. See short-run observations.

## Read a running test

The read-only status tool checks elapsed time, PID and report path, sample order, UTC continuity, outage counts, tip changes and cumulative resource counters. Use it from the current tree even when a run uses a frozen copy of the supervisor. It never starts a guest or updates the journal. An uncommitted last line can exist while the supervisor appends a sample.

- `continuous_seconds` ends at the last committed sample. `state` must be checked separately. A stale or interrupted run earns no completed duration.
- `checkpoint_24h_verified` records whether the day snapshot matches the first committed sample at or beyond 24 hours, with at least 144 recoveries. This is an intermediate observation. A running or interrupted 72-hour run still reports zero `completed_hours`.
- A passing run requires the requested duration, all recorded recovery pairs, journal and three-guest sample agreement, matching final chain and UTXO checks and clean shutdown of all four guest boots. The short exercise has a zero-hour target.
- CPU ticks, process read and write bytes, and NIC byte counts are deltas from the first sample. Disk growth measures changes in used space. These are different measures. The final event stream becomes available only after guest shutdown.
