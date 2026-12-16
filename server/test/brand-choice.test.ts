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
test("common-space guideline placeholders and paired lines",()=>{
  const r=importBrandPage("- 公司全称：待填写\n- 主色 / 辅色（HEX）：#123456 / #abcdef\n- 标题 / 正文字体：Georgia / Calibri");
  assert.equal(r?.company,undefined);
  assert.equal(r?.colors.primary,"123456");
  assert.deepEqual(r?.colors.accents,["123456","ABCDEF"]);
  assert.equal(r?.fonts.body?.latin,"Calibri");
});
