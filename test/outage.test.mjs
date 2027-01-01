import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const lab = fileURLToPath(new URL('../lab/', import.meta.url));
function python(code) {
  const result = spawnSync('python3', ['-B', '-c', code], {
    cwd: lab, encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('outage observer follows real children across threads, absence and replacement', {
  skip: process.platform !== 'linux',
}, () => {
  const samples = python(String.raw`
import json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from unittest.mock import patch
import outage

pid = os.getpid()
def launch(key):
    # Block on our pipe, with no VM, network or long-running fixture.
    command = [sys.executable, '-B', '-c', 'import sys; sys.stdin.read()',
               '-initrd', 'fixture/' + key + '.cpio']
    return stack.enter_context(subprocess.Popen(command, stdin=subprocess.PIPE))

with ExitStack() as stack, ThreadPoolExecutor(1) as worker, patch('outage.time.sleep'):
    a = launch('A')
    b = worker.submit(launch, 'B').result()
    c = launch('C')
    assert outage.guests(pid)['B'][0] == b.pid
    observer = outage.observe(pid)
    print(json.dumps(next(observer)))
    c.communicate(timeout=3)
    print(json.dumps(next(observer)))
    launch('C')
    print(json.dumps(next(observer)))
    assert next(observer, None) is None
    observer = outage.observe(pid)
    next(observer)
    b.communicate(timeout=3)
    launch('B')
    try:
        next(observer)
        raise AssertionError('accepted a different B')
    except ValueError:
        pass
    launch('C')
    try:
        outage.guests(pid)
        raise AssertionError('accepted two receivers')
    except ValueError:
        pass
`);
  assert.doesNotMatch(samples, /fixture|pid|initrd|cmdline|boot/i);
  assert.deepEqual(samples.trim().split('\n').map(line => {
    const { guests, originalC, sameAB } = JSON.parse(line);
    return [guests, originalC, sameAB];
  }), [['ABC', true, true], ['AB', false, true], ['ABC', false, true]]);
});

test('outage observer rejects clock gaps, host changes and reused PIDs', () => {
  python(`
from unittest.mock import patch
import outage
initial = ('host', (12, 34))
for after, now, wall in [(('host', (12, 35)), 1, 1), (('reboot', (12, 34)), 1, 1),
                         (initial, 51, 51), (initial, 1, 8)]:
    with patch('outage.runner', side_effect=[initial, after]), patch('outage.guests', return_value={}), \
         patch('outage.time.monotonic', side_effect=[0, now]), patch('outage.time.time', side_effect=[0, wall]):
        try:
            next(outage.observe(12))
            raise AssertionError('accepted discontinuity')
        except ValueError:
            pass
`);
});

test('reconciliation keeps the original incomplete status, requires a full measured day and independent evidence', () => {
  python(String.raw`
import datetime, hashlib, json, pathlib, tempfile, uuid
import outage

def stamp(seconds):
    return datetime.datetime.fromtimestamp(seconds, datetime.UTC).isoformat()

with tempfile.TemporaryDirectory() as directory:
    base = pathlib.Path(directory)
    day = base / 'day'
    status = base / 'status.json'
    tree = 'a' * 40
    daemon = 'c' * 64
    hashes = {k: hashlib.sha256(k.encode()).hexdigest() for k in outage.SOURCES}
    for name in ('candidate.tree', 'tested.tree'):
        (base / name).write_text(tree)
    for root in (day / 'source', base / 'clean-export'):
        for k in hashes:
            (root / k).parent.mkdir(parents=True, exist_ok=True)
            (root / k).write_text(k)
        pin = root / 'evidence/v0.8/stability.json'
        pin.parent.mkdir(parents=True)
        pin.write_text(json.dumps(dict(daemon_sha256=daemon)))

    events, live = [], {}
    for i, key in enumerate('ABCCCABC'):
        if key in live:
            events.append(dict(id=key, boot=live.pop(key), event='halt', daemonStopped=True))
        else:
            live[key] = str(uuid.UUID(int=i+1))
            events.append(dict(id=key, boot=live[key], event='ready', offline=False))
    original, restored = [e for e in events if e['event'] == 'ready' and e['id'] == 'C']
    restored.update(poweredOffSeconds=86400, offline=True)
    report = dict(source_sha256=hashes, daemon_sha256=daemon, events=events, result='pass',
                  started_utc=stamp(1), completed_utc=stamp(86460), all_guests_powered_off=True)
    meta = dict(status='incomplete', source_tree=tree, source_sha256={k:hashes[k] for k in outage.PINS},
                target_seconds=86400, powered_off_seconds=86400, continuity=True, exit_code=0,
                started_utc=stamp(0), completed_utc=stamp(86461), observed_utc=stamp(86460),
                longest_gap_seconds=30, elapsed_seconds=86460, observed_off_seconds=0, guests='')
    beats = [dict(seconds=t, utc=stamp(t), drift=0, gap=min(t, 30), guests='', observed_off_seconds=0)
             for t in range(0, 86461, 30)]
    rows = []
    def sample(t, keys, original=False):
        rows.append(dict(seconds=t, gap=t-rows[-1]['seconds'] if rows else 0,
                         utc=stamp(t+5), drift=0, guests=keys, originalC=original,
                         sameAB=keys.startswith('AB')))
    sample(0, 'ABC', True)
    for t in range(3, 86400, 15):
        sample(t, 'AB')
    for t, keys in enumerate(('ABC', 'BC', 'C', '')):
        sample(86405 + 15*t, keys)
    def save():
        status.write_text(json.dumps(meta))
        (day / 'report.json').write_text(json.dumps(report))
        for name, journal in [('guests', rows), ('heartbeats', beats)]:
            (day / (name + '.jsonl')).write_text(''.join(json.dumps(r)+'\n' for r in journal))
    def snapshot():
        return {p:p.read_bytes() for p in base.rglob('*') if p.is_file()}
    save()
    before = snapshot()
    result = outage.reconcile(status, day)
    assert snapshot() == before
    assert result['supervisor_status'] == 'incomplete' and result['supervisor_observed_off_seconds'] == 0
    assert result['runner_powered_off_seconds'] == 86400 and result['sampled_lower_bound_seconds'] == 86385

    def reject():
        save()
        try:
            outage.reconcile(status, day)
            raise AssertionError('accepted inconsistent evidence')
        except ValueError:
            pass

    for obj, key, value in [(report, 'result', 'fail'), (restored, 'boot', original['boot']),
                            (meta['source_sha256'], 'lab/distant.py', 'b'*64),
                            (beats[10], 'utc', stamp(400)), (beats[5], 'gap', 60),
                            (rows[50], 'sameAB', False), (rows[9], 'drift', 6),
                            (rows[-4], 'originalC', True), (rows[70], 'guests', 'ABC')]:
        old, obj[key] = obj[key], value
        reject()
        obj[key] = old
    for length in (86399.999, 86410):
        meta['powered_off_seconds'] = restored['poweredOffSeconds'] = length
        reject()

    # A real-time observer ends on restart. Exercise the same CLI with a
    # self-consistent short run and ensure it never credits a day.
    import subprocess, sys
    rows.clear()
    sample(0, 'ABC', True)
    sample(3, 'AB')
    sample(6, 'AB')
    sample(9, 'ABC')
    restored['poweredOffSeconds'] = 6
    report['completed_utc'] = stamp(20)
    save()
    command = [sys.executable, '-B', 'outage.py', 'review', day / 'guests.jsonl',
               day / 'report.json', '--source', day / 'source']
    summary = json.loads(subprocess.check_output(command))
    assert summary['stage'] == 'short observation' and summary['day_threshold_met'] is False
    assert summary['sampled_lower_bound_seconds'] == 3
    restored['poweredOffSeconds'] = 86400
    report['completed_utc'] = stamp(86460)
    save()
    failure = subprocess.run(command, capture_output=True)
    assert failure.returncode == 1 and not failure.stdout
    assert failure.stderr.strip() == b'Incomplete or inconsistent outage evidence'
`);
});
