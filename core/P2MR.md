# QBIT and draft Bitcoin P2MR addresses

QBIT regtest commits to the SHA-256 digest of a raw ML-DSA-65 public key.
The [BIP 360 draft at c050b5a](https://github.com/bitcoin/bips/blob/c050b5afcd11571f65e0d3b7cf6a6e5b735c6d79/bip-0360.mediawiki)
uses a script tree root. Both can produce exactly the same `OP_2 PUSH32`
script. A raw script alone establishes neither network, ownership nor
quantum protection. Changing a prefix and recomputing the checksum cannot
translate the spending conditions.

Run the offline comparison on Node 24.

```sh
node --test --test-isolation=none --test-reporter=spec test/witness-v2.test.mjs test/address-restart.test.mjs
```

The paired vectors come from Bitcoin Core 32.1's `encode_segwit_address`
with prefixes `qbcrt` and `bcrt`, version 2 and program bytes 0 through 31.
[The preflight helper](witness-v2.mjs) accepts only lowercase 32-byte
v2 Bech32m addresses on an explicitly selected regtest network. Supply
the network and spending policy from trusted configuration, independently
of the destination. Missing or conflicting labels yield an unknown policy.
A QBIT payment additionally requires a matching public key for every input.

The public tests exercise the wallet CLI argument parser and the native explorer
with synthetic RPC responses. They count calls to the offline signer and
a broadcast spy. Only the matching QBIT case signs using an ephemeral key.
No transaction is sent. This comparison does not activate P2MR, implement
Bitcoin spending rules or change the daemon, wallet or relay policy.

A separate isolated check used the Bitcoin Core 32.1 functional test
encoder with 256 distinct programs and both prefixes. The decoder matched
all 512 encodings, rejected all 512 wrong-network attempts and refused 108
encodings outside this narrow profile. Other witness versions and lengths
can be valid in other contexts.

A QBIT regtest daemon round-tripped the fixed program and a fresh key
commitment. Both the daemon and the locked wallet CLI rejected the
Bitcoin address and a simple prefix rewrite. The native explorer indexed
one immature reward. On replay, removing the address from the RPC output
left it unattributed and inserting a Bitcoin address prevented refresh.
The live check used QBIT only. Bitcoin compatibility here is limited to
address encoding and script bytes. These results do not test spending
a P2MR output or establish wallet interoperability.

## Check receive and change after a restart

Use the reviewed offline QBIT lab build. Set `EXPECTED_SHA256` from the
trusted build record before running the command. This check creates and
removes a temporary regtest directory with two encrypted wallets.

```sh
node core/check-address-restart.mjs bin/qbitd-lab "$EXPECTED_SHA256"
```

A confirmed 50 QBIT test reward funded a 12 QBIT payment, 37.99997090
QBIT in change and a 2,910 sat fee. At height 102 the test matched each
UTXO to its transaction output and checked the address, script, witness
program, labels, ownership, change flag and balance in both locked wallets.
After a clean daemon shutdown it reopened the same data directory, loaded
both wallets and required identical results. Both snapshots rejected the
Bitcoin regtest address and a prefix edit. The ledger passed
`verifychain 4 0`. This covers QBIT address attribution across a restart.
Bitcoin P2MR spending and recovery after a torn wallet write remain open.

## Follow a payment across a reorganization

Use the same offline build with a second isolated regtest daemon.

```sh
node core/check-address-restart.mjs bin/qbitd-lab "$EXPECTED_SHA256" --reorg
```

The nodes share blocks through 101. The wallet confirms the payment at
102. A second node mines an alternative 102 and 103 without it. The
higher-work branch displaces the original block and the same transaction
returns to the wallet node's mempool exactly once.

| Stage | QBIT receipt | QBIT change | Transaction |
| --- | --- | --- | --- |
| Original 102 | 12 confirmed | 37.99997090 confirmed | One confirmation |
| Alternative 103 | 12 pending | 37.99997090 pending | One mempool entry |
| Replacement 104 and restart | 12 confirmed | 37.99997090 confirmed | One confirmation on the new branch |

At 103 Core trusts the sender's own change while treating the receipt as
pending. QBIT requires confirmation for both outputs to be spendable.
At 104 the test checks both nodes' UTXO digests, the original transaction
and output identities, scripts, labels, ownership and one 2,910 sat fee.
After the wallet node restarts, both wallets are locked and the old
confirmation is still inactive. This tests QBIT only. It does not test
a conflicting replacement transaction or Bitcoin P2MR spending.

## Restart with a pending payment

```sh
node core/check-address-restart.mjs bin/qbitd-lab "$EXPECTED_SHA256" --pending
```

This mode adds two clean daemon restarts to the reorganization check.

| Height | State on restart | Mempool before loading wallets and after each load |
| --- | --- | --- |
| 101 | First confirmation pending | The original transaction once |
| 103 | Block 102 displaced by the higher-work branch | The same transaction once |
| 104 | Reconfirmed on the winning branch | Empty |

The check waits for mempool replay with no wallets loaded, then loads
the locked sender and receiver separately. It compares the signed bytes,
output identities, ownership, scripts, labels, balances and fee across
restarts. QBIT shows both unconfirmed outputs as pending. At 104 the
receiver has one payment of 12 and the sender has 37.99997090 in change,
with a single fee of 2,910 sat. This uses a persisted mempool. The
[guest power cut](#recover-after-a-guest-power-cut) tests a separate path.

## Restart without the saved mempool

```sh
node core/check-address-restart.mjs bin/qbitd-lab "$EXPECTED_SHA256" --pool-loss
```

This check moves the temporary node's mempool dump aside after two
clean stops. Wallet storage and the chain remain in place. At startup
the node must finish replay with no wallets, no pooled transactions
and no lookup result for the pending transaction.

At 101 the locked sender loads first. At 103, after a heavier chain
displaces the original confirmation, the locked receiver loads first.
Each first load restores the original signed transaction without an
explicit submission. Loading the other wallet leaves exactly one copy.
The winning chain at 104 and the final restart show one 12-unit payment,
one change output of 37.99997090, a single 2,910 sat fee and an empty
pool. This covers loss of the saved pool in isolation. It does not
exercise wallet file loss, disabled persistence or a crash during a write.

## Recover after a guest power cut

Run the [wallet trial](../lab/wallet_cut.py) from a Linux host with the
[isolated VM tools](STABILITY.md) and the pinned offline daemon. Give each
run a new report path. The VM has no peers. It uses a temporary ext4 disk,
two disposable wallets and valueless regtest coins.

```sh
python3 -B lab/wallet_cut.py "$TOOLS" "$OFFLINE_DAEMON" "$CUT_REPORT"
python3 -B lab/wallet_cut.py "$TOOLS" "$OFFLINE_DAEMON" "$SYNC_REPORT" --sync-pending
```

Both runs flush the funded chain before sending. At height 101 the host
kills QEMU after observing the pending transaction. Only the second run
requests an additional guest filesystem sync between payment and cut.
On the same disk the node starts with no wallets, no mempool dump and
an empty pool. By default the locked sender restores the original signed
transaction. Loading the receiver leaves the pool at one entry. The
host never submits a transaction.

Add `--receiver-first` to either command with a fresh report path.
On both restarts the locked receiver loads before the sender. At 101
the receiver alone restored the original signed transaction. The pool
went from zero entries to one. Loading the sender changed neither the
entry nor the pool sequence. After each wallet load the trial checks
the receiver's balance, output index, transaction ID, signed bytes and
confirmation count. A second credit fails the trial.

After mining block 102 and syncing the guest, the host kills QEMU again.
The third boot must preserve the tip and UTXO digest, both output
identities, one payment of 12, change of 37.99997090 and one fee of
2,910 sat. Both wallets must stay locked and the pool must stay empty.
The host disk stays powered. A missing explicit sync does not prove
which writes reached storage. The trial does not interrupt an in-flight
wallet write or test physical device caches.

To displace the first confirmation, use `--receiver-first --reorg` with
either command and a fresh report. A second offline daemon builds blocks
102 and 103 on the common parent at 101 without the payment. Its greater
work displaces the original 102 and the payment becomes pending again.
The two daemons compare ledgers at 103. The host cuts guest power at 103
and again after reconfirmation at 104. In this mode `--sync-pending`
requests an additional guest sync after the reorganization.

Core can return the payment to the pool during startup with no wallets
loaded. If so, the trial verifies the signed payment, records that
observation, stops the daemon, sets its pool dump aside and starts again
on the same chain. The receiver must independently restore the original
payment from a verified empty pool. The sender must leave the pool sequence
unchanged. The final restart must show one confirmation, one receipt,
one change output, one fee and an empty pool.
