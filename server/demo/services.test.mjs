import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig } from '../src/defaults.ts';
import { applyOps } from '../src/configsync.ts';
import { freeServiceOps } from './services.mjs';

test('Demo uses the free personal services once and preserves local choices', () => {
  const initial = {...defaultConfig(false), services: []};
  const {config, errors} = applyOps(initial, freeServiceOps(initial));
  assert.deepEqual(errors, []);
  assert.deepEqual(config.mcpServers, defaultConfig(true).mcpServers);
  for (const [key, kind] of [['maps','appleMaps'], ['extract','parallelExtract']])
    assert.equal(config.services.find(s => s.id === config.activeServiceIDs[key]).kind, kind);
  config.mcpServers[0].enabled = false;
  assert.deepEqual(freeServiceOps(config), []);
});

test('Demo selects the free remote reader and retains other configured providers', () => {
  const current = defaultConfig();
  const local = current.services.find(s => s.kind === 'localExtract');
  current.activeServiceIDs.extract = local.id;
  const {config} = applyOps(current, freeServiceOps(current));
  const active = config.services.find(s => s.id === config.activeServiceIDs.extract);
  assert.equal(active.kind, 'parallelExtract');
  assert.equal(config.services.find(s => s.kind === 'jinaReader').baseURL, 'https://r.jina.ai');
  assert.equal(active.extraHeaders, '');
  assert.ok(config.services.some(s => s.id === local.id));
  assert.deepEqual(freeServiceOps(config), []);
  current.services.push({...local, id: 'CUSTOM', kind: 'firecrawl'});
  current.activeServiceIDs.extract = 'CUSTOM';
  assert.ok(!freeServiceOps(current).some(op => op.category === 'extract'));
});
