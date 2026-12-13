// Bilingual scripted fixtures. Search materials are explicitly fictional.
const demoScripts = {
  "meeting": {
    "recording": [
      "林夏：知识助手先做项目决策卡，周三前我完成产品概念和原型。陈宇：我周五前验证资料权限和来源回链。主持人：第一版复用现有项目页和纪要，验证后再扩大试点。",
      "Lin: Start the knowledge assistant with a project decision card. I will finish the concept and prototype by Wednesday. Chen: I will verify source permissions and traceability by Friday. Chair: Reuse project pages and minutes in version one, then evaluate before expanding."
    ],
    "sampleNotes": [
      "MVP 只服务项目负责人；首版不做自动跨项目合并。",
      "The MVP serves project leads only; no automatic cross-project merging in version one."
    ],
    "tasks": [
      [
        "林夏：完成产品概念与原型 📅 2026-12-16",
        "Lin: Finish product concept and prototype 📅 2026-12-16"
      ],
      [
        "陈宇：验证资料权限与来源回链 📅 2026-12-18",
        "Chen: Verify source permissions and traceability 📅 2026-12-18"
      ]
    ],
    "discussion": [
      "复用现有项目页、会议纪要和待办，先验证权限与依据追溯，再决定是否扩大试点。",
      "Reuse project pages, meeting notes and todos. Validate permissions and source traceability before expanding the pilot."
    ],
    "conclusion": [
      "以项目决策卡作为知识助手的首个试点，按下列分工交付。",
      "Use a project decision card as the first knowledge-assistant pilot, with the following assignments."
    ]
  },
  "research": {
    "recording": [
      "刚想到，每次开项目会都要重新解释为什么这样决定。能不能做一张项目决策卡，把会议结论、原始依据和下一步任务放在一起？先看看市场已有做法，再查我们已有能力，帮我形成一个能试起来的产品构想。",
      "An idea: every project meeting repeats why we made a decision. Could a project decision card bring together meeting decisions, original evidence and next tasks? Check the market first, then our existing capabilities, and help shape a product concept we can pilot."
    ],
    "external": {
      "title": [
        "外部搜索 · 市场线索",
        "External search · Market signals"
      ],
      "query": [
        "项目决策记录、会议 AI 助手、知识管理、decision log",
        "project decision records, meeting AI assistants, knowledge management, decision logs"
      ],
      "answer": [
        "示例市场素材分为三类：会议工具侧重转写与总结，知识库侧重资料沉淀，项目工具侧重任务推进。可验证的产品机会是把“结论—依据—后续行动”贯穿起来，而不是再做一个记录入口。",
        "The sample market material covers three categories: meeting tools for transcripts and summaries, knowledge bases for retained information, and project tools for execution. A product opportunity to validate is linking decisions, evidence and follow-up instead of adding another capture tool."
      ],
      "sources": [
        [
          "市场观察 A · 会议工具（示例）",
          "Market observation A · Meeting tools (sample)"
        ],
        [
          "侧重转写、摘要和行动项；跨会议的决策依据仍需检验。",
          "Focus: transcripts, summaries and action items. Cross-meeting decision traceability needs validation."
        ],
        [
          "市场观察 B · 知识与项目工具（示例）",
          "Market observation B · Knowledge and project tools (sample)"
        ],
        [
          "资料与任务分别管理；本例不代表真实竞品调查或市场份额。",
          "Documents and tasks are managed separately. This is not real competitor research or market-share data."
        ]
      ]
    },
    "internal": {
      "title": [
        "内部搜索 · 企业知识库",
        "Internal search · Company knowledge"
      ],
      "answer": [
        "找到项目模板、会议模块说明和客户反馈：我们已有项目页、纪要、待办和权限体系；客户反馈是“找得到纪要，找不到为什么这样决定”。可复用现有能力，补上决策摘要与原文关联。",
        "Found project templates, meeting documentation and customer feedback. Project pages, minutes, todos and permissions already exist. Feedback says: “We can find the minutes, but not why we decided.” Reuse these capabilities and add decision summaries linked to sources."
      ],
      "sources": [
        [
          "项目模板与会议模块说明（示例）",
          "Project templates and meeting documentation (sample)"
        ],
        [
          "已有项目页、纪要、待办与权限体系；研发两人，先做小范围试点。",
          "Project pages, minutes, todos and permissions exist; two engineers are available, so start with a limited pilot."
        ],
        [
          "客户反馈记录（示例）",
          "Customer feedback (sample)"
        ],
        [
          "“找得到纪要，找不到为什么这样决定。”需进一步访谈验证。",
          "“We can find the minutes, but not why we decided.” Further interviews are needed."
        ]
      ]
    },
    "sections": [
      [
        [
          "产品概念",
          "Product concept"
        ],
        [
          "面向项目负责人的“项目决策卡”：把会议结论、原始依据和下一步任务聚合到项目页，减少重复解释，让每个结论能回到原文。",
          "A project decision card for project leads: bring decisions, source evidence and next tasks onto the project page to reduce repeated explanations and keep conclusions traceable."
        ]
      ],
      [
        [
          "市场现状",
          "Market landscape"
        ],
        [
          "示例资料中，会议工具、知识库和项目工具分别处理记录、沉淀和执行。机会假设是贯通决策依据与行动；需求强度和竞品覆盖尚需真实调研验证。",
          "The sample material separates capture, knowledge retention and execution across meeting, knowledge and project tools. The opportunity hypothesis is to connect decision evidence to action; demand and competitor coverage require real research."
        ]
      ],
      [
        [
          "MVP计划",
          "MVP plan"
        ],
        [
          "复用已有项目页、纪要、待办和权限。第一版仅展示关键决策、原文链接与未完成任务，摘要先人工确认；不做自动跨项目合并。用一个项目验证能否快速找回决策依据。",
          "Reuse project pages, minutes, todos and permissions. Version one shows key decisions, source links and open tasks, with human confirmation of summaries. No automatic cross-project merging. Test whether one project can recover decision evidence quickly."
        ]
      ],
      [
        [
          "任务分解",
          "Task breakdown"
        ],
        [
          "林夏：访谈项目负责人，整理产品概念与交互原型。陈宇：验证来源回链、权限过滤与摘要更新。项目组：用真实会议回放验收，记录缺失依据与过期结论，再决定上线范围。",
          "Lin: Interview project leads and prepare the concept and prototype. Chen: Validate source links, permission filtering and summary updates. Team: Review real meeting cases, track missing evidence and stale conclusions, then decide rollout scope."
        ]
      ]
    ]
  }
};
