# 通信台架离线更新台账

试制班组可以核查一份合成配置的签名、为台架排定小范围试启、复核现场回证，再决定是否扩面。材料均为无实际用途的合成字节和摘要。所有命令在受信工作站执行，名册里的操作人代号由工作站管理，数据库与独立归档由本地账号权限保护。台账只记录合成台架的办理决定，不连接或控制设备。

## 运行

使用 Node.js 22.23.4，项目只使用 Node 自带的 SQLite 与密码组件。

    node cli/bench.mjs --help
    npm run acceptance
    npm run scenario
    npm test
    npm run build

命令指定本地 SQLite 文件。数据文件是 UTF-8 JSON，文件参数用一个短横线时从标准输入读取。时间应使用包含毫秒的 UTC 文本。成功返回 JSON 到标准输出。拒绝办理时在标准错误输出 JSON，并用退出码 1。独立检查发现状态异常时用退出码 2。

## 从收录到扩面

1. 管理员用 init 建立名册，包括台架族安全阈值、班组并行上限与人员职责。用 register-key 登记签名用途、台架族、公钥和有效窗口。供应、检验和台架签名采用独立凭据。现场管理员用 enroll-station 登记台架。
2. 管理员用 accept-release 同时提交供应方签名清单和另一把密钥签过的独立检验证。清单列出每个条目的名称、字节数和摘要。证据签名使用规范 JSON，并绑定文档用途与版本。可参考 examples/fixture.mjs 里的合成来件。
3. 维护人员用 submit-plan 指定目标台架、试点、通过条件以及窗口。独立批准人用 approve-plan 确认系统返回的确定范围指纹。未通过扩面审核时，只有批准的试点可预装。stage 对照清单检查实际条目，并预留非当前槽位。activate 将本次试启和原预装绑定。
4. 现场人用 observe 提交三种带签名的回证。分别记录配置归属与隔离、时延和丢失率。回证按各自现场时间收录且绑定本次启动标识。到达截止时刻须停止收录。全部通过后，独立批准人用 confirm 确认并提高版本下限。达到试点条件后用 expand-plan 办理扩面。
5. 观测失败会取消当次试启。扩面后发生观测失败，工作单停止接受后续作业，其他尚未完成的预装或试启回到安全状态。班组也可使用 stop-trial、cancel-plan 和 sweep 收尾。超时仍占用的现场位置在 sweep 实际处理后释放。

## 干扰窗口、补测与扩面重新核准

共享合成布置中两项试验可能并行，某段共同观测窗口会被另一项操作干扰。干扰区间内的时延（latency）、丢失率（loss）读数即使当时判定达标，也不能单独作为新配置进入下一阶段的质量依据；配置此前已独立确认的事实与其他时段、其他台架的试验不受影响。

- 主管（具备该班组 controller 职责的独立批准人）用 submit 办理 `register-interference`：材料含 `station`、`channels`（`latency`/`loss` 的非空子集）、`from`、`to`（含毫秒的 UTC 现场时间区间，按回证正文的 `observed` 匹配，两端闭区间）、`reason`，可选 `note`。记录是追加事实，可在实际回证先收到之后登记；受理结果返回命中的历史读数、被暂停的扩面与台架收尾结果。
- 干扰判定是派生层，不改写任何原回证：原签名信封、数值、当时 `passed` 判定、确认摘要与 `trial-proof` 结论原样保留。延迟交到的观察只要现场时间落在同一区间，同样标为受干扰（查询中显示 `taintedBy`）；收录时间早晚不影响该规则。
- 首次 `expand-plan` 除原有试点门槛外，还要求每个已确认试点的 latency/loss 都存在“达标且未受干扰”的读数（原试启回证或已确认补测），否则拒绝码 `quality_basis`。
- 若工作单已经扩面，登记干扰会把该扩面记入可追溯的 `suspensions`（查询状态为 `expansion-suspended`）：非试点台架不得再凭失效扩面预装，`stage`/`eligibility` 返回 `expansion_suspended`；登记同时按既有安全机制收尾该工作单名下仍占用位置的台架——只预装未启动的候选取消（`cancelled`），已启动试启回退可信槽位或标阻塞（`rolled-back`/`blocked`），其证据仍归档可查，不会被凭空当作已确认。
- 只有受影响通道需要补测。现场人员用 `start-supplement` 指定 `plan`、`station`、`interference` 与通道子集，系统返回绑定指纹 `nonce` 与截止时间；补测针对**依旧处于 confirmed 状态的原配置槽位**，不重装、不换启动槽、不提高版本下限。随后用 `supplement-observe` 提交台架密钥签名的真实回证（签名域仍为 `station`，现场时间须在补采窗口内且应落在干扰区间之外），同一通道不得重复。独立批准人用 `confirm-supplement` 核对签名、完整性、阈值与无干扰后封存补测摘要。
- 主管用 `reapprove-expansion`（材料含 `plan`、`interference`、`note`）重新核准：该干扰涉及的全部通道都要有已确认且干净的补测依据、没有其他未处理暂停、计划窗口与版本仍可用，且批准人独立于工作单申请人；通过后暂停标记为 `reapproved` 并记录重新核准事实，扩面权限恢复，队列内未办理的台架可继续 stage/activate/confirm。
- 原配置若被 `quarantine-release` 隔离（或台架被 `isolate-station` 暂停、签名资格失效），计划会按既有机制冻结或回退；此时 `reapprove-expansion` 以 `plan_release` 拒绝，`start-supplement` 以 `supplement_position`/`release_unavailable` 拒绝，`confirm-supplement` 以 `supplement_evidence` 拒绝——合法补测不能恢复已停用的材料。
- 查询新增 `interferences`（按 `pool` 或 `station` 过滤，审计可查全部，分页用 `after`/`limit`）、`interference`（单条详情：命中读数、补测轮次、暂停与核准状态）、`quality-basis`（某工作单某台架各质量通道的原证与补测候选及 `usable` 结论）与 `supplement`（补测轮次明细）。`plan` 视图的观测条目附带 `taintedBy`。
- `npm run scenario` 会通过真实 CLI 在 `ledger/` 下生成 `q009-main.sqlite`（主线全流程）、`q009-delayed.sqlite`（延迟回证与首次扩面拦截）、`q009-quarantine.sqlite`（隔离阻断）三份持久台账及 `ledger/q009-report.json` 核对报告；回归测试见 `test/interference.test.mjs`。

## 隔离与证据

- 管理员能用 withdraw-key 撤回签名资格，或用 quarantine-release 隔离版本。preview-impact 可先查看对工作单和启动槽位的影响。签名资格自然到期时，窗口内已合法收录的供应与检验证继续提供历史签名依据。主动撤信会影响先前签发的相关版本。
- 已确认的旧槽位可作为合格的恢复位置。没有可信槽位时将台架标为阻塞。recover-factory 以独立凭据记载工厂恢复，仍保留原先已确认的版本下限。台架签名资格失效后可由批准人按 rebind-station 办理换钥。
- 批准人使用 isolate-station 暂停单台台架办理更新。另一名批准人使用 clear-station 解除暂停，需要带当前设备签名、暂停记录和可信槽位的现场凭据。
- 查询文档包含 view 与 args。可查询 station、plan、plans、eligibility、pool-load 与 station-isolations。带分页的结果用 after 与 limit 读取。审计人员通过 release-evidence、trial-proof 和 slot-custody 分别核对收录签名、现场回证以及槽位的原批准来路。历史上确实收到的证据得到保留，现时可用性单独核查。
- audit 会核对原流水及派生状态，rebuild 可依据原流水修复派生状态，inspect 检查业务关联。独立保存 audit 返回的 seq 和 hash，作为 export / restore 的可信检查点。as-of 可按较早流水位置查询当时的状态。相同人员以原请求号与原材料重试会得到原办理结果。
