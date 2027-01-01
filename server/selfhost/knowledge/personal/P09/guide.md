# 原文与校验

用 Poems.author、title 和 body 定位。同一 work 依 part 拼接，保留 collection、source 和原标点。duplicate_of 仅指相同正文，不合并异署。按 Dictionary.traditional 或 simplified 核对拼音和释义。古籍先查 Classical Works Index，再以 volume 查 Classical Texts，按 part 拼接。优先查卷内原字，简体查不到时用辞典列出繁体候选。周易见 P08。引用要带版本、卷名和上下句。

python3 scripts/run.py 从标准输入读取 JSON。把实查原文放入 text，待核的连续字串放入 quote。offset 从零开始，-1 表示未逐字匹配。只校验传入文本，不能据此证明作者和版本。可选传入等行等长的 tones 和 pattern，逐行比较平仄，中为通配，差异按行、字从 1 编号。押韵还需提供韵书证据。
~~~json
{"text":"白日依山盡，黃河入海流。","quote":"依山","tones":["仄仄平平仄","平平仄仄平"],"pattern":["中仄平平仄","平平仄仄平"]}
~~~
