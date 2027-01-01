# 计算口径

用 python3 scripts/run.py 从标准输入读取 JSON。先核实状态、营养项和单位，每个食品每项只选一种测定方法。grams 默认可食重量，只有输入毛重时才填废弃百分率。份量先查 Food Portions 的整份克数。缺测传 null，missingRows 从 0 起，knownSubtotal 不能代替 total。

```json
{"mode":"nutrients","rows":[{"item":"蛋白质","unit":"g","per100":"12.6","grams":"50"}]}
{"mode":"cost","rows":[{"quantity":2,"price":"3.50","currency":"CNY"}]}
{"mode":"shopping","rows":[{"item":"米","unit":"g","quantity":300}],"stock":{"米/g":120}}
```

以上为输入格式示例。营养值和价格须取自已核对的记录。按天、每份和每周分别汇总，保留实际覆盖范围。
