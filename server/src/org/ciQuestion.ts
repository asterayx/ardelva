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
  const normalize = (s:string) => s.replaceAll("蘇","苏").replaceAll("軾","轼").replaceAll("飛","飞");
  // Quoted titles avoid confusing a request for analysis with a reading request.
  if (/^(?:赏析|賞析|分析|解读|解讀|比较|比較|解释|解釋)/.test(question)) return;
  const poem = /^(?:把|[将將]|列出|朗[读讀]|[读讀]一下)?([\p{Script=Han}]{2,5}?)的?[《〈]([\p{Script=Han}]{1,15})[》〉](?:的?(?:全文|原文|正文)|都?列出[来來]?)?$/u.exec(question);
  if (poem) return {author:normalize(poem[1]), tune:poem[2], countOnly:false};
  const match = lookup.exec(question);
  if (!match) return;
  const [, prefix, name, before, suffix, after] = match;
  if (!prefix && !before && !suffix && !after) return;
  return {author:normalize(name), countOnly:!!(before || after)};
}
