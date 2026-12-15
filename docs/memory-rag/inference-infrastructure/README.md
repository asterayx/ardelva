# 私有推理基础设施专项

2026-12-15，Asia/Shanghai。任务基线 `demo@bcc8b0f3e84c87ca54738cd35f0c149cfa220fde`；分支 `feature/p6-inference-infrastructure`。后续同步 demo@92df96b5，参考文档/语料未变；交付见 [草稿 PR #115](https://github.com/asterayx/ardelva/pull/115)。

**第一阶段已完成可访问范围的只读审查，缺口已列明；真实模型测试未授权、未执行。P6 不放行。** 用户预计约八小时后闲时，不代表届时自动获得授权；仍须明确通知“可以开始压测”。不修改生产网关、Tunnel、GPU 分配、模型参数，不重启服务，不合入 demo/master。

| 文档 | 内容 |
|---|---|
| [infrastructure-audit](infrastructure-audit.md) | 十项审查覆盖、事实与缺口 |
| [gpu-allocation](gpu-allocation.md) | GPU 分配证据与后续采集 |
| [network-audit](network-audit.md) | VPN/SSH 分层诊断及网络计时边界 |
| [benchmark-plan](benchmark-plan.md) | A–E、负载、计时、准入和停止规则 |
| [benchmark-results](benchmark-results.md) | 既有数据复算与本轮离线验证 |
| [optimization-design](optimization-design.md) | 待实测验证的优化假设 |
| [handoff](handoff.md) | 总负责人交接与决策事项 |

证据标签：**实测**为本次工具观察；**归档复核**为旧数据离线重算；**代码推断**不证明部署；**用户提供**尚待服务器核实；**假设**不得写为性能收益。共享仓库只收录脱敏汇总，不包含私有主机地址、用户名、公钥、GPU UUID、隧道 ID、完整配置/环境变量、业务正文或凭据。

已阅读 gateway-timing、live-tiers、tiers、scale-load、tier-quality、tier-soak-review 六份文档。专项不能替代满规模双域、质量/权限、撤权及连续 24 小时验收。
