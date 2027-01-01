"""Observe a distant.py PID on Linux or reconcile its archived day trial, read-only.

observe PID > fresh.jsonl   Start before C halts. Exit 0 means a replacement
                            was sampled, without making a duration claim.
review JOURNAL REPORT       Check a completed observe stream and runner report.
reconcile STATUS DAY        Review the original blind supervisor, independent
                            observer and frozen runner evidence, not the ledger.
"""
import argparse
import datetime
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import time
import uuid

DAY = 86_400
PINS = {'core/relay-transport.mjs', 'core/recovery-relay.mjs',
        'lab/distant.py', 'lab/distant-guest.mjs'}
SOURCES = PINS | {'link.mjs', 'core/test-core.mjs', 'core/keypath.mjs',
                  'core/bitcoin-rules.mjs', 'core/relay-cli.mjs', 'core/private-relay.mjs',
                  'lab/refresh_trial.py', 'lab/cluster.py', 'lab/accept.py', 'lab/mesh.py',
                  'lab/native-init.sh', 'lab/archive.py', 'lab/create-mesh.mjs'}


def require(condition):
    if not condition:
        raise ValueError('incomplete or inconsistent observation')


def process(path):
    # comm can contain spaces and parentheses. Fields 4 and 22 are PPID and
    # start ticks. The PID alone can be reused during a long observation.
    fields = (path / 'stat').read_bytes().rsplit(b')', 1)[1].split()
    return int(fields[1]), (int(path.name), int(fields[19])), fields[0]


def runner(pid):
    _, identity, state = process(Path('/proc') / str(pid))
    require(state not in (b'Z', b'X'))
    return Path('/proc/sys/kernel/random/boot_id').read_text(), identity


def guests(pid):
    # task/<pid>/children can be unavailable or omit other threads' children.
    peers = {}
    for path in Path('/proc').glob('[0-9]*'):
        try:
            parent, identity, state = process(path)
        except (FileNotFoundError, ProcessLookupError):
            continue  # Unrelated processes can exit during enumeration.
        if parent != pid or state in (b'Z', b'X'):
            continue
        args = (path / 'cmdline').read_bytes().split(b'\0')
        require(args[0] and process(path)[:2] == (parent, identity))
        if b'-initrd' not in args:
            continue
        require(args.count(b'-initrd') == 1)
        name = Path(args[args.index(b'-initrd') + 1].decode()).name
        require(name in ('A.cpio', 'B.cpio', 'C.cpio') and name[0] not in peers)
        peers[name[0]] = identity
    return peers


def observe(pid):
    """Yield independent samples from the first full set to C's replacement."""
    expected = runner(pid)
    begin = last = time.monotonic()
    wall = time.time()
    initial = None
    absent = False
    while True:
        current = guests(pid)
        require(runner(pid) == expected)
        now = time.monotonic()
        gap = now - last
        drift = abs(time.time() - wall - (now - begin))
        require(0 < gap < 50 and drift < 5)
        last = now
        if initial is None:
            require(now - begin < 180)
            if len(current) != 3:
                time.sleep(3)
                continue
            initial = current
            start = now
            gap = 0
        require(all(current.get(k) == initial[k] for k in 'AB'))
        original = current.get('C') == initial['C']
        if 'C' not in current:
            absent = True
        else:
            require(original != absent)
        yield dict(utc=datetime.datetime.now(datetime.UTC).isoformat(),
                   seconds=now - start, gap=gap, drift=drift,
                   guests=''.join(sorted(current)), sameAB=True, originalC=original)
        if absent and 'C' in current:
            return
        time.sleep(3)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def seconds(value):
    require(type(value) in (float, int) and math.isfinite(value) and value >= 0)
    return value


def utc(value):
    stamp = datetime.datetime.fromisoformat(value)
    require(stamp.utcoffset() == datetime.timedelta(0))
    return stamp.timestamp()


def journal(path):
    rows = []
    previous = peak = 0
    with path.open('rb') as stream:
        for line in stream:
            require(line.endswith(b'\n'))
            row = json.loads(line, object_pairs_hook=unique)
            elapsed = seconds(row['seconds'])
            gap = seconds(row['gap'])
            stamp = utc(row['utc'])
            if not rows:
                require(elapsed < 1)
                origin = stamp - elapsed
            else:
                require(0 < elapsed - previous < 50 and stamp > last_stamp)
                require(abs(stamp - last_stamp - (elapsed - previous)) < 3)
            # Heartbeats round elapsed and gap independently to milliseconds.
            require(abs(elapsed - previous - gap) <= 0.00101 and gap < 50)
            require(seconds(row['drift']) < 5 and abs(stamp - origin - elapsed) < 5)
            peak = max(peak, gap)
            previous, last_stamp = elapsed, stamp
            rows.append(row)
    require(rows)
    return rows, peak


def check_sources(report, source):
    hashes = report['source_sha256']
    require(set(hashes) == SOURCES)
    require(re.fullmatch('[0-9a-f]{64}', report['daemon_sha256']))
    require(read(source / 'evidence/v0.8/stability.json')['daemon_sha256'] == report['daemon_sha256'])
    for name in SOURCES:
        require(hashlib.sha256((source / name).read_bytes()).hexdigest() == hashes[name])


def duration(report):
    # Every event belongs to a single live boot. The only reboot is C's.
    live, seen, changes = {}, set(), []
    measured = None
    for event in report['events']:
        key, action, boot = event['id'], event['event'], event['boot']
        replacement = action == 'ready' and key == 'C' and len(seen) == 3
        require(('poweredOffSeconds' in event) == replacement)
        if replacement:
            measured = seconds(event['poweredOffSeconds'])
        if action == 'ready':
            require(key not in live and boot not in seen and str(uuid.UUID(boot)) == boot)
            require(event['offline'] is replacement)
            live[key] = boot
            seen.add(boot)
            changes.append('+' + key)
        require(live[key] == boot)
        if action == 'halt':
            require(event['daemonStopped'] is True)
            del live[key]
            changes.append('-' + key)
    require(changes == ['+A', '+B', '+C', '-C', '+C', '-A', '-B', '-C'])
    require(measured is not None and measured > 0)
    return measured


def review(samples, report, source, archived=False):
    require(report['result'] == 'pass' and report['all_guests_powered_off'] is True)
    check_sources(report, source)
    measured = duration(report)
    first, last = utc(report['started_utc']), utc(report['completed_utc'])
    require(last - first >= measured)
    rows, gap = journal(samples)
    require(first <= utc(rows[0]['utc']) < first + 180)
    if archived:
        require(abs(utc(rows[-1]['utc']) - last) < 50)
    # The observer labels the original C, AB only, then replacement C.
    # A and B may disappear only in the runner's final shutdown sequence.
    phases = [('ABC', True, True), ('AB', True, False), ('ABC', True, False),
              ('BC', False, False), ('C', False, False), ('', False, False)]
    if not archived:
        phases = phases[:3]
    phase = 0
    indices = [0]
    for i, row in enumerate(rows):
        require(type(row['sameAB']) is bool and type(row['originalC']) is bool)
        state = (row['guests'], row['sameAB'], row['originalC'])
        if state != phases[phase]:
            phase += 1
            require(i and phase < len(phases) and state == phases[phase])
            indices.append(i)
    require(phase == len(phases) - 1)
    off, restored = indices[1:3]
    require(utc(rows[restored]['utc']) <= last and (archived or restored == len(rows) - 1))
    lower = rows[restored - 1]['seconds'] - rows[off]['seconds']
    upper = rows[restored]['seconds'] - rows[off - 1]['seconds']
    # Polling bounds corroborate the runner's monotonic interval. They
    # cannot exclude a brief unobserved boot between consecutive samples.
    require(0 < lower <= measured <= upper)
    if measured >= DAY:
        require(lower >= DAY - 40)
    return dict(stage='day observed' if measured >= DAY else 'short observation',
                day_threshold_met=measured >= DAY, guest_samples=len(rows),
                max_guest_gap_seconds=round(gap, 6), ab_only_samples=restored - off,
                sampled_lower_bound_seconds=lower, runner_powered_off_seconds=measured,
                same_ab_until_restart=True, receiver_restarted=True, source_files_checked=len(SOURCES))


def reconcile(status, day):
    meta, report = read(status), read(day / 'report.json')
    require(meta['status'] == 'incomplete' and meta['continuity'] is True)
    require(type(meta['exit_code']) is int and meta['exit_code'] == 0 and meta['target_seconds'] == DAY)
    tree = meta['source_tree']
    require(re.fullmatch('[0-9a-f]{40}', tree))
    for label in ('tested.tree', 'candidate.tree'):
        require((day.parent / label).read_text().strip() == tree)
    require(meta['source_sha256'] == {k: report['source_sha256'][k] for k in PINS})
    check_sources(report, day.parent / 'clean-export')
    result = review(day / 'guests.jsonl', report, day / 'source', archived=True)
    require(result['day_threshold_met'] and result['runner_powered_off_seconds'] == meta['powered_off_seconds'])
    start, end = utc(meta['started_utc']), utc(meta['completed_utc'])
    first, last = utc(report['started_utc']), utc(report['completed_utc'])
    require(start <= first < last <= end)

    beats, peak = journal(day / 'heartbeats.jsonl')
    require(all(r['guests'] == '' and seconds(r['observed_off_seconds']) == 0 for r in beats + [meta]))
    require(abs(utc(beats[0]['utc']) - start - beats[0]['seconds']) < 1)
    require(peak == meta['longest_gap_seconds'] and meta['elapsed_seconds'] == beats[-1]['seconds'])
    require(meta['observed_utc'] == beats[-1]['utc'] and 0 <= end - utc(meta['observed_utc']) < 50)

    result.update(stage='reconciled pending ledger review', source_tree=tree,
                  supervisor_status='incomplete', supervisor_observed_off_seconds=0,
                  heartbeats=len(beats), max_heartbeat_gap_seconds=peak)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('observe').add_argument('pid', type=int)
    check = commands.add_parser('review')
    check.add_argument('journal', type=Path)
    check.add_argument('report', type=Path)
    check.add_argument('--source', type=Path, default=Path(__file__).resolve().parents[1])
    archive = commands.add_parser('reconcile')
    archive.add_argument('status', type=Path)
    archive.add_argument('day', type=Path)
    args = parser.parse_args()
    try:
        if args.action == 'observe':
            for sample in observe(args.pid):
                print(json.dumps(sample), flush=True)
        elif args.action == 'review':
            print(json.dumps(review(args.journal, read(args.report), args.source), indent=2))
        else:
            print(json.dumps(reconcile(args.status, args.day), indent=2))
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError):
        sys.exit('Incomplete or inconsistent outage evidence')
