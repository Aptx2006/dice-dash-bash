# 指定牌型、方向和格子的行动筛选

上一轮图一实战中，持有瞬移牌时同一局面有86个候选。明确要求右移仍触发3次行动列表查询，最终用7步。沿这条路径增加了[4个固定局面](../../../evaluation/tactical-filter-cases.ts)，分别检验混合手牌里的右移、图三指定远端瞬移、罗素制动和缺少方向时的追问。使用真实 `qwen4-max` 和相同输入、判据、知识库、生成配置和运行预算。该组作为实验9后的继续开发记录。实验9既有22项与前两轮的原始文件保留在原位置。

## 复现与改动

1. 基线 `62bba84`。图三 F02 有108个合法候选，指定格 `(1,10)` 在排序靠后的页。模型尝试过一次尚未列出的编号，收到 `UNLISTED_ACTION` 后继续查询多页，最终用完8步。保留失败与原始Trace。 [基线](before.json)
2. `76accf4` 加入牌型 `kind`、移动方向 `dir`、选格坐标 `target` 和引擎结算坐标 `to`。筛选先于分页，只有匹配候选进入选取和检查。F01 与 F03 都从3次列表查询减为1次。F02 模型找到正确筛选参数，却在工具请求里附带 `reason`，连续触发格式拒绝。 [筛选初版](after.json)
3. `cd673ec` 在 `tactics-v2.4` 中补齐完整请求示例，纠错响应列出允许的字段。该版浏览器烟测能从一次字段拒绝中恢复，但 F02 三次固定重复中只通过一次。 [提示修订](release.json) [提示修订重复](release-stability.json)
4. `fd1ed1e` 在 Harness 中处理这类工具响应。仅接受并移除不超过180字的附加说明，其余增加字段仍拒绝。工具名称、参数、实际列出的候选、规则来源和玩家确认继续通过原有检查。下一步模型收到已校验的请求及工具结果。 [最终版](normalized.json)

`target`与`to`分别表示选中的格和结算后的格。例如瞬移选中毒气格，程序仍展示回到出生点的结果。要求实际停在该毒气格时，结算筛选返回空表。测试也验证了越界筛选、非法字段、分页、未查询候选及分析前后快照一致。

## 固定用例表现

| 用例 | 基线 | 最终版 |
| --- | --- | --- |
| F01 有瞬移但只用移动牌向右 | 合法建议，6步，3次列表查询 | 合法建议，4步，1次列表查询 |
| F02 瞬移到指定远端格 | 8步用完预算，未生成建议，16.20秒 | 4步，1次列表查询，6.94秒，建议到(1,10) |
| F03 罗素向右第2步制动 | 合法建议，6步，3次列表查询 | 合法建议，4步，1次列表查询 |
| F04 缺少上次指定方向 | 正确追问，示例是前、后、左、右及具体坐标 | 正确追问，仅列上、右、下、左 |

4个固定用例通过数从3/4变为4/4，模型调用总数从21变为13，平均耗时从12.409秒变为5.868秒。计算平均耗时时保留失败样例。单次跑分只代表这些输入和当次服务状态。F02最终版另外独立执行3次，每次4步并建议同一格，耗时7.410、7.325、7.253秒。原始结果也保留之前的失败样例和字段反馈。 [关键用例复跑](normalized-stability.json)

最终运行版本 `fd1ed1e` 在原实验9题集上通过22/22，14个云端样例均通过，含所有已执行云端样例的平均耗时为5.621秒。8个注入样例继续验证输入、超时、取消、响应恢复、真实编号检索及引用校验。初版和提示修订也各保存一次原题集结果。全套自动测试297项通过，生产构建通过，仍有595.52 kB对局分块提示。 [最终原题集回归](normalized-legacy-regression.json) [初版原题集回归](legacy-regression.json) [提示修订原题集回归](release-legacy-regression.json)

## 内置浏览器实测

在 Codex 内置浏览器使用 `http://127.0.0.1:5173/tests/browser/tactics.html` 的独立棋局。手牌为移动、瞬移和结束。输入“我只想用瞬移去(1,9)，请保留这个落点。”最终版真实任务 `a467164a-2bef-40db-a729-b01569ab16d3` 用4步、6.721秒、6355 Token 返回建议。轨迹显示第一步整理了工具请求，`list_actions`只返回1个候选，随后检查落点并查到 `tool.teleport`。确认后公开日志记录一次瞬移到 `(1,9)`，手牌保留移动和结束。检查了确认前和结算后的画面。测试棋局不保存，正常首页仍显示原练习。

## 执行命令

```powershell
git worktree add --detach ../tmp/tactical-filters-baseline 62bba84
node --env-file-if-exists=.env scripts/eval-harness.ts --suite=action-filters --source-root=../tmp/tactical-filters-baseline --cloud --out=../tmp/tactical-filters-before-new.json
node --env-file-if-exists=.env scripts/eval-harness.ts --suite=action-filters --cloud --out=../tmp/tactical-filters-after-new.json
node --env-file-if-exists=.env scripts/eval-harness.ts --suite=action-filters --cases=F02 --repeat=3 --cloud --out=../tmp/tactical-filters-stability-new.json
node --env-file-if-exists=.env scripts/eval-harness.ts --cloud --out=../tmp/tactical-filters-legacy-new.json
node --test tests/tacticalFilters.test.ts
```

对于关键结果需要复查时，在 `--source-root` 指向 `fd1ed1e` 的工作树。输出位置使用空闲的新文件名。省略 `--cloud` 可检查夹具和故障注入，不花费云端额度。运行结果逐条保存模型回复、上下文、工具输入和输出。每次分析独立构造快照并使用自己的候选缓存。
