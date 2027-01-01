# Ardelva Knowledge 第二阶段交付与验收

适用 2027-01-01 离线构建。共 11 包，专业工作智能沿用[首版](ardelva-knowledge-acceptance.md)的 15 个源，个人生活智能新增 4 个版本目录。原 13 个离线版本保持原摘要。NASA M05 与 Azure M11 保持授权后由客户环境直连的模式，图文和附件均未随本次发布。客户直连仍需确认复制、转换及内部使用权。

## 安装和更新

在 [部署手册](ardelva-knowledge-deployment.md) 所列自托管环境完成升级并使用已有组织 ID。命令从 server 运行，管理操作需管理员令牌。四个个人包可以分别安装。组织下次发布任何来源时补齐缺失的分类页和总目录，不重建已有资产。首次创建组织也会写入同一套索引。Skills 与 Templates 为公共库内受管路径。成员只读，默认不向个人库复制整套技能。

本次 knowledge.tar.gz 为 364,652,530 字节，SHA-256 为 2e8b022acd8b9e5f6080ef9c81c469714d781f65c1825523ef57cb5cbd9a6316。先与独立可信渠道的摘要核对，再在空目录解包。包内 packs.json 按分类记录依赖、容量、来源、采集时间、许可和版本。checksums.sha256 覆盖所有来源及清单。每个版本目录内的 manifest.yaml 使用 JSON 兼容格式记录文档、表结构与文件摘要，SOURCES.md 记录原始文件摘要。正文与 CSV 沿用原有布局，LICENSE 和 ATTRIBUTION.md 随资料安装。

~~~sh
K=selfhost/knowledge
PACKS=/srv/knowledge/phase2-2027-01-01
mkdir "$PACKS"
echo "2e8b022acd8b9e5f6080ef9c81c469714d781f65c1825523ef57cb5cbd9a6316  /srv/inbox/knowledge.tar.gz" | sha256sum -c - &&
  tar --no-same-owner -xzf /srv/inbox/knowledge.tar.gz -C "$PACKS"
(cd "$PACKS" && sha256sum -c checksums.sha256)
python3 -B "$K/install.py" list
python3 -B "$K/install.py" verify "$PACKS"/*-????????????????
python3 -B "$K/install.py" install --org "$ORG" --state "$DATA_DIR/state" "$PACKS"/*-????????????????
python3 -B "$K/install.py" status --org "$ORG"
~~~

有旧库时可只传 "$PACKS"/P*。安装、更新、回滚调用相同的版本发布流程。回滚由管理员选择上一个受信任目录，需保留旧包和对应审批记录。每个来源事务独立，跨来源没有原子性。若有未审核文件、同名冲突、手工改动或不兼容的表字段，停止该源并查日志。恢复后重跑，版本未变的来源会跳过。包版本取其离线来源 ID 与清单摘要映射的规范化 JSON 的 SHA-256，实际安装记录按源保留。在线授权来源另按其安装记录核对。

~~~sh
# 以下分别为独立操作示例。NEW 和 OLD 指向两次已解包的版本。
python3 -B "$K/install.py" update --pack 09 --org "$ORG" --state "$DATA_DIR/state" "$NEW"/P09-*
python3 -B "$K/install.py" rollback --pack 09 --org "$ORG" --state "$DATA_DIR/state" "$OLD"/P09-*
python3 -B "$K/install.py" uninstall --pack 09 --org "$ORG"
~~~

卸载软删除所选包的受管资产，保留分类目录、版本、审计及底层快照。管理员回收站可见。重装同一版本恢复原 ID。按包卸载第 07 包也会停用该包内已直连安装的来源。仅需停用一个来源时用 --source。管理员不应手动删改受管页，清理磁盘前按[部署手册](ardelva-knowledge-deployment.md)核实引用和备份。

## 构建与发布

使用 Python 3.11 或更高版本。每次采集用新目录，fetch 复用已有缓存。先在联网构建机运行，原始资料、候选包、审核文件及发布目录均留在仓库外。

~~~sh
python3 -m pip install -r "$K/requirements.txt"
python3 -B "$K/build.py" fetch "$RAW" --only P11 P08 P09 P10
python3 -B "$K/build.py" build "$RAW" --pack 11 --out "$CANDIDATES"
~~~

对其余分类同样构建。按[审核流程](ardelva-knowledge-deployment.md)核查候选、原始摘要、脚本、数据和授权后，独立记录受信任清单摘要，用同一批缓存和审批文件重建。上游 latest、HTML、下载时间、代码和内容均会影响版本。对新版本重新核查，不能沿用同一来源的旧审批。发布时将 17 个通过审核的离线目录各选一个版本，先将原有 13 个受信版本放入 RELEASES，以下目录仅放已选版本，OUT 必须不存在。

~~~sh
python3 -B "$K/build.py" build "$RAW" --only P11 P08 P09 P10 --approvals "$AUDIT" --out "$RELEASES"
python3 -B "$K/release.py" "$OUT" "$RELEASES"/* --approvals "$AUDIT"
~~~

## 内容与授权边界

本次按上游署名、许可和具体选集作工程审查。外部发行前仍需复核目标法域和上游权利例外。保留原始链接、作者、变更说明及[相同方式共享许可](https://creativecommons.org/licenses/by-sa/4.0/)。不要给受该条款约束的内容添加额外限制。每包 Provenance.md 记录逐文件入口，详细版本见 [editions.json](../server/selfhost/knowledge/editions.json)。

- **08 易学占筮**。采用[汉籍库](https://www.kanripo.org/) 12 个版本仓库和[维基文库](https://zh.wikisource.org/) 17 页。古籍原作与数字整理分别判断，整理及转换标明贡献者并沿用 CC BY-SA 4.0。收录《周易》经传、《周易註》《周易註疏》《周易集解》《東坡易傳》《伊川易傳》《原本周易本義》《易學啟蒙通釋》《御纂周易折中》《皇極經世書》《焦氏易林》《京氏易傳》，另含《周易略例》《增刪卜易》《梅花易數》《火珠林》《黃金策》等网页原文。《卜筮正宗》仅目录和卷前。《易學啟蒙》独立底本、《周易內傳》《周易外傳》《卜筮全書》《易隱》未收齐。shushubook 未确认明确许可，opencode-tianji、yijing-data、najia 的代码许可不能覆盖所有第三方文献，均未打入包。四套计算规则用独立代码实现，适用口径见 references.md。
- 八卦 8 条、六十四卦 64 条、384 爻、用九用六各一、4,096 个含不变的卦变组合。《焦氏易林》4,096 条原文对应 4,095 个不同卦对。卷四艮篇小過重出，两条均标记 duplicate heading，小畜缺题，保留题签，不凭排列补文。33 条日期明确的历史占例摘录仅供回查，保留段落序号和底本链接，不能用来验证预测能力。
- **09 中国古典文学**。从 [chinese-poetry](https://github.com/chinese-poetry/chinese-poetry) 选古典作品与四书，随附 JackeyGao 的 MIT 全文，不取现代译注和纠错目录。唐诗 57,603、宋诗 254,225、宋词 21,050、元曲 10,914、诗经 305、楚辞 65，共 344,162 篇非空记录，长篇分段成 344,165 行。全集名称沿用上游，不作校勘完备承诺。以原始路径、序号和 part 定位，正文重复保留异署并标记。另取汉籍库 232 个书目 ID、3,504 个卷文件，含《史记》《资治通鉴》及注疏。排除来源权利需另核的 CHANT 版本，易经复用 08。保留卷头、底本、异体字和原页标。部分原卷无结构化作者，不猜填。[CC-CEDICT](https://www.mdbg.net/chinese/dictionary?page=cc-cedict) 共 125,709 条，保留 MDBG 发布说明与贡献者，按 CC BY-SA 4.0 分享转换结果。
- **10 地理与旅行**。从[维基媒体转储](https://dumps.wikimedia.org/)读取中英文 Wikivoyage 主命名空间，排除跳转、首页、已识别消歧页和转换后不足 80 字符的页面。英文 35,003 篇，中文 5,318 篇。按修订链接署名，Markdown 分段与地点摘录沿用 [CC BY-SA](https://en.wikivoyage.org/wiki/Wikivoyage:Copyleft)。常用城市另有独立阅读页。转换简化复杂模板，未收录图片，243,700 条地点为模板记录，可能跨语言重叠，不能当成去重景点。实时价格、签证、营业时间、路线需另查。
- [GeoNames](https://download.geonames.org/export/dump/) 按 CC BY 4.0，保留 252 条国家地区、238,236 个城市、51,606 条行政区、423,926 条历史及选定语言别名、418 条时区。地名按 geo_id 关联，坐标用于球面距离。精选 [Wikidata](https://www.wikidata.org/wiki/Wikidata:Licensing) CC0 条目仅泰姬陵、埃菲尔铁塔、长城和圣伯多禄大殿。仅泰姬陵实体含 P757 编号 252，其他行空值不表示未入选。未核验完整遗产名录。
- **11 食品营养与生活管理**。按 [USDA CC0](https://fdc.nal.usda.gov/api-guide/) 取 Foundation 498 种食品、SR Legacy 7,793 种、FNDDS 5,432 种，排除采样中间记录。共 1,023,913 条成分和 36,682 条份量。保留原数值和原单位，营养素未匹配时不猜单位。台湾[食品营养成分资料](https://data.gov.tw/dataset/8543)采用國網中心保存的 2020-02-06 CSV 快照，214,755 行，按[政府资料开放授权条款第 1 版](https://data.gov.tw/license)署名。官方现行下载返回 503，使用时注明历史版本。无额外授权的商业食材未纳入。生熟、加工、废弃率和每百克口径按来源分别解释，缺测不补零。

## 实测统计

| 类别 | 版本目录字节数，含清单 | 分析行数 | 新增原生资产 | 共享技能 | 个人模板 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 01 至 07 | 280,476,270 | 2,389,589 | 沿用旧库 | — | — |
| 08 | 6,835,726 | 9,060 | 287 | 4 | 1 |
| 09 | 227,249,563 | 504,093 | 287 | 7 | 2 |
| 10 | 442,721,327 | 1,084,100 | 73 | 7 | 5 |
| 11 | 98,225,612 | 1,296,528 | 62 | 8 | 6 |

版本目录合计 1,055,508,498 字节，5,283,370 行。原 13 源测试实例 state 为 797,164,288 字节。增加四包并完成卸载恢复、个人写入和托管服务测试后，停机测得 1,866,145,504 字节，含实例索引、审计及测试记录。46 个分析快照共 1,636,495,360 字节，公共库 5,950 篇笔记、48 张表（含系统表），54,288 个检索片段。未配置真实向量服务，不含模型、完整备份、官网直连图文或原料缓存。建议继续按 50 GB 预算规划更新和临时构建。

## 验收方式与运行限制

普通成员令牌执行下列只读检查。自动化覆盖具体检索、原文比对、表格查询、图表渲染和本地确定性计算，不评价外部模型自由回答质量。

~~~sh
python3 -B "$K/acceptance.py" --org "$ORG" --space "$SPACE" --personal
~~~

| 包 | 核对任务 |
| --- | --- |
| 企业管理 | 责任人机制、招聘、入职、一对一、反馈 |
| 法务合规 | 试用期、敏感信息、股东会、发明专利、网络传播权 |
| 企业运营 | 销售订单、采购单、交付单、物料清单、质检 |
| 商业分析 | 销售总额、缺失客户、交易分页、英国交易、月度趋势 |
| 财务投研 | NVIDIA 年收入、利润表、现金流、资产负债、资本开支、研发支出 |
| 全球市场 | 越南 GDP、关联经济体、贸易、投资、人口、教育视图 |
| 工程与产品研发 | 梁挠度、持续集成、评审反馈、小变更、敏捷交付 |
| 易学占筮 | 初九原文、乾坤全变、两数起卦、干支世应、异文辨识 |
| 中国古典文学 | 《静夜思》底本、异文误引、用《关雎》及辞典查名、五言句长、《史记》卷文 |
| 地理与旅行 | 双语查指南及京都塔、泰姬陵编号、北京至东京的球面距离、跨时区会议、日元预算 |
| 食品营养与生活管理 | 一杯香蕉泥克重、能量换算、缺测、中文食品加工状态、扣减库存 |

四包逐一验证同版跳过、卸载、按版本恢复，资产 ID 集合、其他包、组织成员与 API 配置不变。以模板创建个人 Markdown 并写入个人 Table，恢复后可读，共享检索不命中个人标记。真实跨版本更新沿用首版验证过的路径，本轮新增包仅有首个受审版本。

在 ORG_SINGLE=on、ORG_SERVICE_MODE=managed、ANALYTICAL_TABLES=on 下，本地模型替身驱动实际 Agent，使用 company_search 复算百万行交易，在同一会话通过 company_skill_load 加载四包各一份脚本并确认内容进入上下文。成员另行选择获授权的托管服务。未调用生产模型、地图或实时业务 API。单独运行端到端测试验证个人记忆、定时触发、Markdown 及普通 Table。

**Python 沙盒与分析表尚不能同时验收。** 启用 Docker 配置后显式启动 Miniflare 退出码为 1，server.mjs 要求容器走 Wrangler。Wrangler 实测进入容器构建后结束测试。现有 ANALYTICS 服务仅在 selfhost/runtime.mjs 的 Miniflare 路径注入。切换 Wrangler 不会注入该服务。测试恢复 SANDBOX=off，四套脚本由测试机 Python 直接核算，未将组织资料当作宿主机代码执行。当前环境可做检索与模板协作，不能声称助理已经运行脚本。

建议最小通用修复为在带容器的 Wrangler 自托管运行时提供同等的 ANALYTICS 服务绑定，复用现有只读查询、身份和组织范围校验。回归时在同一成员会话内运行分析表查询、加载技能、执行沙盒、写个人记录，再撤销成员权限验证访问失效。未放宽隔离或增加领域服务。
