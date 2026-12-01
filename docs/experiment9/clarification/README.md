# 将追问与当前合法行动对应

实验9旧记录中，T11曾给出普通移动不支持的斜向。此轮基线 `3671185` 已纠正斜向，但在T11三次均列出上、右、下、左，合成棋位(0,6)实际只能向上或向右。T12三次都询问瞬移坐标，未给出能在这一局核对的坐标示例。

`15905eb` 将这类停止细分为缺移动方向、缺瞬步目标格和缺瞬移目标格。模型确定缺少哪项信息，Harness从已经枚举的合法行动生成追问。方向去重后只显示当前可用项，坐标示例取自同类合法候选。缺少相应牌或没有合法候选时，提示调整目标或继续手动出牌。追问不生成待确认行动，补充目标后重新发起一次分析。

## 相同用例对照

两版均在同一固定数据、同一 `qwen4-max` 配置和相同自动判据下运行。三次重复的原始响应、提示版本、步骤、耗时、Token及任务编号见JSON。旧自动判据检查 `needs_input`、无建议及未改动局面，因此两版都通过。本次另核对新版的结构化原因和棋局可用选项。

| 用例 | 基线，三次实测 | 新版，三次实测 |
| --- | --- | --- |
| T11，缺方向 | 3/3，均列四个方向 | 3/3，均只给上、右，无提议 |
| T12，缺坐标 | 3/3，均要求输入坐标 | 3/3，均给瞬移合法格(0,0)作为格式示例，无提议 |

两组均共6次云端调用，均为每题一步。基线平均1.541秒，实测用量估计0.08112元。新版平均1.743秒，实测用量估计0.07959元。金额按评测脚本的百炼标准单价口径计算。样本只比较了两种追问，不能据此推导整局助手的速度变化。[基线重复](baseline-repeat.json) [新版重复](structured-repeat.json)

原22项在新版全部通过，其中14项真实模型、8项注入故障。没有新增失败或未运行项。真实模型用了48次调用，平均5.378秒，已知用量估计0.92099元。[完整回归](regression.json)

## HTTP验证与边界

隔离开发服务使用同一生产接口和合成T11局面。真实请求返回HTTP 200，显示方向「上、右」，没有待确认建议。随后提交「使用当前3点移动牌向右滑行，只建议这一步。」时，百炼在分析中返回`insufficient_quota`。页面可用的响应为`unavailable`，未生成提议。另用注入模型发送相同的两阶段HTTP请求，第二次返回向右到(3,6)的合法待确认建议。受控测试验证应用链路，调用额度失败保留在真实记录中。[HTTP记录](http-smoke.json) [接口回归测试](../../../tests/agentApi.test.ts)

Codex内置浏览器打开隔离页时连接超时。HTTP和全量自动测试已核对，未取得该版本的浏览器运行截图。302项自动测试和生产构建通过。

## 复现

在仓库中使用可调用`qwen4-max`的本地`.env`，每次运行使用新的输出路径。历史实验9结果独立保留。

```powershell
git worktree add --detach ../tmp/clarification-base 3671185
node --env-file-if-exists=.env scripts/eval-harness.ts --source-root=../tmp/clarification-base --cloud --cases=T11,T12 --repeat=3 --out=../tmp/clarification-base-new.json
node --env-file-if-exists=.env scripts/eval-harness.ts --cloud --cases=T11,T12 --repeat=3 --out=../tmp/clarification-repeat-new.json
node --env-file-if-exists=.env scripts/eval-harness.ts --cloud --out=../tmp/clarification-regression-new.json
node --test --test-reporter=spec tests/agentApi.test.ts tests/agentGoals.test.ts
```
