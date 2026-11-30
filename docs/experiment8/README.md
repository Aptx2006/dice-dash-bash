# 实验8：AI能力与软件系统集成证据

本目录保存软件集成验收资料，不把开发操控、注入依赖和真实同学试用混为一谈。游戏实现版本为24288559f3cb23caabe7a57d8b499d73cc7d2528，与4e1fe28的游戏、服务、测试、知识和依赖代码相同。

## 当前配置

模型qwen4-max；战术Prompt tactics-v2.2；教练提示v3；知识game-v8共24条。模型连接与密钥保留本地环境，未进入本目录。

## 验证资料

- validation/integration-current.txt：2026-11-30本次54项专项原始结果，其中I01—I11跨真实HTTP、Harness、工具、检索、规则与权威命令；仅模型明确注入，不评价云端质量。
- validation/normal-cloud-ui.txt：正常房间596448实际qwen4-max任务的界面轨迹。任务3f358907-0f1b-42be-a934-cec62995bfda，5步、7539毫秒、8253 Token。本人确认后从(0,9)至(4,9)，双击仅一条公开记录。
- verification.json：配置、验证范围、结果、健康状态与未完成项。
- two-week-comparison.json：11月16—30日窗口中真实Commit、文件摘要和实现核对；当前回看旧版本，不伪造旧日运行。
- browser-smoke.md：本次实际浏览器步骤与本地图号。
- requirements.md：实验要求到证据的对应关系。
- trial-guide.md：给真实同学的正常运行说明与反馈字段。没有用自动化替代同学填写。
- trial-record.md、classmate-trial.json、classmate-trial-34.json：作者确认的11月19日同学33早期反馈，以及11月30日同学34在固定当前配置下的独立核心流程与改进后提示体验；不生成主观评分。
- validation.html：只读显示上述资料和既有292项全量日志，打开不会重新执行测试或模型。

截图和图表只保存课程工作区实验8-截图，本目录不上传图片。Markdown报告和PDF位于课程工作区，报告中3.1—3.5分别对应模板2.1—2.5。

## 复现

```powershell
node --test --test-reporter=spec tests/tacticalIntegration.test.ts tests/tacticalSession.test.ts tests/tacticalConfirmation.test.ts tests/agentGoals.test.ts tests/commandDelivery.test.ts tests/roomPersistence.test.ts
node scripts/record-experiment8.ts
```

测试使用隔离端口与临时存储，不调用云端或访问玩家数据库。记录脚本只读核对Git与已有日志，读取本机健康接口，写入本目录元数据，不读取凭据。正常云端验收从游戏首页进入房间，不能把注入模型的结果充当真实调用。

两次同学试用均依照作者确认并转述记录；33早期准确配置未记录，34当前配置下独立完成核心流程。主观困惑、建议与评分不擅自补造，同学试用不计入54/292项自动检查数量，开发异常复测和同学正常使用分开说明。
