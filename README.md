# QBIT

QBIT is an experimental project exploring post-quantum payments on a
private Bitcoin-style regression chain. It tests ML-DSA-65 signatures
with Bitcoin Core 32.1 block validation, transaction relay and wallet recovery.

**Use disposable keys and valueless test coins only.** Keep RPC on loopback.
Never point a test at a production wallet, a Bitcoin data directory or a public peer.

[Set up QBIT on Ubuntu 24.04 and verify the bundled example](docs/linux-setup.md)

[Contribute](CONTRIBUTING.md) · [Good first issues](https://github.com/blockchainjd/Qbit/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) · [Development log](PROGRESS.md) · [Security](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Current status

The public source is **v0.12-dev.55**. The native node adds an experimental
witness-v2 spending path to Bitcoin Core 32.1. See the [Bitcoin behavior
comparison](core/BITCOIN-PARITY.md) and the [public ML-DSA-65 verification
cases](test-support/ml-dsa-65/README.md).

- The [confirmed-block relay](core/STABILITY.md) runs with native P2P disabled.
  An earlier relay completed a continuous 72-hour trial with 432 recoveries
  and no duplicate block downloads. The opt-in client that refreshes delayed
  requests has only had short trials. Its [first idle poll after a retry](core/STABILITY.md#first-idle-poll-after-the-retry)
  downloaded no blocks from three responding sources. On the
  [next advance](core/STABILITY.md#nine-new-blocks-after-the-idle-poll)
  the receiver downloaded only blocks 25–33, with no repeats.
  After a [link outage](core/STABILITY.md#reconnect-a-lagging-source),
  the lagging node reconnected and fetched only its 17 missing blocks.
  After a [full receiver restart](core/STABILITY.md#restart-the-receiver-at-height-33),
  the first poll downloaded zero old blocks, down from 15 in the control.
  After a [VM power cut during a checkpoint write](core/STABILITY.md#interrupt-a-checkpoint-write),
  C recovered at height 33. When [B advanced from 16 to 28 during the outage](core/STABILITY.md#a-lagging-peer-advances-while-the-receiver-is-off),
  C downloaded zero old blocks, down from 12. With A at 41, C fetched
  only blocks 34–41. When [B returned one poll late](core/STABILITY.md#a-moving-peer-misses-the-first-recovery-poll),
  repeat downloads fell from 12 to zero. With [two restarts before B
  returned](core/STABILITY.md#restart-twice-before-a-peer-returns), C again
  downloaded zero old blocks and all three ledgers matched.
  When [C returned 225 blocks behind](core/STABILITY.md#recover-across-a-gap-in-the-locator),
  it downloaded only the missing blocks. B reconnected at 28 and
  caught up to 241. Neither receiver downloaded a duplicate.
  When [B mined during a request](core/STABILITY.md#when-the-peer-advances-during-a-request),
  C fetched only the three new blocks in the guest trial.
  With [two competing miners](core/STABILITY.md#two-miners-on-the-same-parent),
  C fetched the shared prefix once with unequal or missing checkpoints.
  Losing the entire hint file previously cost 12 repeat downloads.
  When C lost power during a tie, it kept both blocks at height 29
  and downloaded only the winning extension at 30. The previous
  relay downloaded 14 blocks again after the same guest power cut.
  The [day-long outage review](core/STABILITY.md#observe-a-receiver-outage)
  covers an earlier build on three guests on one host.
- The [native P2P build](core/P2P-BUILD.md) uses loopback sockets and pinned
  TLS links between isolated guests. Payment and recovery trials used
  processes or virtual machines on one physical host.
- The [native explorer](native/README.md) and [wallet viewer](wallet/README.md)
  use local RPC. The JavaScript demo has its own ledger and addresses.

The [P0 priorities](core/ROADMAP.md) cover relay recovery and [draft
Bitcoin P2MR address checks](core/P2MR.md). Two locked QBIT wallets kept
one [pending payment after losing the saved mempool](core/P2MR.md#restart-without-the-saved-mempool)
and the same receipt and change after confirmation. A separate
[guest power-cut trial](core/P2MR.md#recover-after-a-guest-power-cut)
also covered a reorganization that displaced the payment. From an
empty pool, the receiver restored the pending payment before the sender
loaded. Reconfirmation left a single credit. Independent review
and testing across physical hosts remain open. No public launch or coin
allocation has been decided. See [version history and test
results](PROGRESS.md) and the [progress thread](https://github.com/blockchainjd/Qbit/issues/1).

## Build and test

Run commands from the repository root on Linux. Use Node.js 24.x (24.8 or
later), Python 3.11+, the OpenSSL CLI and a POSIX shell. The public tests
require no npm installation, native binaries or private records.

### Run the public tests

```sh
node --test --test-isolation=none --test-reporter=spec $(cat PUBLIC-TESTS.txt)
```

The [public list](PUBLIC-TESTS.txt) passed 606 tests for dev.55. Unfiltered
test discovery also selects replays that need the private run archive.

### Check three local JavaScript peers

From the repository root on Linux, run:

```sh
node lab/peer-stability.mjs --rounds 3
```

Three loopback processes use OS-assigned ports and separate temporary ledgers.
Each round takes a different peer offline, restarts the other two to mine and
pull one block, then restarts the missing peer from its ledger to catch up.
All three must agree on height, tip and cumulative work. A successful run prints
`{"peers":3,"rounds":3,"recoveries":3}`. Use 1–30 rounds and a whole-run
`--timeout-ms` of 1–300000 (default 60000). Failure, timeout or interruption
exits nonzero. Cleanup stops the children and removes the temporary ledgers.

### Build the offline node

Install the [Core build prerequisites](core/README.md#run-the-checks) first.
From a Git checkout, choose a new output directory. The build downloads
the pinned Bitcoin Core source and checks its SHA-256 digest.

```sh
JOBS=4 QBIT_FAST_BUILD=1 ./core/build.sh ../qbit-build
node core/test-core.mjs ../qbit-build/bin/qbitd-lab ../qbit-build/bin/qbitd-reference
```

Use the [native demo instructions](native/README.md#build-from-source)
to run the explorer against this build. The separate [private P2P
build](core/P2P-BUILD.md#build-offline) has its own isolation requirements.

### Run the standalone JavaScript demo

```sh
npm run explorer
```

Open [the local explorer](http://127.0.0.1:3718/) on the same machine.
Stop it with Ctrl+C. See the [v0.7 guide](https://github.com/blockchainjd/Qbit/blob/304c3d2bf1f19132742bb1afa1d82893ad153e81/README.md#quick-start--qbit-explorer)
for read-only ledgers, restart options and the original demo commands.
