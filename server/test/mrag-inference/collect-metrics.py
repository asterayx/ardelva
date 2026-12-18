#!/usr/bin/env python3
"""Read existing loopback metrics only. No inference, configuration, logs or credentials.

Run on the inference host via an approved SSH session. Ports match the audited
deployment; no remote URL argument is accepted. Output contains only whitelisted
aggregate values. This is a snapshot, not a benchmark or exact GPU kernel timing.
"""
import datetime
import json
import math
import re
import sys
import urllib.request

SERVICES = {'llm': 18000, 'embedding': 8004, 'rerank': 8005, 'asr_realtime': 8007}
TIMINGS = ['request_queue_time_seconds', 'request_inference_time_seconds',
           'e2e_request_latency_seconds', 'time_to_first_token_seconds']


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def parse(text):
    result = {}
    for line in text.splitlines():
        match = re.fullmatch(r'([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{.*\})?\s+([^\s]+)', line)
        if not match:
            continue
        try:
            value = float(match[2])
        except ValueError:
            continue
        if math.isfinite(value):
            result[match[1]] = result.get(match[1], 0) + value
    return result


def summary(text):
    values = parse(text)
    timings = {}
    for name in TIMINGS:
        count = values.get('vllm:' + name + '_count')
        total = values.get('vllm:' + name + '_sum')
        timings[name] = {'count': count, 'sumSeconds': total,
                         'meanMs': total / count * 1000 if count and total is not None else None}
    return {'timings': timings,
            'running': values.get('vllm:num_requests_running'),
            'waiting': values.get('vllm:num_requests_waiting'),
            'preemptions': values.get('vllm:request_num_preemptions_sum')}


def main():
    if len(sys.argv) != 1:
        raise SystemExit('Read-only collector accepts no arguments')
    # Only literal loopback requests; do not inherit outbound proxy routing.
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    output = {'schema': 'inference-metrics-snapshot-v1',
              'startedAtUtc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'source': 'existing service counters; no model requests', 'services': {}}
    for name, port in SERVICES.items():
        try:
            with client.open(f'http://127.0.0.1:{port}/metrics', timeout=5) as response:
                output['services'][name] = summary(response.read(4_000_000).decode())
        except Exception as exc:
            output['services'][name] = {'errorClass': type(exc).__name__}
    try:
        with client.open('http://127.0.0.1:20241/metrics', timeout=5) as response:
            text = response.read(4_000_000).decode()
        values = parse(text)
        output['tunnel'] = {key: values.get('cloudflared_tunnel_' + key) for key in
                            ['ha_connections', 'request_errors', 'total_requests',
                             'tunnel_register_success', 'tunnel_register_fail']}
        regions = {}
        for line in text.splitlines():
            if not line.startswith('cloudflared_tunnel_server_locations{'):
                continue
            region = re.search(r'edge_location="([a-z]{3})\d+"', line)
            if region and line.endswith(' 1'):
                regions[region[1]] = regions.get(region[1], 0) + 1
        output['tunnel']['activeConnectionsByRegion'] = regions
    except Exception as exc:
        output['tunnel'] = {'errorClass': type(exc).__name__}
    output['endedAtUtc'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    print(json.dumps(output, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
