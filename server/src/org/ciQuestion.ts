// Catalog requests only. Leave comparison, interpretation and full text to search.
const enumerate = /列出[来來]?|列[举舉]|列一下|列[个個]清[单單]/u.source;
const quantity = /(?:一共|[总總]共|共)?有?(?:多少|[几幾])首?/u.source;
// Preserve numbered homonyms and lacunae exactly as printed in the byline index.
const lookup = new RegExp(
  "^(?:把|[将將])?(" + enumerate + ")?([\\p{Script=Han}0-9□ノ…\\uFFFD]{1,6}?)(?:所?[写寫]|所作)?的?" +
  "(?:(?:所有|全部)的?)?(" + quantity + ")?宋?[词詞]作?" +
  "(都?(?:" + enumerate + ")|有哪些|有哪[几幾]首|篇目|目[录錄]|清[单單])?(" + quantity + ")?$", "u");

export function ciQuestion(text:string) {
  if (text.length > 100) return;
  const question = text.replace(/\s+/g, "").replace(/[？?。！!]+$/, "")
    .replace(/^(?:请|請|麻烦|麻煩)?你?(?:帮我|幫我|给我|給我)?/, "");
  const match = lookup.exec(question);
  if (!match) return;
  const [, prefix, name, before, suffix, after] = match;
  if (!prefix && !before && !suffix && !after) return;
  return {author:name.replaceAll("蘇", "苏").replaceAll("軾", "轼").replaceAll("飛", "飞"), countOnly:!!(before || after)};
}
