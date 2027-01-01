"""Admin-maintained company skill notes and sandbox companions."""

from pathlib import Path

CONFIG = {
    "P11": """diary|饮食记录|每日饮食记录|Foods|先辨认食品版本、生熟和可食重量，列出候选让用户确认。记录时间、食材编号和估计误差。
daily|每日营养分析|营养摄入统计|Food Composition|拿到每种食材的可食克重，按同一营养项和单位计算，标出不完整小计及缺测食品。
recipe|食谱设计|每周食谱|Food Portions|询问份数、过敏和烹调方式。用份量表核对克数，区分生重和熟重，列每份用量。
week|每周膳食规划|每周食谱|Foods|按天列餐次、份数、替换、备菜时间。核对重复食材和库存，单列待确认的限制。
compare|食材营养比较|营养摄入统计|Chinese Food Composition|只在相同可食重量、状态、项目及单位下比较。列原始数值、差额、快照日期和无法比较的项目。
shopping|家庭采购清单|家庭采购清单|Food Portions|按相同采购单位合计食谱需求，扣除可用库存后向上取整到包装数，先核对保质期。
cost|膳食成本分析|家庭食品库存|Foods|按用户给定单价及计价单位逐项相乘，按币种小计。区分整包采购与实际消耗成本。
report|个人生活周报|个人生活周报|Food Composition|仅汇总用户授权的日期和记录，列饮食及运动覆盖天数、缺测和下周可执行调整。""",
    "P08": """zhouyi|周易经传占|占筮记录|Lines|使用 zhouyi 模式，按自下而上六个爻值核算。分别引用本卦、动爻、之卦，乾坤全变另列用九用六。
najia|纳甲六爻|占筮记录|Najia|用 najia 模式输出本卦六爻干支、五行六亲、八宫世应。指定日干支时列旬空，不拿公历零点替代节气定月。
meihua|梅花易数|占筮记录|Trigrams|用 meihua 模式，输入两个正整数，先天数上、下卦与和数动爻。分列体用互卦，不引纳甲规则。
yilin|焦氏易林|占筮记录|Forest|用 yilin 模式取得本卦、之卦序号，查配对原文及卷次。无可核验条目时停止引文，禁止补造。""",
    "P09": """poetry|古诗词检索与赏析|古典阅读札记|Poems|按原字句和作者筛选作品。先抄录题名、出处、行次和原句，再分析意象和语境。
allusion|典故考证|古典阅读札记|Classical Works Index|从关键词查原书与后世用例，列出直接证据和转引，未核实最早用例时避免断言首出。
read|古文阅读|古典阅读札记|Dictionary|先展示原句和卷次，再分句释义。辞典的现代释义只作候选，列出歧义和异文。
comment|历代注疏比较|古典阅读札记|Classical Works Index|锁定同一经文，按版本逐条对照注家原话、训诂差异和未证推论，资料不足时列缺项。
name|品牌及个人命名|命名候选|Poems|先确认用途和避讳。按真实诗句生成候选，逐字查 Dictionary 繁简、拼音和歧义，列负面联想及出处。商标需实时另查。
meter|诗词格律检查|古典阅读札记|Poems|脚本按句数和字数复核形式。仅在提供平仄和对照谱式时比较，不从现代拼音猜测古音或韵部。
study|古典文献研究|古典阅读札记|Classical Works Index|标出卷次、底本与修订，按原字核查引文。区分校勘疑问、传本差异和个人解释。""",
    "P10": """plan|旅行规划|旅行计划|Cities|询问出发地、日期和偏好，核实同名城市和跨日时差。给出路线及替代方案和行李清单。
culture|城市文化导览|每日行程|Places of Interest|筛选同城景点，按区域编排半日步行路线，区分原文介绍、建议和预约事项。
heritage|历史文化主题旅行|旅行计划|World Heritage|核对 UNESCO 编号、标准、入选年份和跨国组成，引用官方链接。按年代或主题串联地点，区分历史事件与入选时间。
drive|自驾旅行规划|每日行程|Cities|按经纬度计算大圆距离，仅作下限参考。用可用地图服务核对道路、行车时间、停车及通行限制。
business|商务出差规划|旅行计划|Time Zones|按日期和 IANA 时区换算会面时间，保留转场及延误缓冲，按用户偏好核对证件和报销。
budget|旅行预算|旅行预算表|Countries|按用户报价、数量和币种汇总，分列固定和个人费用。汇率注明日期，未核对时不合并不同币种。
journal|旅行日记|旅行日记|Geographic Names|用地名和别名核对行程，区分亲历、资料和推测。未经许可不记精确住址及同行者身份。""",
}
TEMPLATES = {
    "每日饮食记录": "日期 餐次 食品ID 状态 可食克重 来源 备注",
    "营养摄入统计": "日期 食品ID 营养项 单位 每100克 可食克重 小计 缺测",
    "每周食谱": "日期 餐次 菜名 食材 份数 用量 备菜",
    "家庭采购清单": "食材 单位 需要量 可用库存 待购量 单价 币种",
    "家庭食品库存": "食材 批次 单位 数量 到期日 单价 币种",
    "个人生活周报": "周次 记录天数 饮食 运动 支出 回顾 下周目标",
    "占筮记录": "日期 问题 流派 自下而上输入 本卦 动爻 之卦 文献 个人反思",
    "古典阅读札记": "篇目 作者 朝代 版本 卷次 原文 释读 存疑",
    "命名候选": "用途 候选 读音 释义 出处 原句 歧义 待核实",
    "旅行计划": "日期 城市 交通 住宿 预约 来源 实时核查时间",
    "每日行程": "当地时间 时区 地点 交通 预留时间 备选",
    "旅行预算表": "项目 数量 单价 币种 小计 报价日期",
    "旅行日记": "日期 地点 亲历 文化背景 引用 感想",
    "行李清单": "物品 数量 用途 已备 备注",
}
SAFETY = {
    "P11": "只做生活记录。缺值不得当零，疾病、药物或特殊医疗饮食请交由专业人员判断。",
    "P10": "静态指南不能确认现价、开放、交通、道路或签证。通过已获组织授权的地图、搜索或官方 API 实时核实，标记时间和链接，无法核实时列为待查。",
    "P08": "传统文献解读没有科学预测保证。分别说明原文、算法、流派与个人解释，不给出医疗、投资或人身安全决策。",
    "P09": "保留繁体、异体字与底本。逐字复核引文，不虚构来源。现代释读和原文分开。",
}


def companions(pkg):
    folder = Path(__file__).parent / pkg.id
    run = (folder / "run.py").read_text()
    guide = (folder / "guide.md").read_text()
    names = set()
    catalog = []
    tables = {t["name"] for t in pkg.tables}
    for line in CONFIG[pkg.id].splitlines():
        slug, name, template, table, task = line.split("|")
        if table not in tables:
            raise ValueError(table)
        names.add(template)
        root = "Skills/" + pkg.id.lower() + "-" + slug + "/"
        catalog.append(f"- [[{root}SKILL.md|{name}]] · {table}")
        pkg.note(
            root + "SKILL.md",
            f"""---
name: {name}
description: {task}
---

# {name}

1. 经 company_search 查询组织资料，从 `{pkg.prefix}{table}` 开始。记录来源、版本、查询条件和行标识。查不到时说明缺口，不能补造。
2. {task}
3. 读取同目录 references.md。需要计算时按其中的输入格式在沙盒运行 scripts/run.py，校验单位、顺序及结果。沙盒不可用时说明条件并保留待算输入，禁止猜数。
4. 首次记录时读取 template.md，通过现有个人笔记写入工具在个人库创建「{template}」的个人副本。已有记录先读再按版本追加。用户未授权保存的敏感信息只在当次会话处理。禁止向组织公共库写入问题、个人偏好、记录或结果。不得把原始私人记录作为公共检索条件。

{SAFETY[pkg.id]}""",
        )
        pkg.note(root + "scripts/run.py", run)
        pkg.note(root + "references.md", guide)
        pkg.note(root + "template.md", template_text(template))
    if pkg.id == "P10":
        names.add("行李清单")
    for name in sorted(names):
        pkg.note("Templates/" + pkg.id + "/" + name + ".md", template_text(name))
    pkg.note(
        "Skills and Templates.md",
        "\n".join(
            [
                "# 企业共享技能",
                *catalog,
                "",
                "## 仅在个人库填写",
                *[f"- [[Templates/{pkg.id}/{name}.md|{name}]]" for name in sorted(names)],
            ]
        ),
    )


def template_text(name):
    fields = TEMPLATES[name].split()
    return (
        "# "
        + name
        + "\n\n请将模板复制到个人库后填写。空白表示未知。\n\n| "
        + " | ".join(fields)
        + " |\n|"
        + " --- |" * len(fields)
        + "\n|"
        + "   |" * len(fields)
    )
