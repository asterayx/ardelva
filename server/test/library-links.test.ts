import {test} from 'node:test';
import assert from 'node:assert/strict';
import {enterpriseLinkTarget,parseEnterpriseLink} from '../src/libraryLinks';
test('enterprise references retain resource identity and reject ambiguous paths',()=>{
 const source={org:'o-test',space:'space-a',item:'note-123'};
 assert.deepEqual(parseEnterpriseLink(enterpriseLinkTarget(source)),source);
 for(const bad of ['品牌规范','org:o-test/a/../b','org:o-test/a/%2F','org:o-test/a/b?org=o-other','org:o-test/a/b/extra'])assert.equal(parseEnterpriseLink(bad),null);
 assert.throws(()=>enterpriseLinkTarget({...source,space:'../b'}));
});
