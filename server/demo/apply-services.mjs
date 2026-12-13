// Reconcile a provisioned demo only. Keep the credential file outside the repository.
// node --import tsx demo/apply-services.mjs < /private/path/users.json
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { freeServiceOps } from './services.mjs';

const users = JSON.parse(readFileSync(0, 'utf8'));
const verifiers = JSON.parse(readFileSync(new URL('./verifiers.json', import.meta.url)));
assert.equal(users.length, 30);
assert.equal(new Set(users.map(u => u.id)).size, 30);
for (const { id, token } of users) {
  assert.equal(verifiers[createHash('sha256').update(token).digest('base64url')], id);
}

async function request(user, path, body) {
  const res = await fetch('https://demo.ardelva.com/api' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + user.token },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Error(user.id + ' ' + path + ' HTTP ' + res.status);
  return res.json();
}

async function apply(user, path) {
  const { config, rev } = await request(user, path + '/config');
  const ops = freeServiceOps(config);
  if (ops.length) await request(user, path + '/config/ops', { baseRev: rev, ops });
  const saved = await request(user, path + '/config');
  if (freeServiceOps(saved.config).length) throw Error(user.id + ' configuration did not persist');
  return ops.length;
}

const owner = users.find(u => u.id === 'demo-owner');
const { orgs } = await request(owner, '/orgs');
const matches = orgs.filter(o => o.name === '测试（Demo）' && o.role === 'owner');
assert.equal(matches.length, 1);
const path = '/o/' + encodeURIComponent(matches[0].id);
const members = await request(owner, path + '/members');
assert.ok(users.every(u => members.some(m => m.userId === u.id)));
let changes = await apply(owner, path);
for (const user of users) changes += await apply(user, '');
console.log('Verified organization and', users.length, 'demo profiles. Operations applied:', changes);
