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
  for (const [key, kind] of [['maps','appleMaps'], ['extract','localExtract']])
    assert.equal(config.services.find(s => s.id === config.activeServiceIDs[key]).kind, kind);
  config.mcpServers[0].enabled = false;
  assert.deepEqual(freeServiceOps(config), []);
});
