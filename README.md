# 科普问句语料编审服务

场馆编辑录入口语问句和采集来源，标注人员依同一规范给出意图及原文证据。发行人员在交付训练集和留出集前核查问法家族、近重关系和各意图覆盖。发行清单记录采用的精确修订、去重依据和导出文件摘要。

## 启动

使用 Node.js 22.13 及以上版本。开发环境需要锁文件中的 TypeScript 和 Node 类型。服务运行使用 Node 自带的 HTTP 和 SQLite。

```sh
npm run build
npm test
npm run acceptance
npm run audit-acceptance
```

验收命令启动本地 HTTP 服务和临时数据库，办理一条分歧问句，发行后重启读取语料，再撤回原件并核对下载状态。验收使用虚构问句和临时操作员，结束时清理数据库。`npm run audit-acceptance` 另跑晚场分类器复审的完整演练（见下文“晚场分类器复审”）。

本地只需确认服务能启动时，构建后直接运行 npm start。未指定操作员配置和数据库时，服务监听环回地址、使用临时内存数据库，GET /health 返回就绪状态。业务入口仍校验凭据。生产环境须提供操作员配置。

正式使用时，把操作员配置保存在项目目录外。下面生成一份仅当前系统用户可读的本地配置。使用时将每个操作员的密钥单独交给本人。

```sh
umask 077
node --input-type=module -e '
  import { randomUUID } from "node:crypto";
  const entries = [
    ["editor", "editor"], ["review-a", "reviewer"], ["review-b", "reviewer"],
    ["arbiter", "adjudicator"], ["issuer", "publisher"], ["reader", "reader"],
    ["dispatch", "dispatcher"], ["boss", "supervisor"]
  ];
  console.log(JSON.stringify(entries.map(([id, role]) => ({id, role, key: randomUUID()})), null, 2));
' > ../corpus-accounts.local.json
CORPUS_ACCOUNTS_FILE=../corpus-accounts.local.json CORPUS_DATABASE=../corpus.sqlite npm start
```

派单馆员（`dispatcher`）接收本地分类器来件、登记抽查轮次与个案名单、办理改派和阻断登记；展厅主管/值班负责人（`supervisor`）登记渠道误分上限并阅读统计与分流建议。审阅仍由 `reviewer` 两人独立提交、`adjudicator` 裁决。

服务监听本机 `127.0.0.1`，默认端口 `8080`，可用 `PORT` 修改。请为每名操作员保留稳定且唯一的编号和角色。更换密钥时保留原编号。数据库使用本地文件，父目录应存在并可写。

## 编审

调用时带 `Authorization: Bearer` 凭据。POST 请求使用 `application/json`。除变体检查和发行预检外，POST 需要 `Idempotency-Key`。同一操作员以同一编号重试同一路径和内容时会收到原办理回执，并带 `Idempotency-Replayed: true`。需要当前状态时使用 GET。错误返回 `error`、`message` 和 `details`。JSON 请求体上限为 64 KiB。

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 创建及查询标注规范 | `POST /v1/taxonomies`，`GET /v1/taxonomies`，`GET /v1/taxonomies/{id}` | 编辑创建，编审和发行人员可读 |
| 录入问句 | `POST /v1/questions` | 编辑 |
| 查看当前或指定修订 | `GET /v1/questions/{id}?revision=1` | 编审和发行人员 |
| 列修订及提交修订 | `GET /v1/questions/{id}/revisions`，`POST /v1/questions/{id}/revisions` | 编审和发行人员可读，编辑修改 |
| 对读修订文本和历史证据 | `GET /v1/questions/{id}/comparison?from=1&to=2` | 编辑或发行人员 |
| 检查当前规范内的相似问法 | `POST /v1/variant-preview` | 编辑 |
| 获取可办理队列 | `GET /v1/review-queue` | 审阅人或裁决人 |
| 提交独立审阅 | `POST /v1/questions/{id}/votes` | 审阅人 |
| 裁决分歧 | `POST /v1/questions/{id}/decision` | 裁决人 |
| 撤回问句 | `POST /v1/questions/{id}/withdrawal` | 编辑 |
| 查问句出现在历次发行中的用途 | `GET /v1/questions/{id}/issuances` | 编辑或发行人员 |

标注规范创建后固定。规范提交 `id`、`name` 和 `intents`。每个意图提供 `id`、`name`、`description`、`required`、`permitted`，后两项分别列出必标和允许的证据类型。可用证据类型为 `subject`（被询问对象）、`requested`（询问目标）、`qualifier`（限定条件）。每份规范包含 2 至 32 个意图，各有至少一种必标证据类型。编号以小写字母开头，由小写字母、数字、短横线或下划线组成，最多 48 字符。

问句录入字段为 `id`、`family`、`channel`、`batch`、`taxonomy`、`text`、`note`。导览台、带团采集和来信分别使用 `desk`、`tour`、`inbox`。已知由同一问法改写的材料共用 `family`。问句原文最多 400 个 UTF-16 单元。规范、队列、问句发行记录和发行列表可用 `after` 和 `limit` 分页，按编号排序。修订按修订号分页。队列和发行列表可用 `taxonomy` 筛选。

审阅请求带 `version`、`revision` 和 `annotation`。纳入语料的结论示例针对原句“展柜的样品有多重？”。

```json
{
  "version": 1,
  "revision": 1,
  "annotation": {
    "outcome": "include",
    "intent": "measure",
    "spans": [{"kind": "requested", "start": 6, "end": 8, "quote": "多重"}]
  }
}
```

`start` 含起点，`end` 不含终点。可用端点以问句详情的 `boundaries` 为准。服务核对 `quote` 后规整证据两端的空白和普通标点，同时保留原文切片。同一结论内证据不可重叠。直接排除时提交 `{"outcome":"exclude","reason":"ambiguous"}`，也可使用 `out_of_scope` 或 `not_a_question`。

录入者及当前修订者无权审校该稿。两位审阅人在提交前各自只能看到已有票数，提交后可读自己的票。规整后的证据、意图和结论都一致时自动确认。分歧由第三人查看两票并提交带 `note` 的裁决。每次成功写入都会推进问句 `version`。版本过期时从详情或队列重新读。

修订提交 `version`、`taxonomy`、`text`、`note` 和 `policy`。选择 `fresh` 会开启新一轮审阅。原文归一化结果和规范都相同，且决定中的每段证据能完整投影时，`carry` 可以承接上一修订的决定。对读报告中的 `intactAt` 表示原文片段仍可定位，供编辑核查语义。变体检查请求带 `taxonomy`、`text` 和可选 `limit`，返回各候选的匹配信号及共同前后缀的原文位置。

## 发行

预检用 `POST /v1/release-plans`，提交 `taxonomy`、`holdoutPercent`（10–50）、`minPerIntent`（每侧每类最少 1–20）及 `seed`。检查范围是该规范下的当前有效问句，最多 500 条。未完成审校、同一规整问句的标签冲突或意图覆盖不足都会拦截发行。

显式问法家族、规整文本相同和保守的近重规则共同决定分组。近重依据字符对重叠、带阈值的编辑距离、数字与常见否定线索，清单保留能解释连通关系的边。被审校排除的中间问句仍可作为同组证据。标签相同的规整重样取编号最小的已纳入问句为代表。留出比例为目标值，分组和覆盖优先。当前分配有确定性的搜索预算，覆盖不足时可调整种子、目标比例或补充独立问句。

预检就绪后，发行人员向 `POST /v1/releases` 提交 `id`、`policy` 和预检的 `fingerprint`。写入前重新核对同一批输入，避免预检与正式发行之间混用修订。发行人员和读者可用 `GET /v1/releases` 及 `GET /v1/releases/{id}` 阅读清单，使用 `GET /v1/releases/{id}/rows?partition=train` 或 `partition=holdout` 下载 UTF-8 JSONL。清单中记录两侧的行数、字节数和 SHA-256。

撤回提交当前 `version` 和 `reason`。新预检会忽略撤回条目，已有发行的历史清单仍可查。发行中的导出问句被撤回后，两侧文件均停止提供下载，已经领取的副本需由各使用方依馆务流程处理。编辑可从问句的发行记录查到它是被导出、由其他问句代表，还是仅参与过分组。

源码按文字处理、编审流转、发行、存储和 HTTP 契约组织。数据修订和发行保有各自的不可变记录。写入和重放回执一起提交，服务重启后仍可对照。

## 晚场分类器复审

每个晚场只有有限复审时段。服务在既有编审流转之上增加一层分类器误分复审：接收本地分类器给出的类别、置信度和候选意图，按编辑预先登记的渠道与问法范围，办理两种用途——**个案派审**（目的性找出可确认的具体误分，供主管决定马上修正）和**当班抽查**（按冻结登记范围做簇抽样，估计误分率与不确定程度，供是否暂停/恢复渠道自动分流）。验收演练：

```sh
npm run audit-acceptance
```

该脚本用临时数据库走完模板涌入、两种派审、盲审两票、三桶统计、上限判定、补抽改派、纠正血缘、跨晚场重录和补发标签，结束自动清理。

### 角色与隔离

新增 `dispatcher`（派单馆员）和 `supervisor`（展厅主管/值班负责人）。登记范围由 `editor` 创建，渠道误分上限由 `supervisor` 登记；来件接收、轮次/个案派出、改派、阻断和纠正登记由 `dispatcher`（`editor` 也可派出）办理；统计、批次回查和渠道决策对 `editor`、`dispatcher`、`supervisor` 开放；补发批次由 `publisher` 或 `editor` 创建。

复审继续使用既有两位独立提交原则：审阅人通过 `GET /v1/audit/review-queue` 领取任务，向 `POST /v1/audit/reviews/{intakeId}/votes` 提交与正文证据一致的标注（`version`/`revision` 从队列读取），两人规整标签一致即自动确认，不一致由 `adjudicator` 经 `POST /v1/audit/reviews/{intakeId}/decision` 裁决。盲审队列只返回 `intakeId`、问句编号、版本、规范、原文、票数和状态，**不含分类器输出、置信度、候选意图、选中理由或用途**；这些信息只在派单侧的来件/轮次/名单详情中出现。审阅人也无权读取 `/v1/audit/intakes/{id}`。

### 核心概念与防淹没规则

- **来件（intake）**：分类器一次推送的一条问句记录，带晚场 `shift`、渠道 `channel`、批次 `batch`、家族 `family`、原文和 `classification:{category,confidence,candidates,model}`。每条来件 1:1 落一条普通语料问句（编号默认用来件编号），因此复审投票、证据校验、裁决和后续发行完全复用既有机制。`sourceRef` 是分类器同源事件凭据：同一 `sourceRef` 重推返回原历来件及其派审状态（“这次应继续的派审”），不新建观察。
- **问法键与簇**：问法键 `pk-<sha256>` 由 NFKC/小写/去标点空白后的归一化文本派生。模板的几十上百条重复来件同属一个问法簇，**只占一个抽样单位、只产生一份人工审阅**；含改变意图限定语的来件归一化文本不同，自成一簇，不会随模板归掉。簇内记录全部来件编号与次数，代表来件按“本轮晚场录入优先 → 已有派审优先（同一来件同时服务两种用途时共享一份审阅）→ 编号最小”确定性选取。
- **登记范围（scope）**：`POST /v1/audit/scopes` 登记 `id`、`name`、`taxonomy`、`channels`（`desk`/`tour`/`inbox`）和 1–12 个 `ranges`；每个范围用 `families`、`keys`（问法键）、`itemIds`（来件/问句编号）或 `contains`（归一化字面片段）声明问法范围，至少一种凭据。范围创建后固定，改动请另建编号。
- **上限（cap）**：`POST /v1/audit/channel-caps`（`supervisor`）按 `channel`（可加 `taxonomy`）登记 `maxErrorRate`（0–1）和 `confidence`（默认 0.95）；同键沿用原 `id` 即更新登记。
- **抽查轮次（round）**：`POST /v1/audit/rounds` 提交 `{id, scopeId, seed, draws}`（统一名额）或 `{id, scopeId, seed, quotas:{desk:n,...}}`（分渠道精确配额，让欠缺渠道在新一轮获得机会）。派出时冻结帧（每簇的键、渠道、范围、全部来件、代表、次数）、`frameFingerprint` 和种子；用 `mulberry32-v1` 对帧做确定性无放回簇抽样，每个选择留存 `randomU32`、`probability`、层大小/抽出数和种子哈希，任何人可用同一种子与冻结帧复算同一名单。派出后到的来件不进该轮帧，只进后续轮次；每条观察都带 `roundId` 与 `scopeId`，跨轮可辨认归属。
- **个案名单（campaign）**：`POST /v1/audit/campaigns` 支持 `mode:"explicit"`（指定来件）或 `mode:"hints"`（`minConfidence`/`maxConfidence`/`highConfidenceAtLeast`、`categories`、`candidateIntents`、`mismatch`（存在与主类别不同的候选）、`phrasingKeys`、`families`、`channels`、`limit`；条件之间为合取）。提示只用于定位个案，提示派审同样按问法键收敛；**个案结果是目的性样本，不进入抽查估计**，分类器提示不能替代抽样和人工标签。
- **一份审阅、两种用途**：选择凭据（selection）分 `sample` 与 `case` 两类，可指向同一来件；人工结论只有一份（`audit_reviews` 跟踪，证据标签以 `decisions` 中实际形成的标注为准）。抽查统计按轮次内选择计数，同一来件在一轮报告中只贡献一条观察。

### 处置台账与统计口径

轮次报告 `GET /v1/audit/rounds/{id}/report` 把每个选择归入互斥台账：

- `confirmedTrueErrors`（已复核真错）：已形成标签且人工意图与分类类别不一致（人工排除也计误分）；
- `confirmedCorrect`（已确认未错）：人工纳入意图与分类类别一致；
- `incomplete`（未完成）并细分 `awaiting_first`、`awaiting_second`（仍等第二票）、`awaiting_adjudication`（分歧待裁决）、`lost_contact`（失去联系）、`reassigned`（已改派待新审阅人办理）、`reviewer_dropout`；
- `displaced`（临时改稿使在途修订不能继续计入原抽查）、`withdrawn`（原件撤回）、`replacedBySupplement`（被补抽替换的原名额）单独列示，不混入三桶。

报告给出已复核误分率、Wilson 置信区间，以及未决的乐观/悲观边界（未决全对 `E/N`、未决全错 `(E+U)/N`）和分渠道上限评估。分流建议规则：已确认率或乐观边界越过上限 → `pause`（证据支持暂停）；Wilson 上界与未决最坏情形都不越线 → `resume`；否则 `insufficient_evidence`——**只要未决结果可能把估计推过上限，就不得建议恢复自动分流**。报告同时列出 `unreachable`（接触不到的来件）、各渠道帧/抽取覆盖和 `conclusion.supported`/`cannotJudge`，供值班负责人区分当前证据能支持与暂时不能判断的部分。`GET /v1/audit/channels/{channel}/decision?shift=` 返回该渠道最新一轮的分渠道评估。

运营动作：

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 登记/查询范围 | `POST /v1/audit/scopes`，`GET /v1/audit/scopes`，`GET /v1/audit/scopes/{id}` | 编辑写；派单/主管/编辑读 |
| 登记/查询渠道上限 | `POST /v1/audit/channel-caps`，`GET /v1/audit/channel-caps` | 主管写；派单/主管/编辑读 |
| 推送来件/批量来件 | `POST /v1/audit/intakes`，`POST /v1/audit/intake-batch` | 编辑、派单 |
| 查询来件与派审全貌 | `GET /v1/audit/intakes`，`GET /v1/audit/intakes/{id}`，`GET /v1/audit/phrasings/{key}` | 派单/主管/编辑 |
| 建轮次/列轮次/轮次详情 | `POST /v1/audit/rounds`，`GET /v1/audit/rounds`，`GET /v1/audit/rounds/{id}` | 派单/编辑写；派单/主管/编辑读 |
| 轮次报告与渠道决策 | `GET /v1/audit/rounds/{id}/report`，`GET /v1/audit/channels/{channel}/decision` | 派单/主管/编辑 |
| 补抽 | `POST /v1/audit/rounds/{id}/supplement`（`reason`、`count`、可选 `replace:[selectionId]`） | 派单/编辑 |
| 改稿/撤回对账 | `POST /v1/audit/rounds/{id}/reconcile` | 派单/编辑 |
| 个案名单 | `POST /v1/audit/campaigns`，`GET /v1/audit/campaigns`，`GET /v1/audit/campaigns/{id}` | 派单/编辑 |
| 盲审队列/交票/裁决 | `GET /v1/audit/review-queue`；`POST /v1/audit/reviews/{intakeId}/votes`；`POST /v1/audit/reviews/{intakeId}/decision` | 审阅人；裁决人 |
| 派席/改派/阻断 | `POST /v1/audit/reviews/{intakeId}/assign`、`/reassign`、`/block` | 派单 |
| 登记纠正血缘 | `POST /v1/audit/intakes/{id}/correction` | 派单/主管/编辑（须已确认误分） |
| 补发训练名单 | `GET /v1/audit/training-eligible`，`POST /v1/audit/backfill-batches`，`GET /v1/audit/backfill-batches` | 发行/编辑/主管读；发行/编辑写 |
| 批次回查与总览 | `GET /v1/audit/batches/{batch}`，`GET /v1/audit/overview` | 派单/主管/编辑 |

所有写操作同样需要 `Idempotency-Key`，重试返回原回执与 `Idempotency-Replayed: true`；JSON 体上限 64 KiB。

### 补抽、改派与改稿的边界

- **补抽**从**原冻结帧**中尚未被任何选择占用的问法键里按轮次种子的续流确定性抽取，新选择带 `supplementIndex`、理由和替换链；原选择记录保留。一对一 `replace` 时新旧选择互记 `replaces`/`replacedBy`，批量替换在轮次 `supplements` 记录中留痕。补抽是新的观察名额，不替换统计口径。
- **改派**只改席位受理人与事件流水，不改变观察单位、不清除已交选票；改派后新审阅人照常从盲审队列办理。**失去联系**用 `/block` 登记 `lost_contact`/`dropout`，与“仍等第二票”“已改派”在报告中分列。
- 临时改稿经既有 `POST /v1/questions/{id}/revisions`（`policy:"fresh"`）产生新修订后，旧在途名额由 `reconcile` 或报告实时判定为 `displaced`，不能继续计入原抽查；该轮已确认的其他结果用途不变。需要补足时段时走补抽。
- 已经派出的轮次始终按冻结帧和选择凭据解释；后续对范围、上限的修改不重写旧轮次的宣布对象（报告使用当前上限评估并随报告返回上限文档）。

### 纠正血缘、跨晚场重录与补发

- 已确认误分的来件登记纠正后，其**问法键（同源表达）**进入纠正血缘，后续轮次建帧时排除并在 `excludedCorrected` 中说明——已用于纠正分类器的同源表达不能再进入独立抽查来证明纠正有效；纠正记录不影响该标签补发训练。
- 同一问法从另一晚场重新录入是新的来件记录（新 `shift`/`batch`/编号，同问法键）：`GET /v1/audit/phrasings/{key}` 并列各次录入的派审、选择与纠正；各轮报告用自己的 `roundId`/`scopeId` 标明观察范围，第二晚轮次的代表优先取当班录入。
- 补发训练以 `audit_reviews`/`decisions` 中**实际形成的证据标签**为准：`POST /v1/audit/backfill-batches` 对每份标签快照标注指纹与完整注解；这些问句本身就是带决定的普通语料，可直接通过既有 `/v1/release-plans` 预检和 `/v1/releases` 发行进入 train/holdout。`GET /v1/audit/batches/{batch}` 回查某批名单是否确实被审、各件处置；`GET /v1/audit/overview` 的 `actionableErrors`/`nextShiftUsable` 给出可用于下一班的判断，报告的边界分析说明忽略未返回审阅是否会改变当前可采取的措施。

## 数据范围

仓库中的问句、账号角色和馆务记录为合成资料。相似信号适用于有限的受控中文语料，审校人员负责最终的纳入、意图和证据判断。
