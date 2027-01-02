"""Race two miners on the same parent while C is behind both of them."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
from threading import Barrier
from time import monotonic_ns

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from checkpoint_cut import power_cut
from distant import audit, poll, sequence
from refresh_trial import MODULES


def compete(a, b, parent):
    # Measure host command overlap. Guest clocks need not be synchronized.
    barrier = Barrier(2)
    origin = monotonic_ns()

    def mine(vm):
        barrier.wait(timeout=10)
        start = monotonic_ns() - origin
        row = vm.act('compete')
        row['command_ns'] = [start, monotonic_ns() - origin]
        require(row['parent'] == parent and row['height'] == 29 and row['mined'] == [row['tip']],
                'wrong fork parent or height')
        return row

    with ThreadPoolExecutor(max_workers=2) as workers:
        left, right = workers.map(mine, (a, b))
    starts, ends = zip(left['command_ns'], right['command_ns'])
    require(max(starts) < min(ends), 'mining commands did not overlap')
    require(left['tip'] != right['tip'] and left['chainwork'] == right['chainwork'], 'expected a tie')
    return left, right


def check_pages(row, expected, staged=0, repeats=0, known=()):
    """Bind each delivered body to the expected branch and submission order."""
    sync = row['sync']
    pages = row['pages']
    require(len(pages) == len(sync['sources']) == len(expected), 'unexpected number of pages')
    ids = []
    for page, (peer, chain, anchor) in zip(pages, expected):
        suffix = chain[anchor + 1:]
        source, = [s for s in sync['sources'] if s['host'] == IPS[peer]]
        require(page['host'] == IPS[peer] and source['ok'] and source['bytes'] == page['bytes'] > 0,
                'wrong source or size')
        require(page['anchorHeight'] == anchor and page['anchor'] == chain[anchor] in page['locator']
                and page['tip'] == chain[-1], 'unexpected fork anchor or tip')
        require(page['count'] == source['received'] == len(suffix)
                and page['sequence'] == sequence(suffix), 'wrong block header sequence')
        ids.extend(suffix)
    require(row['submissions'] == sync['received'] == len(ids) and row['sequence'] == sequence(ids),
            'wrong submission count or order')
    require(sync['duplicate'] == len(ids) - len(set(ids).difference(known)) == repeats and sync['staged'] == staged
            and sync['accepted'] == len(ids) - staged - repeats, 'wrong block disposition')
    require(sync['bytes'] == sum(p['bytes'] for p in pages), 'wrong page byte count')


def side(vm, block):
    side_tip, = vm.act('forks')['sides']
    require(side_tip['hash'] == block and side_tip['height'] == 29
            and side_tip['status'] in ('valid-headers', 'valid-fork')
            and side_tip['sequence'] == sequence([block]), 'missing side branch body')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*MODULES, 'lab/refresh_trial.py', 'lab/distant.py']
    if args.cut_tie:
        modules.extend(['lab/checkpoint_cut.py', 'lab/retry_trial.py'])
    with Cluster(args.tools, args.binary, 'lab/distant-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = [lab.boot(name) for name in 'ABC']
        initial = lab.ready(a)
        same(initial, lab.ready(b))
        same(initial, lab.ready(c))
        require(initial['height'] == initial['pending'] == 0, 'expected empty labs')
        # A peer still at genesis leaves a null hint in the saved file.
        start = 4 if args.unequal else 16
        shared = [initial['tip'], *a.act('partial-seed' if args.unequal else 'seed')['mined']]
        if not args.missing_peer:
            poll(b, shared, 0, start)
        poll(c, shared, 0, start, 0 if args.missing_peer else start)
        if args.unequal:
            shared.extend(a.act('advance')['mined'])
            poll(c, shared, start, 16, start)
        before = audit(c, shared, None if args.missing_peer else start)
        if args.missing_peer:
            expected_peers = [[IPS['A'], shared[16]], [IPS['B'], None]]
            require(before['checkpoint'] == dict(peers=expected_peers, tip=shared[16]), 'expected only A on disk')
            same(before, c.act('halt'))
            c = lab.boot('C')
            same(before, lab.ready(c, restored=True))
            restored = audit(c, shared)
            require(restored['offline'] and restored['checkpoint'] == before['checkpoint']
                    and restored['utxoHash'] == before['utxoHash'], 'C did not restore the partial state')
            require(not c.act('reconnect')['offline'], 'C stayed offline')
        elif args.missing:
            lost = c.act('lose-checkpoints')
            same(before, lost)
            require(lost['checkpointMissing'], 'C still has its checkpoint file')
        shared.extend(a.act('advance')['mined'])
        poll(b, shared, 0 if args.missing_peer else start, 28)

        left, right = compete(a, b, shared[-1])
        winner = shared + left['mined']
        loser = shared + right['mined']
        same(left, a.act('stream-page' if args.streaming else 'hold-page'))
        first = c.act('stream-pull' if args.streaming else 'pull')
        held = a.act('held-page')
        original, alternate, *retries = first['requests']
        require(original['locator'] == held['locator'] and original['locator'][0] == shared[16]
                and original['host'] == IPS['A'] and alternate['host'] == IPS['B'],
                'wrong initial requests')
        if args.streaming:
            require(not retries and not held['closedBeforeHeaders'] and held['delayMs'] > 15_000
                    and held['fullBytes'] == first['pages'][0]['bytes'] > 1
                    and original['reading'] and original['bytesAtGrace'] == 1,
                    'expected an uninterrupted split response')
            if args.control:
                require(alternate['locator'][0] == shared[16], 'expected the old locator')
                check_pages(first, [('B', loser, 16), ('A', winner, 16)], staged=1, repeats=12)
            else:
                require(alternate['locator'][0] == winner[-1], 'alternate missed the first page')
                check_pages(first, [('A', winner, 16), ('B', loser, 28)], staged=1)
        else:
            retry, = retries
            require(held['closedBeforeHeaders'] and held['delayMs'] > 0 and original['cancelled']
                    and alternate['locator'][0] == shared[16] and retry['host'] == IPS['A']
                    and retry['locator'][0] == loser[-1] and first['sync']['sources'][0]['refreshed'],
                    'expected A cancellation and a fresh locator after B won the race')
            check_pages(first, [('B', loser, 16), ('A', winner, 16 if args.control else 28)],
                        staged=1, repeats=12 if args.control else 0)
        a_first = args.streaming and not args.control
        order = [('A', winner, 29), ('B', loser, 29)]
        if not a_first:
            order.reverse()
        side(c, loser[-1] if a_first else winner[-1])
        same(left if a_first else right, first)
        idle = c.act('pull')
        same(first, idle)
        check_pages(idle, order)

        if args.restart_tie or args.cut_tie:
            active, sibling = (winner, loser) if a_first else (loser, winner)
            hints = dict(tip=active[-1], peers=[[IPS['A'], winner[-1]], [IPS['B'], loser[-1]]])
            if args.cut_tie:
                # Auditing C here would flush its index. Kill the VM first,
                # then use the matching miner as an independent ledger reference.
                marker = power_cut(lab, c, 'forks')
                same(first, marker)
                require(marker['sides'][0]['hash'] == sibling[-1], 'missing side at power cut')
            else:
                reference = audit(c, active)
                require(reference['checkpoint'] == hints, 'missing tied checkpoints')
                same(reference, c.act('halt'))
            c = lab.boot('C')
            boot = lab.ready(c, restored=True)
            if args.cut_tie:
                # Either equal-work sibling can be active on replay. Check that
                # exact ledger against its miner before enabling C's network.
                if not args.expect_rollback and boot['tip'] == sibling[-1]:
                    active, sibling = sibling, active
                reference = audit(a if active is winner else b, active)
            expected_boot = before if args.expect_rollback else reference
            same(expected_boot, boot)
            restored = audit(c, shared[:17] if args.expect_rollback else active)
            require(restored['offline'] and restored['checkpoint'] == hints
                    and restored['utxoHash'] == expected_boot['utxoHash'], 'changed ledger or hints on reboot')
            if not args.expect_rollback:
                side(c, sibling[-1])
            require(not c.act('reconnect')['offline'], 'C stayed offline')
            # The new puller starts with A even if B previously answered first.
            order = [('A', winner, 29), ('B', loser, 29)]
            resumed = c.act('pull')
            same(reference, resumed)
            if args.expect_rollback:
                # The daemon forgot these bodies, but the network already delivered all 14.
                check_pages(resumed, [('A', winner, 16), ('B', loser, 28)], staged=1)
            else:
                expected = [(host, chain, 28 if args.expect_replay and chain is sibling else anchor)
                            for host, chain, anchor in order]
                check_pages(resumed, expected, repeats=int(args.expect_replay), known=[sibling[-1]])
            side(c, sibling[-1])
            settled = c.act('pull')
            same(reference, settled)
            check_pages(settled, order)

        extension = a.act('outwork')
        require(extension['parent'] == winner[-1] and extension['chainwork'] > right['chainwork'],
                'expected A to extend its branch')
        winner.extend(extension['mined'])
        adopted = c.act('pull')
        same(extension, adopted)
        check_pages(adopted, order)
        side(c, loser[-1])
        rejoined = b.act('pull')
        same(extension, rejoined)
        check_pages(rejoined, [('A', winner, 28)], staged=1)
        side(b, loser[-1])

        check_pages(a.act('pull'), [('C', winner, 30)])
        poll(b, winner, 30, 30)
        poll(c, winner, 30, 30, 30)
        final = audit(c, winner, 30)
        for vm in (a, b, c):
            row = final if vm is c else audit(vm, winner)
            same(final, row)
            require(row['utxoHash'] == final['utxoHash'], 'UTXO mismatch')
            same(row, vm.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    layout = parser.add_mutually_exclusive_group()
    layout.add_argument('--missing-peer', action='store_true', help='reboot C with no hint for B')
    layout.add_argument('--missing', action='store_true', help='discard the entire hint file and restart the receiver puller')
    layout.add_argument('--unequal', action='store_true', help='start C with A at 16 and B at 4')
    layout.add_argument('--restart-tie', action='store_true', help='reboot C with both blocks stored at 29')
    layout.add_argument('--cut-tie', action='store_true', help='kill the receiver VM at the tie without shutdown')
    parser.add_argument('--expect-rollback', action='store_true', help='require the dev.54 rollback and 14 repeats')
    parser.add_argument('--expect-replay', action='store_true', help='require the dev.53 repeat after reboot')
    parser.add_argument('--streaming', action='store_true', help='delay A after one response body byte')
    parser.add_argument('--control', action='store_true', help='expect 12 repeats on the historical relay')
    args = parser.parse_args()
    if args.expect_rollback and not (args.cut_tie and args.streaming) or args.cut_tie and args.control:
        parser.error('use --cut-tie --streaming --expect-rollback for the dev.54 comparison')
    if args.expect_replay and not args.restart_tie or args.restart_tie and args.control:
        parser.error('use --restart-tie with --expect-replay for the dev.53 comparison')
    if args.control and args.streaming != (args.unequal or args.missing or args.missing_peer):
        parser.error('use --control alone for dev.50 or --streaming with --unequal (dev.51) or --missing/--missing-peer (dev.52)')
    run(args)
    print('PASS', parser.prog)
