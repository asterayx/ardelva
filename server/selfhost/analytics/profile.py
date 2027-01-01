"""Offline explain and timing helper for a staged snapshot. JSON requests on stdin."""
import json
import resource
import sqlite3
import sys
import time

from query import execute

root, org, space, revision = sys.argv[1:]
print(sqlite3.sqlite_version)
for line in sys.stdin:
    q = json.loads(line)
    start = time.monotonic()
    result = execute(root, dict(org=org,space=space,revision=revision,admin=True,query=q), diagnostics=True)
    end = time.monotonic()
    encoded = json.dumps(result,ensure_ascii=False).encode()
    print(dict(plan=result['plan'],matched=result['matched'],executionMs=result['executionMs'],
               totalMs=round((end-start)*1000,2),encodeMs=round((time.monotonic()-end)*1000,2),
               bytes=len(encoded),peakKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss))
