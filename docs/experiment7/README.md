# 实验7：一步战术助手原型与固定评测

本实验只以玩家的一步战术助手为核心能力。规则教练提供知识支持，自动云端对手属于另一条控制链，不混入本评测。

## 版本

| 版本 | Commit | 变化 |
| --- | --- | --- |
| 初版复现 | d75dfc117055d4a2b72287539e21b91f886a1896 | 已有只读工具、候选推演、来源检查与玩家确认。 |
| 修订中间版 | 7c37955cc972f83474829cdb882425f9cad51cef | 引入 needs_input / unsupported，集中Prompt与预算，增加固定评测。 |
| 最终修订版 | 75214779f0a117ea06fdeff3a09896227b93d2d9 | 澄清合法制动等移动范围，修复T09误拒；改进中等高度视口的审阅面板。 |

所有真实评测均在2026-11-24使用对应提交的源码导出目录运行，没有将旧提交日期当作本次评测时间。导出目录不含`.git`，原始记录中的gitCommit为null；`provenance.json`将实际执行字节与上述Commit逐一核对，处理Windows CRLF/LF差异。

## 开发阶段

已有战术助手于10月27日形成可运行闭环，10月28日加入缓存和联机适配。项目作者说明11月上旬调整整体配色与布局，中旬继续修改；这些界面调整未逐项留下独立Commit和量化记录，不将其编成不存在的功能清单或旧评测。11月24日补齐统一评测、明确目标边界、发现并修正制动误拒，完成原型演示与总体人工审阅。

## 复现

需要Node.js22.18或更新版本及本地可用模型配置；真实密钥不得提交。默认模型qwen3.8-flash，temperature=0，max_tokens=600，百炼关闭thinking。

```powershell
node scripts/eval-tactics.ts --label=rules-new
node scripts/eval-tactics.ts --cloud --label=new-run
node scripts/review-tactics.ts
```

两版本比较时以`git archive`分别导出上述Commit，再使用同一份评测脚本、相同模型配置和`--source-root=<导出目录>`执行。`--out=<新文件>`指定结果位置，`--resume`只允许续跑同一输入/源码/配置，默认拒绝覆盖历史结果。每次`--cloud`都会发起真实请求，生成的JSON只含固定合成棋局，不执行玩家动作，不读取浏览器存档。

`npm run dev:all`后进入`/tests/browser/tactics.html`，可在隔离局面中实际操作战术助手。`docs/experiment7/viewer.html`展示已保存结果，`validation.html`展示原始日志；二者均只读，不是再次执行模型或重绘终端。

## 结果和证据

- `evaluation/tactical-cases.ts`：14个固定输入及预设判据。
- `results/v1.json`、`v2.json`、`final.json`：三个版本的真实模型调用、工具轨迹和结果；原始数据保持不变。
- `comparison.json`、`comparison-review.md`：相同判据的比较与人工审阅材料。
- `author-review-confirmation.json`：作者实际确认总体评价，不编造单题分数。
- `provenance.json`：17项实际字节和提交内容核验，以及最终184项测试与构建依据。
- `validation/`：最终提交源码的原始测试和构建日志。
- `browser-smoke.md`：浏览器操作与截图范围，截图仅保留课程工作区本地。

规则基线7/14、初版10/14、中间版13/14、最终14/14。初版65次调用中1次用量未知，已知73626Token，估算0.062583元；最终59次、95498Token，估算0.079630元。费用按2026-11-24查询的百炼北京标准价计算，非账单，未包含免费额度或缓存优惠。初版中位时延3493.172ms，最终3562.591ms，不能据此宣称全面提速或省Token。

每题每版本只采样一次，边界句较明确，作者参与开发与审阅，未进行独立盲测。结果证明本固定集的一步符合性、合法性与边界处理，不证明全局最优、跨模型稳定性或整局胜率提升。
