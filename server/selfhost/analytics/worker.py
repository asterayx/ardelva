"""Preload the interpreter, then fork with no open database for each request."""
import json
import os
import resource
import sqlite3
import sys

from query import execute


def answer(line):
    try:
        result = execute(sys.argv[1], json.loads(line))
        encoded = json.dumps(result, ensure_ascii=False, allow_nan=False).encode()
        if len(encoded) > 1024 * 1024:
            return b'{"error":"OUTPUT_LIMIT"}'
        return encoded
    except (OverflowError, sqlite3.DataError):
        return b'{"error":"NUMERIC_OVERFLOW"}'
    except sqlite3.Error as e:
        if 'overflow' in str(e):
            return b'{"error":"NUMERIC_OVERFLOW"}'
        return b'{"error":"SNAPSHOT_UNAVAILABLE"}'
    except Exception:
        return b'{"error":"INVALID_QUERY"}'


if __name__ == '__main__':
    resource.setrlimit(resource.RLIMIT_AS, (256 << 20,)*2)
    resource.setrlimit(resource.RLIMIT_FSIZE, (512 << 20,)*2)
    for request in sys.stdin.buffer:
        pid = os.fork()
        if not pid:
            resource.setrlimit(resource.RLIMIT_CPU, (12,)*2)
            sys.stdout.buffer.write(answer(request) + b'\n')
            sys.stdout.buffer.flush()
            os._exit(0)
        if os.waitpid(pid, 0)[1]:
            # Exit instead of reusing a pipe with a possible partial response.
            sys.exit(1)
