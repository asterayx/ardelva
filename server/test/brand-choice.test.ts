import {test} from "node:test";
import assert from "node:assert/strict";
import {normalizeBrand,importBrandPage} from "../src/notes/brand";
import {selectBrand} from "../src/notes/brandChoice";
const org="o-12345678901234567890";
const brand=normalizeBrand({company:"个人",enabled:false});
const pub={rev:1,brand:normalizeBrand({company:"企业",enabled:true}),allowPersonal:true,required:false};
test("explicit brand defaults supersede auto mode and a one-time choice leaves settings intact",()=>{
  const settings={brand,defaultBrand:org};
  assert.equal(selectBrand(settings,"",pub).brand?.company,"企业");
  assert.equal(selectBrand(settings,"",pub,"personal").brand?.enabled,true);
  assert.equal(selectBrand(settings,"",pub,"none").brand,null);
  assert.equal(selectBrand(settings,"",pub).id,org);
  assert.equal(selectBrand({brand},"").brand,null);
  assert.equal(selectBrand({brand},"",undefined,undefined,true).brand?.company,"个人");
  assert.equal(brand.enabled,false);
});
test("revoked organizations and restricted templates are unavailable to personal documents",()=>{
  const settings={brand,defaultBrand:org};
  assert.equal(selectBrand(settings,"").brand,null);
  assert.equal(selectBrand(settings,"",{...pub,allowPersonal:false}).brand,null);
  assert.equal(selectBrand(settings,"",{...pub,rev:0}).brand,null);
  assert.equal(selectBrand(settings,"",{...pub,brand:normalizeBrand({company:"新版"})}).brand?.company,"新版");
});
test("enterprise policies stay within the owning organization",()=>{
  const settings={brand,defaultBrand:"personal"};
  assert.equal(selectBrand(settings,org,pub).id,org);
  assert.equal(selectBrand(settings,org,pub,"none").brand,null);
  assert.equal(selectBrand(settings,org,{...pub,required:true},"none").id,org);
  assert.equal(selectBrand(settings,"",{...pub,required:true}).id,"personal");
});
test("auto mode uses the only published organization brand for personal documents",()=>{
  assert.equal(selectBrand({brand},"",pub,undefined,false,org).id,org);
  assert.equal(selectBrand({},"",pub,undefined,false,org).brand?.company,"企业");
  // The brand skill keeps using filled-in personal details, and falls back to the organization without them.
  assert.equal(selectBrand({brand},"",pub,undefined,true,org).id,"personal");
  assert.equal(selectBrand({},"",pub,undefined,true,org).id,org);
  // An enabled personal brand stays ahead of the organization brand.
  assert.equal(selectBrand({brand:{...brand,enabled:true}},"",pub,undefined,false,org).id,"personal");
  // Unusable publications and explicit choices never fall back to an organization.
  assert.equal(selectBrand({brand},"",{...pub,allowPersonal:false},undefined,false,org).brand,null);
  assert.equal(selectBrand({brand},"",{...pub,brand:normalizeBrand({company:"企业",enabled:false})},undefined,false,org).brand,null);
  assert.equal(selectBrand({brand},"",{...pub,rev:0},undefined,false,org).brand,null);
  assert.equal(selectBrand({brand,defaultBrand:"none"},"",pub,undefined,false,org).brand,null);
  assert.equal(selectBrand({brand,defaultBrand:"personal"},"",pub,undefined,false,org).id,"personal");
  assert.equal(selectBrand({brand},"",pub,"none",false,org).brand,null);
  // Without a single candidate, auto mode keeps the previous behavior.
  assert.equal(selectBrand({brand},"",pub).brand,null);
});
test("common-space guideline placeholders and paired lines",()=>{
  const r=importBrandPage("- 公司全称：待填写\n- 主色 / 辅色（HEX）：#123456 / #abcdef\n- 标题 / 正文字体：Georgia / Calibri");
  assert.equal(r?.company,undefined);
  assert.equal(r?.colors.primary,"123456");
  assert.deepEqual(r?.colors.accents,["123456","ABCDEF"]);
  assert.equal(r?.fonts.body?.latin,"Calibri");
});

test("native personal export lookup and selection follow shared precedence",async()=>{
  const {personalBrandLookup,selectPersonalBrand}=await import("../src/notes/brandChoice");
  const candidates=[{id:org,publication:pub}];
  assert.deepEqual(personalBrandLookup({}),{orgs:null});
  assert.deepEqual(personalBrandLookup({defaultBrand:org}),{orgs:[org]});
  for(const settings of [{defaultBrand:"none"},{defaultBrand:"personal",brand},{brand:{...brand,enabled:true}}])
    assert.deepEqual(personalBrandLookup(settings),{orgs:[]});
  assert.equal(selectPersonalBrand({},candidates).id,org);
  assert.equal(selectPersonalBrand({defaultBrand:"personal",brand},candidates).brand?.enabled,true);
  assert.equal(selectPersonalBrand({defaultBrand:"none",brand},candidates).brand,null);
  assert.equal(selectPersonalBrand({brand:{...brand,enabled:true}},candidates).id,"personal");
  assert.equal(selectPersonalBrand({},[...candidates,{id:"o-"+"b".repeat(20),publication:pub}]).brand,null);
  assert.equal(selectPersonalBrand({defaultBrand:org},[]).brand,null);
  assert.equal(selectPersonalBrand({},[{id:org,publication:{...pub,allowPersonal:false}}]).brand,null);
  assert.equal(selectPersonalBrand({},[{id:org,publication:{...pub,rev:0}}]).brand,null);
});
