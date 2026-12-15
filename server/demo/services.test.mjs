import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig } from '../src/defaults.ts';
import { applyOps } from '../src/configsync.ts';
import { freeServiceOps } from './services.mjs';
import { emptyOrgConfig } from '../src/org/model.ts';
import { enableDemoSearch, parallelSearchReady } from '../src/org/demoSearch.ts';
import { mergeOverlay } from '../src/org/overlay.ts';

test('Demo enables Parallel for the company without changing personal engines or other MCPs', () => {
  const org = emptyOrgConfig();
  org.mcpServers = defaultConfig(true).mcpServers.map(item => ({...item, enabled:false, requiresApproval:true}));
  const next = enableDemoSearch(org);
  assert.equal(parallelSearchReady(next), true);
  assert.equal(org.mcpServers[0].enabled, false);
  assert.deepEqual(next.mcpServers, [{...org.mcpServers[0], enabled:true}, org.mcpServers[1]]);
  assert.equal(enableDemoSearch(next), next);
  assert.equal(parallelSearchReady(enableDemoSearch(emptyOrgConfig())), true);
  const overlay = {orgs:[{id:'company', name:'Demo', ownProviders:true, config:{...next, mcpServers:[]}}]};
  const personal = defaultConfig(false);
  const view = mergeOverlay(personal, overlay);
  const active = view.services.find(s => s.id === view.activeServiceIDs.search);
  assert.equal(active.kind, 'parallelSearch');
  assert.equal(active.managedBy.id, 'company');
  assert.equal(active.extraHeaders, '');
  personal.services.push({...active, id:'OWN', kind:'brave', managedBy:null});
  personal.activeServiceIDs.search = 'OWN';
  assert.equal(mergeOverlay(personal, overlay).activeServiceIDs.search, 'OWN');
});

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
