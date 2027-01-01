# Ardelva Knowledge 第二阶段交付与验收

适用 2027-01-01 R4 离线构建。共 11 包，专业工作智能沿用[首版](ardelva-knowledge-acceptance.md)的 15 个源，个人生活智能新增 4 个版本目录。17 个离线来源均更新阅读入口，分析表文件沿用 R3 原始摘要。NASA M05 与 Azure M11 保持授权后由客户环境直连的模式，图文和附件均未随本次发布。客户直连仍需确认复制、转换及内部使用权。

## 离线阅读与核查

在公共库打开 `09. Chinese Literature/P09/README.md`。旧组织保留原分类页，可以直接按路径查找。进入古籍目录，按经史子集打开书目和卷页，使用上下篇翻页。诗词曲赋按总集、作者索引和分册阅读。辞典每册至多 500 条。词句引用保留原字形。

- 《史记》可查 `史部/史記 KR2a0001/KR2a0001_100-01.md`。在 Classical Texts 表按 volume 和 part 回查底本。
- 《静夜思》可查 `诗词曲赋/全唐詩/0121.md`。在 Poems 表按原文件、原序或作者题名复核。上游异文、缺字和重出保留，未自行补写。
- 每个来源的 README 都有本地入口。企业手册中的短导航、卷头元数据另存来源附录。公司页按本地 XBRL 数据列出申报统计，SEC 原申报文件不在包内。世界遗产 1,273 条按 43 页组织，缺简介的 1 条只列名录事实。

## 在组织管理中心安装

升级到包含知识包管理页面的版本并按下文启用分析表。自托管实例使用 Miniflare，运行账号需要 Python 3.11+ 和实例数据卷的读写权限。已有知识组织的管理员进入「组织 → 知识包管理」，也可使用 `/org/<组织 ID>?tab=knowledge`。多组织模式仅向仍有部署管理员权限的知识组织所有者开放。普通成员和公共演示站的只读账号无写入入口。

准备以下任一种来源，数据和凭据留在部署服务器。不要将数据目录设为静态资源目录。

- 离线安装。将可信的 `knowledge.tar.gz` 放在 `$DATA_DIR/knowledge/`。也可以仅放 `P01.tar.gz` 至 `P11.tar.gz` 中需要的文件，或复制已解包的版本目录，保留目录名如 `P08-052695726bb69dd7`。目录需只允许部署维护者写入。归档摘要和来源清单摘要均由程序独立核对。
- 私有 GitHub Releases。为启动器进程设置 `KNOWLEDGE_RELEASE_REPO=所有者/仓库`，通过密钥管理器把仅限该仓库 Contents 读取权限的 GitHub 凭据挂载到 `$DATA_DIR/knowledge/.github-token`，仅服务用户可读。重启启动器。当前固定读取 `knowledge-v2.0.0-r4`，按需下载并缓存。下载依赖 GitHub API 和签名附件域名的 HTTPS 访问。请从备份和支持包中排除凭据。浏览器不会获取 GitHub 凭据，不能指定下载地址或本地路径。

勾选一个或多个包。操作仅在所选包都适用时可用。展开来源可查当前、可用及可回滚的版本摘要。管理页维护 17 个离线来源。VPS 通过[官网图文扩展](../server/runtime/node/README.md#官网图文扩展)独立准备和审核 NASA、Azure，两者均不随离线包发布。其他自托管环境继续走单独的授权流程。命令行按整个 07 包卸载的范围更大，见下文。

| 操作 | 范围 |
| --- | --- |
| 校验 | 对已安装版本的本地源文件校验清单及每个文件的 SHA-256。未安装时校验可用版本。此操作不校验在线笔记或数据库快照。 |
| 安装 | 批量校验后逐源安装，生成分析表快照、发布公共资产并建立索引。 |
| 更新 | 选择比当前版本新的已审核来源，补齐缺少的来源。新制品发布时须同步升级摘要清单。 |
| 回滚 | 保留旧版本目录及审核记录。按 approved.json 中从旧到新的顺序回到上一个本机存在的已审核版本。没有旧版的来源保持不变。 |
| 卸载 | 将离线来源的受管资产移入回收站，保留历史快照、版本、审计和个人记录。 |

同一个启动器一次运行一个后台任务。离开页面后可返回查看状态。服务重启后以组织实际发布的版本为准，重新选择未完成的包。每个来源单独提交，部分失败时已完成的来源会保留。不要同时运行命令行安装器。若文件损坏，先由运维将损坏的缓存移出目录，恢复可信归档后再校验。不要在线删除分析表快照。

## 安装和更新

在 [部署手册](ardelva-knowledge-deployment.md) 所列自托管环境完成升级并使用已有组织 ID。命令从 server 运行，管理操作需管理员令牌。11 个包可以分别安装。组织下次发布任何来源时补齐缺失的分类页和总目录，不重建已有资产。首次创建组织也会写入同一套索引。Skills 与 Templates 为公共库内受管路径。成员只读，默认不向个人库复制整套技能。

本次 knowledge.tar.gz 为 466,335,196 字节，SHA-256 为 878b20846805691136fb1a5cb0b813e770ca1da09d5e257cc67e9eb785345827。先与独立可信渠道的摘要核对，再在空目录解包。包内 packs.json 按分类记录依赖、容量、来源、采集时间、许可和版本。checksums.sha256 覆盖所有来源及清单。每个版本目录内的 manifest.yaml 使用 JSON 兼容格式记录文档、表结构与文件摘要，SOURCES.md 记录原始文件摘要。正文与 CSV 沿用原有布局，LICENSE 和 ATTRIBUTION.md 随资料安装。

~~~sh
K=selfhost/knowledge
PACKS=/srv/knowledge/phase2-r4
mkdir "$PACKS"
echo "878b20846805691136fb1a5cb0b813e770ca1da09d5e257cc67e9eb785345827  /srv/inbox/knowledge.tar.gz" | sha256sum -c - &&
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

对其余分类同样构建。按[审核流程](ardelva-knowledge-deployment.md)核查候选、原始摘要、脚本、数据和授权后，独立记录受信任清单摘要，用同一批缓存和审批文件重建。上游 latest、HTML、下载时间、代码和内容均会影响版本。对新版本重新核查，不能沿用同一来源的旧审批。发布时将 17 个通过审核的离线目录各选一个版本，确保全部版本含离线阅读层，以下目录仅放已选版本，OUT 必须不存在。

~~~sh
python3 -B "$K/build.py" build "$RAW" --only P11 P08 P09 P10 --approvals "$AUDIT" --out "$RELEASES"
python3 -B "$K/release.py" "$OUT" "$RELEASES"/* --approvals "$AUDIT"
~~~

也可在断网环境运行 `python3 -B "$K/offline.py" "$CANDIDATES" "$R3"/*-????????????????`，从已核准的 R3 目录派生候选版。先复核候选摘要再加入受信清单。不得直接信任交付归档内的声明。发布脚本会拒绝旧格式、缺正文或断链、远程图片、表行数不符和阅读层与底本不符的版本。逐源结果见 offline-audit.json，全量和独立归档的摘要分别见 archive.sha256 和 individual.sha256。R3 的旧目录用于回滚，配置下载时旧版同名归档可移存为 r3- 前缀。

## 内容与授权边界

本次按上游署名、许可和具体选集作工程审查。外部发行前仍需复核目标法域和上游权利例外。保留原始链接、作者、变更说明及[相同方式共享许可](https://creativecommons.org/licenses/by-sa/4.0/)。不要给受该条款约束的内容添加额外限制。每包 Provenance.md 记录逐文件入口，详细版本见 [editions.json](../server/selfhost/knowledge/editions.json)。

- **08 易学占筮**。采用[汉籍库](https://www.kanripo.org/) 12 个版本仓库和[维基文库](https://zh.wikisource.org/) 26 页。古籍原作与数字整理分别判断，整理及转换标明贡献者并沿用 CC BY-SA 4.0。收录《周易》经传、《周易註》《周易註疏》《周易集解》《東坡易傳》《伊川易傳》《原本周易本義》《易學啟蒙通釋》《御纂周易折中》《皇極經世書》《焦氏易林》《京氏易傳》，另含《周易略例》《增刪卜易》《梅花易數》《火珠林》《黃金策》等网页原文。新增王夫之《周易外傳》全七卷及《周易內傳發例》，逐卷核对卷末和永久版本链接。Editions.md 标出胡方平《易學啟蒙通釋》所载四篇，未另取朱熹独立底本。
- **清代整理本**。商业离线包按古籍原文公版收录曹九锡《易隐》卷首、卷一至八和王洪绪辑《卜筮正宗》。[电子底本](https://github.com/kentang2017/shushubook/tree/53516cbc9152c10c0b828b42c92abb6f6b211bdb)固定到提交及文件摘要。两份文本仅转码、规范换行并加导航，保留疑字与表格制表符。完整性指该电子版本，未校勘各历史刻本。维基文库的《卜筮正宗》目录与卷前另列。整理本未见独立授权，公版判断不覆盖可能另受保护的现代增补，亦不沿用其他来源的 CC 许可。
- **古籍影印与待核版本**。按 [Internet Archive](https://archive.org/details/02072170.cn) 馆藏核对《周易內傳》11 册、[《卜筮全書》](https://archive.org/details/02094333.cn) 9 册。Facsimiles 表记录 20 个编号、册次、页数、SHA-256、阅览和 PDF 地址，合计 1,977 页。离线包仅有逐册书目，不附影像或未经校对的自动识别文本。opencode-tianji、yijing-data、najia 的代码许可不能覆盖所有第三方文献，均未打入包。四套计算规则用独立代码实现，适用口径见 references.md。
- 八卦 8 条、六十四卦 64 条、384 爻、用九用六各一、4,096 个含不变的卦变组合。《焦氏易林》4,096 条原文对应 4,095 个不同卦对。卷四艮篇小過重出，两条均标记 duplicate heading，小畜缺题，保留题签，不凭排列补文。33 条日期明确的历史占例摘录仅供回查，保留段落序号和底本链接，不能用来验证预测能力。
- **09 中国古典文学**。从 [chinese-poetry](https://github.com/chinese-poetry/chinese-poetry) 选古典作品与四书，随附 JackeyGao 的 MIT 全文，不取现代译注和纠错目录。唐诗 57,603、宋诗 254,225、宋词 21,050、元曲 10,914、诗经 305、楚辞 65，共 344,162 条底本记录（含 179 条只有标点或缺字符号的记录，阅读层收录有文字的 343,983 条），长篇分段成 344,165 行。全集名称沿用上游，不作校勘完备承诺。以原始路径、序号和 part 定位，正文重复保留异署并标记。另取汉籍库 232 个书目 ID、3,504 个卷文件（3,498 个有正文，6 个仅有元数据），含《史记》《资治通鉴》及注疏。排除来源权利需另核的 CHANT 版本，易经复用 08。保留卷头、底本、异体字和原页标。部分原卷无结构化作者，不猜填。[CC-CEDICT](https://www.mdbg.net/chinese/dictionary?page=cc-cedict) 共 125,709 条，保留 MDBG 发布说明与贡献者，按 CC BY-SA 4.0 分享转换结果。
- **10 地理与旅行**。从[维基媒体转储](https://dumps.wikimedia.org/)读取中英文 Wikivoyage 主命名空间，排除跳转、首页、已识别消歧页和转换后不足 80 字符的页面。英文 35,003 篇，中文 5,318 篇。按修订链接署名，Markdown 分段与地点摘录沿用 [CC BY-SA](https://en.wikivoyage.org/wiki/Wikivoyage:Copyleft)。常用城市另有独立阅读页。转换简化复杂模板，未收录图片，243,700 条地点为模板记录，可能跨语言重叠，不能当成去重景点。实时价格、签证、营业时间、路线需另查。
- [GeoNames](https://download.geonames.org/export/dump/) 按 CC BY 4.0，保留 252 条国家地区、238,236 个城市、51,606 条行政区、423,926 条历史及选定语言别名、418 条时区。地名按 geo_id 关联，坐标用于球面距离。精选 [Wikidata](https://www.wikidata.org/wiki/Wikidata:Licensing) CC0 条目仅泰姬陵、埃菲尔铁塔、长城和圣伯多禄大殿。仅泰姬陵实体含 P757 编号 252，其他行空值不表示未入选。完整名录另查 World Heritage。
- **世界遗产**。以 [UNESCO WHC001](https://data.unesco.org/explore/dataset/whc001/) 2026-12-27 版为准，按 CC BY-SA 4.0 标注来源和转换。编号唯一的文化遗产 991 项、自然遗产 240 项、混合遗产 42 项，共 1,273 项，与[官网英文 XML](https://whc.unesco.org/en/list/xml/) 的 1,273 个编号逐项比对，集合一致。保留中英文名和简介、国家、标准、年份、坐标及官网链接，未含图片。中文名缺 169 项、中文简介缺 172 项、坐标缺 2 项。跨国项目按一个编号统计，混合遗产不重复计入文化类。
- **11 食品营养与生活管理**。按 [USDA CC0](https://fdc.nal.usda.gov/api-guide/) 取 Foundation 498 种食品、SR Legacy 7,793 种、FNDDS 5,432 种，排除采样中间记录。共 1,023,913 条成分和 36,682 条份量。保留原数值和原单位，营养素未匹配时不猜单位。台湾[食品营养成分资料](https://data.gov.tw/dataset/8543)采用國網中心保存的 2020-02-06 CSV 快照，214,755 行，按[政府资料开放授权条款第 1 版](https://data.gov.tw/license)署名。官方现行下载返回 503，使用时注明历史版本。无额外授权的商业食材未纳入。生熟、加工、废弃率和每百克口径按来源分别解释，缺测不补零。

## R4 实测统计

| 编号 | 知识包 | 目录字节数 | 正文页 | Markdown 总数 | 本地表 | 数据行 |
|---|---|---:|---:|---:|---:|---:|
| 01 | Enterprise Management | 46,783,399 | 3,941 | 4,000 | 0 | 0 |
| 02 | Legal & Compliance | 934,980 | 18 | 23 | 1 | 18 |
| 03 | Business Operations | 244,490 | 21 | 25 | 0 | 0 |
| 04 | Retail Intelligence | 45,627,193 | 0 | 6 | 1 | 1,067,371 |
| 05 | Investment Research | 121,495,431 | 10 | 30 | 4 | 367,188 |
| 06 | Global Markets | 59,676,789 | 0 | 15 | 3 | 954,812 |
| 07 | Engineering & Product Development | 6,350,995 | 896 | 930 | 1 | 200 |
| 08 | I Ching & Divination | 8,076,906 | 252 | 292 | 14 | 9,099 |
| 09 | Chinese Literature | 443,599,468 | 5,580 | 5,903 | 7 | 504,093 |
| 10 | Geography & Travel | 445,864,820 | 60 | 101 | 9 | 1,085,373 |
| 11 | Nutrition & Personal Life | 98,226,780 | 0 | 45 | 8 | 1,296,528 |

版本目录共 1,276,881,251 字节。逐文件校验覆盖 11,479 项，包含 packs.json。11,370 份 Markdown 中有 10,778 份正文页。已核对 81,140 个内部链接及 48 张表的 5,284,682 行。正文页按阅读文件计，排除目录、出处、字典说明、资产清单、脚本和动态视图。纯数据集以本地数据表及字段说明验收。建议部署预留 50 GB，模型与备份另计。

## 同时运行 Python 和分析表

从 server 目录操作，在 ardelva.env 配置 ANALYTICAL_TABLES=on。启动器从进程环境读取镜像参数。需要本地 Linux Docker Unix socket、可信的预构建镜像及足够的容器存储。建议使用独立的 rootless Docker 守护进程。分析表继续使用宿主机的只读查询服务。执行 Python 的容器只获得对话明确送入的文件和代码，无宿主卷、Docker socket 或外网连接。

~~~sh
npm run build
docker build -t ardelva-knowledge-stdlib:r2 - < selfhost/Dockerfile.sandbox-stdlib
# 生成保留 SANDBOX 绑定的配置
SANDBOX=on npm run selfhost:prepare
export SELFHOST_SANDBOX_IMAGE=ardelva-knowledge-stdlib:r2
SELFHOST_RUNTIME=miniflare node selfhost/server.mjs
~~~

镜像在启动时解析为本地不可变 ID。没有本地镜像、使用远程 Docker 或在 Wrangler 下开启分析表会拒绝启动。无 Python 需求仍可用 SANDBOX=off 生成配置。标准库镜像涵盖四包脚本与时区数据，未包含 pandas、图表、浏览器或文档转换工具。需要文档、图表与数据分析依赖时，用 docker build -t ardelva-knowledge-full:r3 sandbox 构建完整镜像，并将 SELFHOST_SANDBOX_IMAGE 设为该标签。真实服务的模型及地图等供应商另按组织配置。

每个用户、对话分配独立容器，非特权用户、只读根目录、无 Linux capabilities，限 1 CPU、1 GiB 内存和 128 个进程。完整镜像在 VFS 驱动下需要逐容器复制文件，首次启动单独限时 300 秒，Python 执行时限不变。最多保留 8 个会话，空闲 10 分钟回收，容器最长 1 小时。超时或取消回收本次对话容器，未导出的临时文件随之清空。高并发部署须按镜像、存储驱动和活跃会话测容量。只在信任的独立测试主机运行以下集成测试。

~~~sh
SELFHOST_SANDBOX_IMAGE=ardelva-knowledge-stdlib:r2 npm run test:knowledge
~~~

## 古籍核读副本

下列命令列出 20 册影印本。取得对应使用权限后，管理员可凭记录编号将核验过的 PDF 下载到独立目录，或加 --cache 指向已有文件。影印本继续隔离，不写公共库或离线发布目录。

~~~sh
R=selfhost/knowledge/personal/P08/editions.py
python3 -B "$R" scans
python3 -B "$R" scans --basis "$SCAN_PERMISSION" --out /srv/private/yi-scans
~~~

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

四包逐一验证同版跳过、卸载、按版本恢复，资产 ID 集合、其他包、组织成员与 API 配置不变。以模板创建个人 Markdown 并写入个人 Table，恢复后可读，共享检索不命中个人标记。R2 实测 08、10 从首版升级、回滚再升级，分别恢复 299 和 75 项资产。R3 将 08 从 299 项升级到 309 项，回滚后再升级。两个成员均可逐卷读取正文，恢复为 UTF-16LE、BOM 和 CRLF 后与两份来源逐字节一致。17 个离线源同版复装均跳过。两个普通成员完成全套只读检查。

在 ORG_SINGLE=on、ORG_SERVICE_MODE=managed、ANALYTICAL_TABLES=on 下，本地模型替身驱动实际 Agent，使用 company_search 复算百万行交易，在同一会话通过 company_skill_load 加载四包各一份脚本并确认内容进入上下文。成员另行选择获授权的托管服务。未调用生产模型、地图或实时业务 API。同一单组织托管服务实例还验证了个人记忆写入和跨用户隔离，并在实际定时触发后检查对话回复。

R2 组合联测使用 Python 3.12 标准库镜像与本地模型替身。在同一会话查询 1,067,371 行真实交易、加载并运行四包脚本，验证用九、引文不匹配、东京时区和香蕉泥能量 200.25 kcal，回读个人笔记与表格。自动化另验证聚合值传入共享脚本、用户输出不进入公共检索、会话隔离、路径边界、超时和取消。模型替身只驱动工具调用，未评价真实模型的自主选取与写作质量。

独立隔离测试复用已准备的 NASA 图文样本，以普通成员身份联查 ERPNext 质检、NASA 第五章产品验证与 NIST 梁挠度案例，回读 PDF 原件、核对 LEW 200 行并渲染视图。未在真实客户组织安装 NASA 或 Azure。Azure 的图文发布沿用合成资料测试，实际图文安装需客户权限。
