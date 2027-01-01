# QBIT native private block relay

Use this lab to test confirmed payments and recovery with two to five private machines. A small Node.js process exchanges raw blocks with preconfigured peers. Each local QBIT Core 32.1 node checks the blocks and chooses its active chain. Core's own P2P network stays disabled. The relay does not change consensus, monetary policy, wallet storage or distribution.

**Use an isolated IPv4 subnet with no external route, DNS, port forwarding or public interface.** Use only new test wallets, ephemeral credentials and valueless regression coins. A private IP address by itself does not isolate a network. Keep each RPC socket on loopback and each link directory on the intended machine. Run the relay as the same trusted local user as the daemon. The cookie grants local node privileges even though the relay restricts its own RPC methods.

## Connect the lab

1. Use Node.js 24.8 or later, OpenSSL and the same trusted `qbitd-lab` build on every machine. On each host start an unpruned node with the [dedicated regtest settings](WALLET.md#keep-a-local-test-wallet). Leave wallets optional. The relay refuses another chain, genesis, node version, missing QBIT wallet method or active P2P network. The separate reference binary is unsuitable.
2. In an offline provisioning environment, assign one RFC 1918 address per guest. Generate fresh directories with the same ordered list of addresses. The following command creates A, B and C for the three IPs in order. Use a new private directory outside the checkout.

   ```sh
   umask 077
   node lab/create-mesh.mjs "$HOME/qbit-lab-links" 10.17.17.1 10.17.17.2 10.17.17.3
   ```

3. Transfer only the matching folder to each guest as `$HOME/qbit-link` by a secure offline method. Keep `self.key` private with mode 600. Keep guest clocks correct. Certificates last seven days. Replace expired configurations offline and restart the relays. Existing paired configurations with a single `remote` and `peer.crt` work too. Never use a wallet key as a transport credential.
4. In a second terminal on each machine, run the following command from the repository root. Change the RPC port if needed. The relay port must agree across the mesh. Allow that port only between the configured private IPs.

   ```sh
   node core/relay-cli.mjs --datadir "$HOME/qbit-wallet-lab" --link "$HOME/qbit-link" \
     --rpcport 18443 --port 4719 --interval 10
   ```

5. Create a receiving address on B using the [wallet client](WALLET.md). On A, mine enough disposable rewards to mature a spend, preview the payment to B, send it and mine one more block. Look for the same `height` and `tip` on both relays and verify the credited balance on B. The relay transfers confirmed blocks only. Local pending payments remain on the sending node until mined. Stop each relay with Ctrl+C before shutting down its daemon. After restarting a daemon, restart the relay so it reads the new cookie.

## What crosses the network

- TLS 1.3 uses client and server authentication. Each connection must match the expected private IP and pinned leaf certificate. The certificates use conventional P-256. ML-DSA-65 applies to the experimental QBIT transaction path. Other Bitcoin signature types still exist.
- The [recovery relay](STABILITY.md#recover-across-a-gap-in-the-locator) also supports an optional bodyless `GET /qbit/v1/tip` over the same pinned connection policy. Its response is a single JSON string containing the peer's best block hash. The receiver caps the reply at 66 bytes and five seconds. The original relay does not enable this route.
- Both relays fetch blocks using an HTTP GET to `/qbit/v1/blocks?locator=...` with up to 64 distinct block hashes ending in the regtest genesis. Each poll offers recent hashes, more distant ancestors and an optional checkpoint for that peer. A source finds a shared active ancestor and returns its contiguous suffix. It checks that its original tip still belongs to its active chain before replying.
- A recovery server can advertise `X-Qbit-Tip-Guard: 1` on its tip reply. For a locally verified lagging tip, the receiver can append `&tip=<hash>` to its block request. This must match the second locator entry. A different page tip produces an empty HTTP 409 response. See [retry rules](STABILITY.md#when-the-peer-advances-during-a-request).
- A page carries at most 128 blocks and 4,000,000 bytes of serialized block data. JSON uses lowercase hex with a 9 MiB response cap. The client bounds TCP establishment to five seconds and the full response to 60 seconds. The recovery relay allows one retry per peer per round, shared between local and remote tip changes. Submissions run sequentially. With tip probing enabled, the recovery relay [orders page reads](STABILITY.md#two-miners-on-the-same-parent) whenever it uses a checkpoint directory, even after losing the file. Without a directory it starts ordering once two peer cursors are available. Other rounds can still overlap. One failed peer has its own entry. A subsequent round starts after the preceding one finishes and the interval elapses.
- The receiver checks the anchor, block links, lengths and claimed final hash where applicable. It submits raw blocks to its own node. Remote heights and metadata cannot select a chain. No peer can forward arbitrary RPC methods, access a wallet or request a file. Responses omit private RPC diagnostics.
- `received` counts block bodies in a decoded response. `accepted` counts successful new submissions, `duplicate` counts identical known blocks and `staged` counts stored blocks for which Core deferred full validation. For a duplicate or inconclusive result the stored body must match byte for byte. A deferred block may still fail when its branch is connected. Use the node's active tip and confirmed balance to determine settlement. A valid prefix can survive a later rejection. On restart the in-memory checkpoints are rebuilt by polling.
- `bytes` counts completed block page bodies, including JSON framing. The recovery relay counts successful tip reads separately in `tipBytes`. It excludes TCP, TLS, HTTP headers, requests and incomplete downloads. Two peers can return the same suffix. Polling synchronized peers returns metadata with zero block bodies.

## Reproduce the checks

Use the source root and trusted [local binaries](README.md#run-the-checks). The first two checks start isolated native processes with temporary storage. The remaining commands use QEMU or inspect saved results.

```sh
node core/check-relay.mjs bin/qbitd-lab
node core/check-crash.mjs bin/qbitd-lab
python3 -B lab/native-mesh.py "$HOME/qbit-vm-tools" bin/qbitd-lab "$HOME/qbit-run-a.json"
python3 -B lab/native-mesh.py "$HOME/qbit-vm-tools" bin/qbitd-lab "$HOME/qbit-run-b.json"
node lab/verify-native-relay.mjs
```

Prepare the [Debian x86-64 VM tools](../lab/README-base.md) separately. Use Python 3.11+, Node 24, OpenSSL, QEMU, a matching Linux kernel and sufficient free space for three 2 GiB sparse disks plus guest images. Use a fresh report path each time. The harness invokes `ldd` on the trusted daemon to package its runtime libraries. The VM tools and credentials are excluded from the release. Three QEMU TCG guests boot independent kernels and ext4 volumes. An isolated Ethernet hub uses anonymous socket pairs, with no host bridge or external route. Only public test observations and commands cross the serial consoles. A separate consistency checker reads the two reports stored in the repository and compares source hashes, payment details, transfer counts and observed states. It does not attest to their origin or boot fresh guests.

See the recorded results. The archived JavaScript devnet and its explorer use their own data format. No ledger migration is required. This is an experimental lab transport. Bitcoin wire interoperability, unconfirmed transaction relay between native nodes, cross-host faults, power-loss durability and a security audit remain open.
