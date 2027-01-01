"""Replay synthetic wallet events without starting a guest."""
import json
import sys

sys.path.insert(0, 'lab')
from wallet_cut import verify
for sync, events in json.load(sys.stdin):
    try:
        verify(events, sync)
    except (KeyError, RuntimeError, ValueError):
        print('rejected')
    else:
        print('accepted')
