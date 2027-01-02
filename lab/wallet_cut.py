"""Kill one isolated QEMU guest before and after a wallet payment confirms."""
import argparse
import json
from os.path import samestat
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from archive import archive
from cluster import IPS, ROOT, digest, require, utc
from payer_exit import ExitGuest

GUEST = 'lab/wallet-cut-guest.mjs'
MODULES = [GUEST, 'core/check-address-restart.mjs', 'core/test-core.mjs', 'core/p2p-node.mjs',
           'core/witness-v2.mjs', 'core/keypath.mjs', 'core/bitcoin-rules.mjs']
FILES = [*MODULES, 'lab/wallet_cut.py', 'lab/archive.py', 'lab/native-init.sh', 'lab/cluster.py',
         'lab/accept.py', 'lab/mesh.py', 'lab/payer_exit.py', 'lab/receive.py', 'lab/partition.py']


def prepare(work, tools, binary, expected, receiver_first=False):
    # Pack only one guest. No TLS keys, peer or pre-populated data directory.
    root = work / 'overlay'
    (root / 'bin').mkdir(parents=True)
    daemon = root / 'bin/qbitd'
    shutil.copy(binary, daemon)
    require(digest(daemon) == expected, 'unexpected daemon')
    libs = subprocess.check_output(['ldd', daemon], text=True)
    require('not found' not in libs, 'missing runtime library')
    for name in re.findall(r'(/[^\s]+) \(0x', libs):
        dest = root / name.lstrip('/')
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(name, dest)
    for source in MODULES:
        dest = root / 'qbit' / ('lab/native-guest.mjs' if source == GUEST else source)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / source, dest)
    shutil.copyfile(ROOT / 'lab/native-init.sh', root / 'init')
    (root / 'init').chmod(0o755)
    (root / 'identity').write_text('A')
    (root / 'ip').write_text(IPS['A'])
    if receiver_first:
        (root / 'receiver-first').touch()
    with (work / 'A.cpio').open('xb') as out, (tools / 'base.cpio').open('rb') as base:
        shutil.copyfileobj(base, out)
        archive(root, out)
    disk = work / 'A.img'
    with disk.open('xb') as image:
        image.truncate(160 * 1024**2)
    subprocess.run([tools / 'mkfs', '-q', '-F', disk], check=True)
    return disk


def exercise(work, tools, disk, sync_pending, reorg):
    events = []
    original = disk.stat()
    # No peer is attached to the opposite end of this socketpair.
    first = ['send', 'confirm', 'reorg'] if reorg else ['send']
    if sync_pending:
        first[-1] += '-sync'
    for commands in [first, ('recover', 'confirm'), ('reopen', 'halt')]:
        require(samestat(disk.stat(), original), 'disk replaced')
        wire, idle = socket.socketpair()
        with wire, idle:
            guest = ExitGuest(work, tools, 'A', wire, events)
            try:
                guest.act('ready')
                for command in commands:
                    marker = guest.act(command)
                cut = command != 'halt'
                if cut:
                    require(guest.vm.poll() is None, 'guest already stopped')
                    guest.vm.kill()
                    status = guest.vm.wait(timeout=30)
                    require(status == -signal.SIGKILL, 'QEMU did not die by SIGKILL')
                    events.append(dict(id='A', event='power-cut', boot=marker['boot'], status=status))
                require(guest.lines.get(timeout=10) is None and not guest.init_error
                        and guest.powered_down is not cut, 'unexpected console or guest shutdown')
            finally:
                guest.close()
    require(samestat(disk.stat(), original), 'disk replaced on last boot')
    return events


def verify(events, sync_pending, receiver_first=False, reorg=False):
    require(type(receiver_first) is type(reorg) is type(sync_pending) is bool and
            (not reorg or receiver_first), 'invalid wallet mode')
    start, *prefix, pending, cut1, cold, recovered, confirmed, cut2, final, reopened, halt = events
    first = ['send', 'confirm', 'reorg'] if reorg else ['send']
    if sync_pending:
        first[-1] += '-sync'
    require([e['event'] for e in events] == ['ready', *first, 'power-cut', 'ready', 'recover',
            'confirm', 'power-cut', 'ready', 'reopen', 'halt'], 'unexpected wallet trial sequence')
    require(len({start['boot'], cold['boot'], final['boot']}) == 3, 'missing fresh boots')
    for ready, group in [(start, events[:-7]), (cold, events[-7:-3]), (final, events[-3:])]:
        require(ready['boot'] and all(e['id'] == 'A' and e['boot'] == ready['boot'] for e in group),
                'guest boot mismatch')
        require(ready['core'] == 320100 and ready['node'].startswith('v24.') and
                ready['wallets'] == ready['size'] == 0, 'unexpected startup state')
    require(cut1['status'] == cut2['status'] == -signal.SIGKILL and halt['daemonStopped'] is True,
            'wrong shutdown status')
    sent = events[1]
    observations = [(pending, 0, sync_pending), (recovered, 0, False), (confirmed, 1, True), (reopened, 1, False)]
    if reorg:
        original = prefix[1]
        observations.extend([(sent, 0, False), (original, 1, True)])
        branch = pending['branch']
        fork = branch['fork']
        require(re.fullmatch('[0-9a-f]{64}', fork) and
                branch == dict(parent=sent['tip'], detached=original['tip'], fork=fork, head=pending['tip']) and
                all(row['branch'] == branch for row in (recovered, confirmed, reopened)) and
                len({*branch.values(), confirmed['tip']}) == 5, 'wrong competing branch')
        require(original['height'] == 102 and original['sequence'] == sent['sequence'] + 1 and
                pending['sequence'] == original['sequence'] + 1 and
                len({row['utxoHash'] for row in (sent, original, pending, confirmed)}) == 4,
                'missing confirmation or reacceptance')
    require(start['height'] == 0 and sent['height'] == 101 and pending['height'] == (103 if reorg else 101)
            and confirmed['height'] == pending['height'] + 1 and pending['tip'] != confirmed['tip']
            and pending['utxoHash'] != confirmed['utxoHash'],
            'wrong confirmation')
    for before, ready, after in [(pending, cold, recovered), (confirmed, final, reopened)]:
        for key in ('height', 'tip', 'utxoHash'):
            require(before[key] == ready[key] == after[key], 'changed ledger on reboot')
    payment = sent['payment']
    require(payment['receiveSats'] == 1_200_000_000 and payment['changeSats'] == 3_799_997_090 and
            payment['feeSats'] == 2910 and {payment['receiveVout'], payment['changeVout']} == {0, 1},
            'wrong payment, change or fee')
    for key in ('txid', 'input', 'signedSha256'):
        require(re.fullmatch('[0-9a-f]{64}', payment[key]), 'missing payment identity')
    require('preload' not in start and 'preload' not in final, 'unexpected preloaded pool')
    if 'preload' in cold:
        require(reorg and cold['preload'] == dict(height=103, verified=True, tip=pending['tip'],
                utxoHash=pending['utxoHash'], txid=payment['txid'], signedSha256=payment['signedSha256'],
                size=1, wallets=0, dumpMoved=True), 'unexpected payment before wallet recovery')
    for row in (start, *prefix, pending, cold, recovered, confirmed, final, reopened):
        require(row['verified'] is row['noDump'] is True and type(row['sequence']) is int and
                row['sequence'] > 0, 'unverified state')
        for key in ('tip', 'utxoHash'):
            require(re.fullmatch('[0-9a-f]{64}', row[key]), 'missing ledger digest')
    for row, count, sync in observations:
        require(row['payment'] == payment and row['lockedWallets'] == 2 and row['connections'] == 0
                and row['networkactive'] is False and row['guestSync'] is sync and
                row['confirmations'] == row['changeConfirmations'] == count and row['size'] == 1-count,
                'unexpected identity, isolation or wallet state')
    require(sent['sequence'] == start['sequence'] + 1 and recovered['sequence'] == cold['sequence'] + 1
            and confirmed['sequence'] == recovered['sequence'] + 1 and reopened['sequence'] == final['sequence'],
            'unexpected mempool insertion or removal')
    order = ('receiver', 'sender') if receiver_first else ('sender', 'receiver')
    for row in (recovered, reopened):
        loads = [dict(name=name, locked=True, size=row['size'], sequence=row['sequence']) for name in order]
        if receiver_first:
            for load in loads:
                load['receipt'] = dict(txid=payment['txid'], signedSha256=payment['signedSha256'],
                                       vout=payment['receiveVout'], sats=payment['receiveSats'],
                                       outputs=1, confirmations=row['confirmations'])
        require(row['loads'] == loads, 'wrong wallet order, receipt or mempool state')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    require(not args.report.exists(), 'use a fresh report')
    started = utc()
    sources = {path: digest(ROOT / path) for path in FILES}
    with tempfile.TemporaryDirectory(prefix='qbit-wallet-cut-') as directory:
        work = Path(directory)
        disk = prepare(work, args.tools.resolve(), args.binary.resolve(), expected, args.receiver_first)
        events = exercise(work, args.tools.resolve(), disk, args.sync_pending, args.reorg)
        verify(events, args.sync_pending, args.receiver_first, args.reorg)
    require(all(digest(ROOT / path) == value for path, value in sources.items())
            and digest(args.binary) == expected, 'test inputs changed')
    report = dict(result='pass', started_utc=started, completed_utc=utc(),
                  topology='One QEMU TCG Linux guest, same disposable ext4 image, no peers',
                  daemon_sha256=expected, source_sha256=sources, syncPending=args.sync_pending,
                  receiverFirst=args.receiver_first, reorg=args.reorg, events=events)
    with args.report.open('x') as out:
        json.dump(report, out)
        out.write('\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--sync-pending', action='store_true', help='also sync the guest after sending')
    parser.add_argument('--receiver-first', action='store_true', help='load the receiver first on both reboots')
    parser.add_argument('--reorg', action='store_true', help='displace the confirmation before the first cut')
    args = parser.parse_args()
    if args.reorg and not args.receiver_first:
        parser.error('--reorg requires --receiver-first')
    run(args)
    print('PASS', parser.prog)
