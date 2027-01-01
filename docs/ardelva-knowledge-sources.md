# Ardelva Knowledge 来源与许可审查

新版请先看[第二阶段 11 包的部署、来源、验收与运行限制](ardelva-knowledge-phase2.md)。下文首版统计仅涉及原 7 个专业包。

审查对象为构建机 UTC 2027-01-01 留存的首版选集。逐源记录见 [editions.json](../server/selfhost/knowledge/editions.json)，含实际获取时间（缓存文件最后写入时间）、原料清单摘要、版本和处置。原料清单以文件名和 SHA-256 的规范 JSON 求摘要，仓库另记提交。SEC 原 ZIP 的 SHA-256 和字节数在各包 Source Index 中。安装核验以独立 [approved.json](../server/selfhost/knowledge/approved.json) 中的完整 manifest SHA-256 为准。

**范围**　reviewed 表示按下列许可选择了具体版本和内容。没有为上游所有第三方材料背书，也没有获得额外商业许可。首次对外分发前应逐项复核例外、数据保护及目标地区要求。本次仅交付本地验收制品。M05、M11 与商业制品隔离，无离线批准摘要。客户有内部使用依据时可[独立获取与安装](ardelva-knowledge-deployment.md#可选的官网直连安装)。外部引用、网页、图标、商标、品牌背书及被链接作品均不授予随包使用权。

| 来源及依据 | 纳入的范围和必须保留的条件 |
| --- | --- |
| M01 [GitLab Handbook](https://handbook.gitlab.com/handbook/) | 按手册页脚 CC BY-SA 4.0 选取 content/handbook 下 4,203 篇。署名 GitLab B.V. 与贡献者，改编部分同许可共享。去除构建头、部分短代码和图像嵌入。14 项草稿、异常、超限或例外被排除，详见 manifest.excluded。未使用站点软件授权推定内容许可。 |
| M02 [37signals](https://github.com/basecamp/manager-playbook/blob/3bca666921c7019440064e4eed88a5dafb7c2c3b/LICENSE) | Playbook 文档仓库 17 篇 Markdown，包括 README。保留 2026 37signals MIT 版权、许可和免责声明。独立于 GitLab。 |
| M03 [各机关原文](../server/selfhost/knowledge/laws.json) | 依据《著作权法》第五条第一项，独立提取官方法律文本和事实字段。未使用第三方整理库、注释、释义或数据库编排。18 份快照，详见下文。 |
| M04 [Frappe 文档仓库](https://github.com/frappe/erpnext_documentation/blob/0d8e02e5508e/README.md) | README 专列 Documentation License 为 CC BY-SA 3.0。保留 Frappe 和贡献者署名，改编文本同许可共享。归档 v13 选取采购、库存、销售、生产、质量和财务等 21 篇，页面操作描述针对 ERPNext 实现，不能直接当作通用制度。无软件、演示账套或图片。 |
| M05 [NASA Rev 2](https://ntrs.nasa.gov/search.jsp?R=20170001761) | **客户按需直连**。官方记录标注 Public Use Permitted。按 [STI 条款](https://www.sti.nasa.gov/disclaimers/) 和[媒体使用指南](https://www.nasa.gov/nasa-brand-center/images-and-media/)注明来源、不暗示背书。另核实第三方图文、姓名肖像及标识。例如图 2.5-1 标注改编自 INCOSE 资料。未批准随产品再分发。 |
| M06 [NIST/SEMATECH](https://www.itl.nist.gov/div898/handbook/) | 仅选 [NIST 使用声明](https://www.nist.gov/copyrights-disclaimers) 下无另行标识的 9 页及 H. S. Lew（NBS）[200 个梁挠度观测](https://www.itl.nist.gov/div898/handbook/datasets/LEW.DAT)。保留机构和作者，不推定整本手册所有合作内容属于公有领域。仅做文本版，导航表拆除，实验数据用动态视图。 |
| M07 [Microsoft Engineering Playbook](https://github.com/microsoft/code-with-engineering-playbook) | 243 篇，保留文档 LICENSE（CC BY 4.0）与样例 LICENSE-CODE（MIT）。不附第三方依赖。 |
| M08 [Google Engineering Practices](https://github.com/google/eng-practices) | 归档版 14 篇，CC BY 3.0 Unported。附原 LICENSE、出处及修改说明。 |
| M09 [The Turing Way](https://github.com/the-turing-way/the-turing-way/blob/main/LICENSE.md) | 477 篇。保留社区及其上游署名，文档 CC BY 4.0、软件 MIT。简化部分 MyST 语法，排除 12 项，无插画包。 |
| M10 [GOV.UK Service Manual](https://www.gov.uk/service-manual) | 八个主题下 158 页正文。保留 Crown copyright 与 [OGL 3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) 声明。排除标志、第三方图像、界面和外链作品。 |
| M11 [Azure Architecture Center](https://learn.microsoft.com/azure/architecture/) | **客户按需直连**。需专项许可或书面授权覆盖图文的获取、转换和内部共享。[Microsoft Learn 通用条款](https://learn.microsoft.com/en-us/legal/termsofuse) 限制复制、修改、网络存放和图形使用。没有确认整组选集统一适用 CC BY 4.0。无依据时仅提供官方链接。 |
| T01 [UCI Online Retail II](https://archive.ics.uci.edu/dataset/502/online+retail+ii) | 数据页 CC BY 4.0。Chen, D. (2012), [DOI](https://doi.org/10.24432/C5CG6D)。保留全量工作簿、原序及原始字段，标明派生额。客户编号仅用于交易分析，勿尝试识别个人。 |
| T02 [SEC 财务报表](https://www.sec.gov/data-research/sec-markets-data/financial-statement-data-sets) | [SEC 对政府及 EDGAR 公开申报内容复用的说明](https://www.sec.gov/about/webmaster-frequently-asked-questions#reuse)。取数值事实、展示分类、来源标识及 EDGAR Companyfacts 增补。无年报正文和第三方作品。 |
| T03 [SEC 报表与附注](https://www.sec.gov/data-research/sec-markets-data/financial-statement-notes-data-sets) | 同一复用依据，独立核对 sub、num、dim 数值与维度。排除叙述性附注、图表、第三方报告和整份申报文件。两包均遵守 [SEC 自动访问要求](https://www.sec.gov/edgar/sec-api-documentation)。 |
| T04 [World Development Indicators](https://datacatalog.worldbank.org/search/dataset/0037712/world-development-indicators) | 按 [World Bank 数据集条款](https://www.worldbank.org/en/about/legal/terms-of-use-for-datasets) 逐指标筛选 WDISeries 的 Annual 且 License Type 恰为 CC BY-4.0。保留原数据提供者、定义、链接、单位线索和修改说明。无授权或许可不同的指标不纳入。 |

## 质量与口径

- 所有包保留 README、SOURCES、LICENSE、ATTRIBUTION、manifest.yaml、任务和适用的数据字典。再分发时保留上述文件及正文页脚。CC BY 与 BY-SA 要求署名、链接、注明修改。BY-SA 改编部分分别沿用指定版本，不能以商业合同另加限制。软件版权与数据库权利单独核对。新版本不继承旧版本的批准。例外扫描和抽查不能替代逐件第三方权利核验。
- M03 覆盖公司、民事、劳动、社保、税收、会计、知识产权、竞争、贸易、海关、网络、数据、个人信息、仲裁与诉讼。按条文起始标记核对 18 部首尾和数量，包括民法典 1,260 条、公司法 266 条。2012 年民事诉讼法明确标历史。仅社会保险法、企业所得税法和增值税法转录税务机关页面“全文有效”。其余不推断。未核验文号、公布、施行或失效日期留空。authority 记录制定或本次修订机关。未覆盖完整沿革、司法解释与全部行政法规。使用前按[国家法律法规数据库](https://flk.npc.gov.cn/)复核。
- T01 金额按 GBP 四位小数计算，保留源 XML 价格和时间串。含冲销、退货、重复和缺失值，不代表利润。行号仅在给定版本中有意义。
- SEC 覆盖 NVDA、AMD、AVGO、MRVL、ANET、CSCO、DELL、SMCI、MSFT、ORCL。选取 2021Q1 至 2026Q3 的 23 份报表包，2021Q1 至 2025Q3 和 2025-10 至 2026-11 的 33 份附注包，以及十个 Companyfacts 响应。按 10-K、10-Q 和 /A 选取 2021–2026 财年。批量数据按受理期发布，早期季度和最新附注可能缺失。T02 仅对批量数据未见的 accession 补入 Companyfacts。非整套历史季度全覆盖。
- 相同 accession 优先使用 Companyfacts 的 FY/FP，原 DERA 标签保留在 deraFY、deraPeriod。两源财年不一致的报表事实有 6,963 行，附注 18,236 行。DERA 可能把报告期日期规范到月末。比较时固定申报编号、会计期、时长、单位、维度和标签。/A、prevrpt 分别记录修订和先前报告标志，不据此推断重述。分部视图按 Segment 字样筛选，需核实各公司的维度。不得累加同一申报的比较期、附注和报表。
- WDI 选取 2000–2025 年，266 个代码含地区、收入组及未分类，138 项指标，保留缺失观测。汇总前限定 groupType=economy。raw 保存原值，value 四位小数，正好一半时向偶数舍入。单位字段为空时显示指标原名，使用前核对定义和来源。包时间表示获取时间，不等于每条观测的更新时间。
- Markdown 保留原文，部分相对链接转换成双链。13 个可安装包中的附件、远程图、复杂嵌入、短代码、数学公式和跨站引用未做到离线等效。部分目录索引或被排除的目标可能需要访问原链接。不得依赖未核实的图表含义。

## M05 完整图文版

以 [NASA Science 原版手册](https://science.nasa.gov/wp-content/uploads/2023/04/nasa_systems_engineering_handbook_0.pdf) 为版面与页码依据。保留原始 PDF 的封面、全部 297 页、公式、照片与书签。前置信息、前言及致谢提取自 PDF。正文与附录来自 NASA 官网的七篇文章，并补入 [References Cited](https://www.nasa.gov/general/references-sited/) 和 [Bibliography](https://www.nasa.gov/general/bibliography/)。网页正文保留英文，章节 5 和 6 根据 PDF 补上缺少的节标题。两版并非逐字相同，例如附录 I 的网页标题与印刷本有差异，正式引用以原版为准。

打开版本目录的 Guide.md。Text 下的 Markdown 使用相对路径，移动时须一并保留 Assets、handbook.pdf 与 images.json。图表索引按 PDF 印刷页列出 46 幅图、22 张表。共 75 处本地图片，其中 74 份取自 NASA 图片文件，表 6.6-1 第一部分的旧站地址失效，使用同版 PDF 第 166 页（印刷页 156）整页渲染。表 4.2-1 和 4.2-2 共用一张图，部分长表分多张。表格保留原排版图片，未转换为分析表。外部文献仍需联网打开。图片出处、替代来源、原始 alt 和图表编号见 images.json。

构建时锁定 PDF 摘要，核对全部图表编号和图片文件名。缺图、未知图或 PDF 版本变化会中止构建。第四章引用的外部教材、附录定义、照片和图表等仍需核实权利。

## M11 企业架构图文选集

按[地址清单](../server/selfhost/knowledge/acquire.py)选择 11 篇 Architecture Center 文章和 2 篇 Well-Architected Framework 文章。包括熔断、重试、缓存、CQRS、事件溯源、微服务、自愈、伸缩、后台作业、混合网络、企业聊天架构、数据分区及灾难恢复。原 ai-overview 链接已换为 [Foundry 参考架构](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/architecture/baseline-microsoft-foundry-chat)。数据分区转用当前[规范地址](https://learn.microsoft.com/en-us/azure/well-architected/design-guides/partition-data)。

MicrosoftDocs/architecture-center 的公开 LICENSE 请求返回 404。Learn 的 Markdown 导出中部分带链接图片被转义，转换程序使用官方 HTML 正文、原作者和更新时间等可用元数据，保留原文链接并从官方域名获取正文图示。排除界面和装饰性图标。页面规范地址变化、正文缺失、图片来源超出范围、图示下载失败或 SVG 检测到脚本等情况会中止。核对每篇文章及图片的权利范围，若专项许可明确为 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，保留相应署名、许可链接及改动说明。没有适用许可时可以查阅 M07、M08 的通用工程实践。
