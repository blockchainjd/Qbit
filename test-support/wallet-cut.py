"""Replay synthetic wallet events without starting a guest."""
import json
import sys

sys.path.insert(0, 'lab')
from wallet_cut import verify
for sync, events, *order in json.load(sys.stdin):
    try:
        # Reports predating the receiver-first option use the sender default.
        verify(events, sync, *order)
    except (KeyError, RuntimeError, TypeError, ValueError):
        print('rejected')
    else:
        print('accepted')
