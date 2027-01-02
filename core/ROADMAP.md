# QBIT development priorities

These are acceptance criteria for isolated experiments. See the
[relay measurements](STABILITY.md) and [native P2P guide](P2P-BUILD.md)
for existing coverage. Keep the offline guard, use disposable keys and
valueless coins, and keep native links on loopback or inside mutually
authenticated private tunnels. No public launch or allocation is planned here.

## P0 · Recover when a peer returns late

[Two receiver restarts](STABILITY.md#restart-twice-before-a-peer-returns)
passed at heights 33 and 41. With B unavailable across both restarts, C
fetched only blocks 34–41 when A advanced and none when A stayed at 33.

In the [distant-peer trial](STABILITY.md#recover-across-a-gap-in-the-locator),
C caught up from 16 to 241 and recognized B at 28 outside its sparse
entries. Neither receiver downloaded a duplicate. In the [moving-tip
trial](STABILITY.md#when-the-peer-advances-during-a-request), C avoided
12 repeats and received only fresh blocks when B mined during the request.
With [two competing miners](STABILITY.md#two-miners-on-the-same-parent),
C received both distinct blocks at 29 and downloaded 17–28 only once.
This also held when C last saw A at 16 and B at 4. The separate
[day-long outage](STABILITY.md#observe-a-receiver-outage) on dev.49 passed
ledger replay with an independent guest journal. With one hint missing
or the entire file lost, C received just 14 distinct blocks in the race.
After a clean reboot at the tie, C retained both siblings and downloaded
only block 30. The previous relay downloaded the inactive sibling again.
An abrupt guest stop also preserved both siblings after a completed poll.
The earlier receiver reopened at 16 and downloaded 14 blocks again.
Next, cut power after Core flushes the tied blocks but before the relay
replaces the older hints. Count bodies by hash. Require zero repeats, empty
settled polls, at most one retry per peer and at most 64 locator entries.

- Compare each transfer with the active hashes already on disk. Report
  repeats even when Core discards them. Require an empty settled poll.
- After B catches up, compare height, tip hash, chainwork, UTXO digest
  and empty mempools on all three nodes. Require level-four chain checks.
- Report process, single-host VM and physical-host results separately.
  Only uninterrupted observations of the tested revision count toward
  its 24-hour and 72-hour stability goals.

## P0 · Distinguish QBIT addresses from draft Bitcoin P2MR

The [QBIT spending path](README.md#experimental-spending-path) commits
to a raw ML-DSA-65 public key hash. The [BIP 360 draft](https://github.com/bitcoin/bips/blob/c050b5afcd11571f65e0d3b7cf6a6e5b735c6d79/bip-0360.mediawiki)
commits to a script tree root. Both can encode witness version 2 with
a 32-byte program. Record the draft revision used for each comparison.

| Test input | Required wallet and explorer behavior |
| --- | --- |
| Same 32 bytes encoded under `qbcrt` and Bitcoin regtest `bcrt` | Decode against the configured network. Reject the foreign address before signing. Never rewrite the prefix to convert a destination. |
| Raw `OP_2 PUSH32` script without trusted chain context | Show an unknown policy. Do not infer ownership or quantum protection, select a signer or fall back to a traditional spend. |
| Known QBIT input and matching wallet policy | Recognize the commitment and allow the normal test payment. Refuse a mismatched policy or key without signing or broadcasting. |

[Paired address checks](P2MR.md) cover the offline preflight, the CLI
parser and a synthetic explorer view. The isolated QBIT daemon and locked
wallet CLI also rejected a foreign address and an invalid prefix rewrite.
The native explorer indexed a real regtest reward and left the output
unattributed when its address label was removed on replay. The
[restart check](P2MR.md#check-receive-and-change-after-a-restart) preserved
both confirmed outputs and wallet attribution across a clean restart.
The [reorganization check](P2MR.md#follow-a-payment-across-a-reorganization)
preserved receipt and change through reacceptance, reconfirmation and a
restart. A [pending restart](P2MR.md#restart-with-a-pending-payment) also
preserved a single payment before and after a reorganization. With the
[saved pool removed](P2MR.md#restart-without-the-saved-mempool), either
locked wallet restored the original transaction in its trial. The
[power-loss trial](P2MR.md#recover-after-a-guest-power-cut) also
passed with the receiver loaded first. Loading the sender added no
second payment. When a competing branch displaced the confirmation at
102, the receiver restored the pending payment from an empty pool and
reconfirmation at 104 left one credit. Next, check a second displacement
before the wallets reopen. Require one final credit and one fee.
Keep consensus rules and witness assignments unchanged.

## P1 · Exercise migration and measure costs

1. On isolated native P2P, spend a traditional test output into QBIT and
   spend it again. Check relay, mining, reorganization and wallet recovery.
   Reconcile balances, fees and UTXOs without a duplicate debit.
2. Compare matched Taproot and ML-DSA-65 payments at the same fee rate
   and block weight limit. Report virtual size, throughput, CPU, memory,
   disk use and network bytes. Include median and p95 propagation times.

## P2 · Compare alternatives and explain protection

Track published SHRINCS specifications and compare resource use in a
separate lab. Retain [ML-DSA-65 interoperability checks](ML-DSA-INTEROP.md).
Show whether a policy permits traditional spending, requires a
post-quantum signature or requires both signatures. Check every allowed
path before labeling it. An optional post-quantum path alone gives no
guarantee that every spend requires it.

## P3 · Seek independent review

Have external reviewers reproduce the checks, audit the implementation
and repeat recovery across physical hosts before expanding the private testnet.
