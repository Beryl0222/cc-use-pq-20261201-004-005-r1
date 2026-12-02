import assert from "node:assert/strict";
import test from "node:test";
import { annotation, session, taxonomy } from "./support.js";
import { phrasingKeyOf } from "../src/audit/model.js";

/* 晚场分类器复审：两种用途、簇抽样凭据、盲审、分账处置、上限判定、纠正血缘与补发 */

interface QueueEntry {
  intakeId: string;
  questionId: string;
  revision: number;
  version: number;
  taxonomy: string;
  text: string;
  voteCount: number;
  state: string;
}

interface IntakeClassification {
  category: string;
  confidence: number;
  candidates?: Array<{ intent: string; confidence?: number }>;
  model?: string;
}

interface IntakeBody {
  id: string;
  shift: string;
  channel: "desk" | "tour" | "inbox";
  batch: string;
  family: string;
  taxonomy: string;
  text: string;
  note: string;
  sourceRef: string | null;
  classification: IntakeClassification;
}

type IntakeInput = Partial<Omit<IntakeBody, "text" | "classification">> & {
  text: string;
  classification?: IntakeClassification;
};

async function queueEntries(client: Awaited<ReturnType<typeof session>>, who: string): Promise<QueueEntry[]> {
  const page = await client.get<{ items: QueueEntry[]; next: string | null }>("/v1/audit/review-queue?limit=100", who as never);
  return page.items;
}

async function auditVote(
  client: Awaited<ReturnType<typeof session>>,
  intakeId: string,
  who: "first" | "second" | "third",
  intent: string,
  text: string,
  quote: string,
) {
  const entry = (await queueEntries(client, who)).find((item) => item.intakeId === intakeId);
  assert.ok(entry, `${who} 的盲审队列应包含 ${intakeId}，实际：${(await queueEntries(client, who)).map((i) => i.intakeId).join(",")}`);
  return client.post(`/v1/audit/reviews/${intakeId}/votes`, {
    version: entry!.version,
    revision: entry!.revision,
    annotation: annotation(intent, text, quote),
  }, who);
}

async function settleAgree(
  client: Awaited<ReturnType<typeof session>>,
  intakeId: string,
  intent: string,
  text: string,
  quote: string,
) {
  await auditVote(client, intakeId, "first", intent, text, quote);
  await auditVote(client, intakeId, "second", intent, text, quote);
}

async function auditDecision(
  client: Awaited<ReturnType<typeof session>>,
  intakeId: string,
  intent: string,
  text: string,
  quote: string,
  note = "两名审阅者结论不一致，裁决以原文证据为准",
) {
  const entry = (await queueEntries(client, "judge")).find((item) => item.intakeId === intakeId);
  assert.ok(entry, `裁决队列应包含 ${intakeId}`);
  return client.post(`/v1/audit/reviews/${intakeId}/decision`, {
    version: entry!.version,
    revision: entry!.revision,
    annotation: annotation(intent, text, quote),
    note,
  }, "judge");
}

const TPL_TEXT = "展柜的样品有多重？";
const QUAL_TEXT = "展柜的样品有多重，门票多少钱？";

function intakeBody(over: IntakeInput): IntakeBody {
  return {
    id: over.id ?? "auto-intake",
    shift: over.shift ?? "eve-2026-12-02",
    channel: over.channel ?? "desk",
    batch: over.batch ?? "batch-eve-1",
    family: over.family ?? "fam-desk",
    taxonomy: over.taxonomy ?? "science",
    note: over.note ?? "合成晚场分类器来件",
    sourceRef: over.sourceRef ?? null,
    text: over.text,
    classification: over.classification ?? { category: "measure", confidence: 0.9 },
  };
}

async function pushIntake(client: Awaited<ReturnType<typeof session>>, body: IntakeBody, who = "dispatch") {
  return client.post<{ intake: { id: string; phrasingKey: string; questionId: string }; created: boolean }>(
    "/v1/audit/intakes", body, who as never,
  );
}

async function setupTaxonomy(client: Awaited<ReturnType<typeof session>>) {
  await client.post("/v1/taxonomies", taxonomy);
}

test("模板重复按问法键成簇、种子抽样凭据可复算，后到件只进后续轮次", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-flood",
    name: "晚场导览台问法范围",
    taxonomy: "science",
    channels: ["desk"],
    ranges: [
      { id: "r-template", families: ["fam-template"] },
      { id: "r-desk", families: ["fam-desk"] },
    ],
  }, "editor");

  // 模板涌入：30 条同归一化问法，条目多但只构成一个观察簇
  const templateItems: IntakeBody[] = Array.from({ length: 30 }, (_, index) => intakeBody({
    id: `tpl-${String(index + 1).padStart(3, "0")}`,
    family: "fam-template",
    batch: "batch-template",
    text: TPL_TEXT,
    classification: { category: "measure", confidence: 0.96, candidates: [{ intent: "measure", confidence: 0.96 }] },
  }));
  const batch = await client.post<{ received: number; items: unknown[] }>("/v1/audit/intake-batch", { items: templateItems }, "dispatch");
  assert.equal(batch.received, 30);

  // 含改变意图限定语的少数来件：归一化文本不同，独立成簇，不会随模板归掉
  const others: IntakeBody[] = [
    intakeBody({ id: "qual-001", family: "fam-desk", text: QUAL_TEXT, classification: { category: "measure", confidence: 0.88, candidates: [{ intent: "measure", confidence: 0.88 }, { intent: "admission", confidence: 0.71 }] } }),
    intakeBody({ id: "entry-a", text: "上午参观需要提前预约吗？", classification: { category: "admission", confidence: 0.99 } }),
    intakeBody({ id: "entry-b", text: "观众可以从后门进馆吗？", classification: { category: "admission", confidence: 0.92 } }),
    intakeBody({ id: "weight-a", text: "展柜中这块样品标了多少毫克？", classification: { category: "measure", confidence: 0.95 } }),
    intakeBody({ id: "height-a", text: "这块样品的高度是多少厘米？", classification: { category: "measure", confidence: 0.91 } }),
    intakeBody({ id: "open-a", text: "场馆今天几点开门？", classification: { category: "admission", confidence: 0.87 } }),
    intakeBody({ id: "length-a", text: "展品的周长有多长？", classification: { category: "measure", confidence: 0.83 } }),
  ];
  for (const body of others) {
    await pushIntake(client, body);
  }
  // 渠道外与范围外来件不进帧
  await pushIntake(client, intakeBody({ id: "tour-001", channel: "tour", text: "带团讲解会介绍样品重量吗？" }));
  await pushIntake(client, intakeBody({ id: "inbox-001", channel: "inbox", family: "fam-other", text: "来信询问展厅停车怎么收费？", classification: { category: "admission", confidence: 0.8 } }));

  const round = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-seed-1", scopeId: "scope-flood", shift: "eve-2026-12-02", seed: "seed-alpha", draws: 5,
  }, "dispatch");
  assert.equal(round.round.frame.length, 8); // 模板簇 + 7 个不同问法簇
  const tplFrame = round.round.frame.find((cluster) => cluster.intakeIds.includes("tpl-001"))!;
  assert.equal(tplFrame.occurrences, 30);
  assert.equal(tplFrame.representativeIntakeId, "tpl-001");
  assert.equal(new Set(round.selections.map((s) => s.selection.phrasingKey)).size, 5);
  for (const view of round.selections) {
    const cred = view.selection.credential as { rng: string; probability: number; seedHash: string; frameFingerprint: string; randomU32: string };
    assert.equal(cred.rng, "mulberry32-v1");
    assert.ok(/^[0-9a-f]{64}$/.test(cred.seedHash));
    assert.equal(cred.frameFingerprint, round.round.frameFingerprint);
    assert.equal(cred.probability, 5 / 8);
    assert.ok(/^[0-9a-f]{8}$/.test(cred.randomU32));
    assert.equal(view.selection.scopeId, "scope-flood");
    assert.equal(view.selection.roundId, "round-seed-1");
  }

  // 同种子同帧复算：名单与顺序完全一致（实际选择机会可解释）
  const replay = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-seed-2", scopeId: "scope-flood", shift: "eve-2026-12-02", seed: "seed-alpha", draws: 5,
  }, "dispatch");
  assert.deepEqual(
    replay.selections.map((s) => s.selection.phrasingKey),
    round.selections.map((s) => s.selection.phrasingKey),
  );

  // 派出后才到的来件不改变已宣布帧；可进入后续抽查并标明观察范围
  await pushIntake(client, intakeBody({ id: "late-001", text: "后到的限定问法：周末的讲解有几场？", classification: { category: "admission", confidence: 0.6 } }));
  const frozen = await client.get<RoundDetail>("/v1/audit/rounds/round-seed-1", "boss");
  assert.equal(frozen.round.frame.length, 8);
  assert.ok(!frozen.round.frame.some((cluster) => cluster.intakeIds.includes("late-001")));
  const later = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-late", scopeId: "scope-flood", shift: "eve-2026-12-02", seed: "seed-beta", draws: 9,
  }, "dispatch");
  assert.equal(later.round.frame.length, 9);
  const lateSelection = later.selections.find((s) => s.selection.intakeId === "late-001");
  assert.ok(lateSelection);
  const report1 = await client.get<Report>("/v1/audit/rounds/round-seed-1/report", "boss");
  assert.ok(report1.observations.every((o) => o.roundId === "round-seed-1" && o.scopeId === "scope-flood"));
  const reportLater = await client.get<Report>("/v1/audit/rounds/round-late/report", "boss");
  assert.ok(reportLater.observations.some((o) => o.intakeId === "late-001" && o.roundId === "round-late"));

  // 登记校验
  await client.reject("/v1/audit/scopes", {
    id: "scope-flood", name: "重复", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r1", families: ["fam-desk"] }],
  }, 409, "scope_exists", "editor");
  await client.reject("/v1/audit/scopes", {
    id: "scope-empty", name: "空范围", taxonomy: "science", channels: ["desk"], ranges: [{ id: "r1" }],
  }, 422, "invalid_input", "editor");
});

test("盲审隔离、两票一致自动确认与分歧裁决，报告分列真错/未完成/未错并触发上限暂停", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-main", name: "主范围", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r-main", families: ["fam-main"] }],
  }, "editor");
  await client.post("/v1/audit/channel-caps", {
    id: "cap-desk", channel: "desk", taxonomy: "science", maxErrorRate: 0.2, confidence: 0.95, note: "晚场两成上限",
  }, "boss");

  const data: IntakeBody[] = [
    intakeBody({ id: "ok-measure-1", family: "fam-main", text: "展柜的样品有多重？", classification: { category: "measure", confidence: 0.97 } }),
    intakeBody({ id: "ok-measure-2", family: "fam-main", text: "这块样品标了多少毫克？", classification: { category: "measure", confidence: 0.9 } }),
    intakeBody({ id: "bad-qual-1", family: "fam-main", text: QUAL_TEXT, classification: { category: "measure", confidence: 0.88, candidates: [{ intent: "measure", confidence: 0.88 }, { intent: "admission", confidence: 0.71 }] } }),
    intakeBody({ id: "bad-high-1", family: "fam-main", text: "上午几点可以进场参观？", classification: { category: "measure", confidence: 0.99 } }),
    intakeBody({ id: "wait-second-1", family: "fam-main", text: "观众可以从后门进馆吗？", classification: { category: "admission", confidence: 0.8 } }),
    intakeBody({ id: "lost-1", family: "fam-main", text: "场馆的开放时间是怎样的？", classification: { category: "admission", confidence: 0.7 } }),
    intakeBody({ id: "reassign-1", family: "fam-main", text: "带团预约需要提前多久？", classification: { category: "admission", confidence: 0.75 } }),
    intakeBody({ id: "dispute-1", family: "fam-main", text: "小展厅里的样品多重，收费吗？", classification: { category: "measure", confidence: 0.85 } }),
  ];
  for (const body of data) {
    await pushIntake(client, body);
  }
  const round = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-main", scopeId: "scope-main", shift: "eve-2026-12-02", seed: "seed-main", draws: 8,
  }, "dispatch");
  assert.equal(round.selections.length, 8);

  // 盲审隔离：审阅队列条目不含分类输出、置信度或选中理由
  const secondQueue = await queueEntries(client, "second");
  const hidden = secondQueue.find((entry) => entry.intakeId === "bad-qual-1")!;
  assert.ok(hidden);
  assert.deepEqual(Object.keys(hidden).sort(), [
    "revision", "state", "taxonomy", "text", "version", "voteCount", "intakeId", "questionId",
  ].sort());
  await client.reject("/v1/audit/intakes/bad-qual-1", undefined as never, 403, "forbidden", "second");
  await client.reject("/v1/audit/scopes", {
    id: "x", name: "x", taxonomy: "science", channels: ["desk"], ranges: [{ id: "r", families: ["f"] }],
  }, 403, "forbidden", "first");
  await client.reject("/v1/audit/channel-caps", { id: "c2", channel: "desk", maxErrorRate: 0.1 }, 403, "forbidden", "dispatch");

  // 两份一致标签：分类正确
  await settleAgree(client, "ok-measure-1", "measure", "展柜的样品有多重？", "多重");
  await settleAgree(client, "ok-measure-2", "measure", "这块样品标了多少毫克？", "多少毫克");
  // 限定语改变意图：两位审阅者都给入馆意图 → 确认误分
  await settleAgree(client, "bad-qual-1", "admission", QUAL_TEXT, "门票多少钱");
  // 高置信错误：两名审阅者沿用真实口径判为入馆，不因为置信高而放过
  await settleAgree(client, "bad-high-1", "admission", "上午几点可以进场参观？", "几点");
  // 仍等第二票
  await auditVote(client, "wait-second-1", "first", "admission", "观众可以从后门进馆吗？", "后门进馆");
  // 失去联系
  await client.post("/v1/audit/reviews/lost-1/block", { kind: "lost_contact", note: "晚场电话无人接听" }, "dispatch");
  // 改派后尚未办理
  await client.post("/v1/audit/reviews/reassign-1/reassign", {
    seat: 1, toReviewerId: "third", reason: "first 临时退出晚场，时间改派",
  }, "dispatch");
  // 分歧 → 第三人裁决，形成真错
  await auditVote(client, "dispute-1", "first", "measure", "小展厅里的样品多重，收费吗？", "多重");
  await auditVote(client, "dispute-1", "second", "admission", "小展厅里的样品多重，收费吗？", "收费");
  await auditDecision(client, "dispute-1", "admission", "小展厅里的样品多重，收费吗？", "收费");

  const report = await client.get<Report>("/v1/audit/rounds/round-main/report", "boss");
  assert.deepEqual(report.supervisorBuckets, {
    confirmedTrueErrors: 3,
    confirmedCorrect: 2,
    incomplete: 3,
    incompleteReasons: {
      awaiting_first: 0,
      awaiting_second: 1,
      awaiting_adjudication: 0,
      lost_contact: 1,
      reassigned: 1,
      reviewer_dropout: 0,
    },
    displaced: 0,
    withdrawn: 0,
    replacedBySupplement: 0,
  });
  assert.equal(report.estimate.errorRate, 0.6);
  const desk = report.channelEvaluations.find((entry) => entry.channel === "desk")!;
  assert.equal(desk.evaluation.recommendation, "pause");
  assert.equal(report.conclusion.recommendation, "pause");
  assert.match(report.conclusion.routingAdvice, /暂停/);
  const decision = await client.get<ChannelDecision>("/v1/audit/channels/desk/decision?shift=eve-2026-12-02", "boss");
  assert.equal(decision.evaluation?.recommendation, "pause");
  assert.equal(decision.cap?.maxErrorRate ?? decision.caps[0]?.maxErrorRate, 0.2);

  // 个案视角可直接拿到待修正的真错与实际证据标签
  const overview = await client.get<Overview>("/v1/audit/overview", "boss");
  const actionable = overview.actionableErrors.filter((item) => !item.correctionRecorded);
  assert.deepEqual(actionable.map((item) => item.intakeId).sort(), ["bad-high-1", "bad-qual-1", "dispute-1"]);
  const trace = await client.get<BatchTrace>("/v1/audit/batches/batch-eve-1", "boss");
  assert.equal(trace.total, 8);
  assert.equal(trace.reviewed, 5);
  assert.equal(trace.settledErrors, 3);
});

test("未决可能越线时不得建议恢复；上限放宽且全部办结后才可恢复", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-tight", name: "紧上限范围", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r", families: ["fam-tight"] }],
  }, "editor");
  await client.post("/v1/audit/channel-caps", { id: "cap-tight", channel: "desk", maxErrorRate: 0.1 }, "boss");
  const bodies: IntakeBody[] = [
    ...[1, 2, 3, 4].map((n) => intakeBody({
      id: `ok-${n}`, family: "fam-tight", text: `正常测量问法编号${n}的样品有多重？`,
      classification: { category: "measure", confidence: 0.95 },
    })),
    intakeBody({ id: "pending-1", family: "fam-tight", text: "待办问法甲：预约入口在哪里？", classification: { category: "admission", confidence: 0.8 } }),
    intakeBody({ id: "pending-2", family: "fam-tight", text: "待办问法乙：后门能进馆吗？", classification: { category: "admission", confidence: 0.8 } }),
  ];
  // 让四条正确问法文本互不相同且可标注
  bodies[0]!.text = "正常测量问法甲的样品有多重？";
  bodies[1]!.text = "正常测量问法乙的样品标了多少毫克？";
  bodies[2]!.text = "正常测量问法丙的样品高度是多少厘米？";
  bodies[3]!.text = "正常测量问法丁的展品周长有多长？";
  for (const body of bodies) {
    await pushIntake(client, body);
  }
  await client.post("/v1/audit/rounds", {
    id: "round-tight", scopeId: "scope-tight", seed: "tight", draws: 6,
  }, "dispatch");
  for (const [id, quote] of [
    ["ok-1", "多重"], ["ok-2", "多少毫克"], ["ok-3", "多少厘米"], ["ok-4", "多长"],
  ] as const) {
    const text = bodies.find((body) => body.id === id)!.text;
    await settleAgree(client, id, "measure", text, quote);
  }
  await auditVote(client, "pending-1", "first", "admission", "待办问法甲：预约入口在哪里？", "预约入口");
  await auditVote(client, "pending-2", "first", "admission", "待办问法乙：后门能进馆吗？", "后门");

  let report = await client.get<Report>("/v1/audit/rounds/round-tight/report", "boss");
  assert.equal(report.supervisorBuckets.confirmedCorrect, 4);
  assert.equal(report.supervisorBuckets.incomplete, 2);
  assert.equal(report.estimate.errorRate, 0); // 已确认部分看似零误分
  assert.equal(report.conclusion.recommendation, "insufficient_evidence");
  assert.ok(report.conclusion.cannotJudge.some((line) => line.includes("未完成 2")));
  assert.match(report.conclusion.routingAdvice, /不得据此恢复/);
  const decision = await client.get<ChannelDecision>("/v1/audit/channels/desk/decision", "boss");
  assert.equal(decision.evaluation?.recommendation, "insufficient_evidence");

  // 办结剩余两票：全部确认未错，但小样本置信上界仍可能越过 10%
  await auditVote(client, "pending-1", "second", "admission", "待办问法甲：预约入口在哪里？", "预约入口");
  await auditVote(client, "pending-2", "second", "admission", "待办问法乙：后门能进馆吗？", "后门");
  report = await client.get<Report>("/v1/audit/rounds/round-tight/report", "boss");
  assert.equal(report.supervisorBuckets.incomplete, 0);
  assert.equal(report.conclusion.recommendation, "insufficient_evidence");

  // 主管按事先登记的口径放宽上限（沿用编号更新）后，证据支持恢复
  await client.post("/v1/audit/channel-caps", { id: "cap-tight", channel: "desk", maxErrorRate: 0.5 }, "boss");
  report = await client.get<Report>("/v1/audit/rounds/round-tight/report", "boss");
  assert.equal(report.conclusion.recommendation, "resume");
  assert.match(report.conclusion.routingAdvice, /恢复/);
});

test("补抽、改派、失联、等第二票与改稿移出分账；补抽保留原凭据链", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-ledger", name: "台账范围", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r", families: ["fam-ledger"] }],
  }, "editor");
  const led = [
    { id: "led-1", text: "台账问法一：样品有多重？", intent: "measure", quote: "多重", category: "measure" },
    { id: "led-2", text: "台账问法二：门票多少钱？", intent: "admission", quote: "多少钱", category: "admission" },
    { id: "led-3", text: "台账问法三：几点开门？", intent: "admission", quote: "几点", category: "admission" },
    { id: "led-4", text: "台账问法四：后门可以进吗？", intent: "admission", quote: "后门", category: "admission" },
    { id: "led-5", text: "台账问法五：预约要多久？", intent: "admission", quote: "预约", category: "admission" },
    { id: "led-6", text: "台账问法六：讲解有几场？", intent: "admission", quote: "几场", category: "admission" },
  ] as const;
  const ledMeta = new Map<string, (typeof led)[number]>(led.map((row) => [row.id, row]));
  for (const row of led) {
    await pushIntake(client, intakeBody({ id: row.id, family: "fam-ledger", text: row.text, classification: { category: row.category, confidence: 0.9 } }));
  }
  const round = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-ledger", scopeId: "scope-ledger", seed: "ledger-seed", draws: 4,
  }, "dispatch");
  assert.equal(round.selections.length, 4);
  const selectedIds = round.selections.map((view) => view.selection.intakeId);
  const selByIntake = new Map(round.selections.map((view) => [view.selection.intakeId, view.selection]));

  // 找一个被抽中的在途问句做临时改稿（新修订），使其不能继续计入原抽查
  const displacedIntake = selectedIds[0]!;
  const displacedSelection = selByIntake.get(displacedIntake)!;
  const detail = await client.get<{ intake: { questionId: string } }>(`/v1/audit/intakes/${displacedIntake}`, "dispatch");
  const questionDetail = await client.get<{ question: { version: number } }>(`/v1/questions/${detail.intake.questionId}`, "editor");
  await client.post(`/v1/questions/${detail.intake.questionId}/revisions`, {
    version: questionDetail.question.version,
    taxonomy: "science",
    text: "台账问法一（临时改稿）：这件样品现在有多重？",
    note: "晚场临时改稿",
    policy: "fresh",
  }, "editor");
  let report = await client.get<Report>("/v1/audit/rounds/round-ledger/report", "boss");
  const displacedObs = report.observations.find((o) => o.selectionId === displacedSelection.id)!;
  assert.equal(displacedObs.bucket, "displaced");

  const reconcile = await client.post<{ changes: unknown[] }>("/v1/audit/rounds/round-ledger/reconcile", {}, "dispatch");
  assert.equal(reconcile.changes.length, 1);
  report = await client.get<Report>("/v1/audit/rounds/round-ledger/report", "boss");
  assert.equal(report.supervisorBuckets.displaced, 1);

  // 不改写原名额，额外补抽一个来自原冻结帧剩余问法键的名额
  const supplement = await client.post<RoundDetail>("/v1/audit/rounds/round-ledger/supplement", {
    reason: "改稿移出后补足当班抽查时段", count: 1,
  }, "dispatch");
  assert.equal(supplement.round.supplements.length, 1);
  const suppSelection = supplement.selections.find((view) => view.selection.credential &&
    (view.selection.credential as { supplementIndex?: number }).supplementIndex === 1)!;
  assert.ok(suppSelection);
  const initialKeys = new Set(round.selections.map((view) => view.selection.phrasingKey));
  assert.ok(!initialKeys.has(suppSelection.selection.phrasingKey));
  assert.ok(round.round.frame.some((cluster) => cluster.key === suppSelection.selection.phrasingKey));
  report = await client.get<Report>("/v1/audit/rounds/round-ledger/report", "boss");
  assert.equal(report.supervisorBuckets.displaced, 1);
  assert.equal(report.supervisorBuckets.replacedBySupplement, 0);
  assert.equal(report.observations.length, 5);
  assert.ok(report.observations.some((o) => o.selectionId === suppSelection.selection.id && o.roundId === "round-ledger"));

  // 其余三类未决互不替换
  const secondIntake = selectedIds[1]!;
  const secondMeta = ledMeta.get(secondIntake)!;
  await auditVote(client, secondIntake, "first", secondMeta.intent, secondMeta.text, secondMeta.quote);
  const lostIntake = selectedIds[2]!;
  await client.post(`/v1/audit/reviews/${lostIntake}/block`, { kind: "lost_contact" }, "dispatch");
  const reassignIntake = selectedIds[3]!;
  const reassignMeta = ledMeta.get(reassignIntake)!;
  await client.post(`/v1/audit/reviews/${reassignIntake}/reassign`, {
    seat: 2, toReviewerId: "third", reason: "second 失去联系，改派第三审阅人",
  }, "dispatch");
  // 改派后的审阅人确实能在自己队列看到并办理；再由另一审阅人同票一致，形成已确认未错
  const thirdQueue = await queueEntries(client, "third");
  assert.ok(thirdQueue.some((entry) => entry.intakeId === reassignIntake));
  await auditVote(client, reassignIntake, "third", reassignMeta.intent, reassignMeta.text, reassignMeta.quote);
  await auditVote(client, reassignIntake, "first", reassignMeta.intent, reassignMeta.text, reassignMeta.quote);

  report = await client.get<Report>("/v1/audit/rounds/round-ledger/report", "boss");
  assert.equal(report.supervisorBuckets.incompleteReasons.awaiting_second, 1);
  assert.equal(report.supervisorBuckets.incompleteReasons.lost_contact, 1);
  assert.equal(report.supervisorBuckets.incompleteReasons.reassigned, 0); // 改派后已交票
  assert.equal(report.supervisorBuckets.confirmedCorrect, 1);

  // 显式替换链：把一个仍在途的名额标记 replaced，补抽与其一对一配对，原记录保留
  const replaceTarget = selByIntake.get(lostIntake)!;
  const replace = await client.post<RoundDetail>("/v1/audit/rounds/round-ledger/supplement", {
    reason: "失联名额按原机会补抽", replace: [replaceTarget.id],
  }, "dispatch");
  const replacedOld = replace.selections.find((view) => view.selection.id === replaceTarget.id)!;
  assert.equal(replacedOld.selection.status, "replaced");
  const paired = replace.selections.find((view) => view.selection.replaces === replaceTarget.id)!;
  assert.ok(paired);
  const history = await client.get<{ selections: Array<{ id: string; status: string; replaces: string | null }> }>(
    `/v1/audit/intakes/${lostIntake}`, "dispatch");
  assert.ok(history.selections.some((s) => s.id === replaceTarget.id && s.status === "replaced"));
  report = await client.get<Report>("/v1/audit/rounds/round-ledger/report", "boss");
  assert.equal(report.supervisorBuckets.replacedBySupplement, 1);
  assert.equal(report.supervisorBuckets.incompleteReasons.lost_contact, 0); // 原名额已替换，不再算未决
});

test("提示个案名单只做目的性找错；同一来件双用途共享一份审阅且统计只计一次", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-dual", name: "双用途范围", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r", families: ["fam-dual", "fam-hint"] }],
  }, "editor");
  await pushIntake(client, intakeBody({
    id: "hint-low", family: "fam-hint", text: "展厅的门票多少钱一张？",
    classification: { category: "admission", confidence: 0.32 },
  }));
  await pushIntake(client, intakeBody({
    id: "hint-high", family: "fam-hint", text: "这件展品有多高？",
    classification: { category: "measure", confidence: 0.99 },
  }));
  await pushIntake(client, intakeBody({
    id: "hint-mismatch", family: "fam-hint", text: "展厅几点开门？",
    classification: { category: "measure", confidence: 0.9, candidates: [{ intent: "measure", confidence: 0.9 }, { intent: "admission", confidence: 0.4 }] },
  }));
  // 模板重复 6 条：提示派审按问法键只取代表，不让条目数占满名单
  for (let i = 1; i <= 6; i++) {
    await pushIntake(client, intakeBody({
      id: `hint-tpl-${i}`, family: "fam-hint", text: TPL_TEXT,
      classification: { category: "measure", confidence: 0.95 },
    }));
  }
  await pushIntake(client, intakeBody({
    id: "dual-1", family: "fam-dual", text: "双用途问句：展柜样品有多重？",
    classification: { category: "measure", confidence: 0.88 },
  }));

  const mismatchCampaign = await client.post<CampaignDetail>("/v1/audit/campaigns", {
    id: "camp-mismatch", name: "候选不一致个案", mode: "hints",
    hints: { mismatch: true },
  }, "dispatch");
  assert.equal(mismatchCampaign.campaign.mode, "hints");
  assert.deepEqual(mismatchCampaign.items.map((item) => item.selection.intakeId), ["hint-mismatch"]);
  assert.ok(mismatchCampaign.items[0]!.selection.matchedSignals.includes("candidate_alternative_present"));

  const lowCampaign = await client.post<CampaignDetail>("/v1/audit/campaigns", {
    id: "camp-low", name: "低置信个案", mode: "hints",
    hints: { maxConfidence: 0.5, limit: 20 },
  }, "dispatch");
  assert.deepEqual(lowCampaign.items.map((item) => item.selection.intakeId), ["hint-low"]);

  const tplCampaign = await client.post<CampaignDetail>("/v1/audit/campaigns", {
    id: "camp-tpl", name: "模板高置信个案", mode: "hints",
    hints: { phrasingKeys: [phrasingKeyOf(TPL_TEXT).key], categories: ["measure"] },
  }, "dispatch");
  assert.equal(tplCampaign.items.length, 1);
  assert.equal(tplCampaign.items[0]!.selection.intakeId, "hint-tpl-1");

  // 先办一个个案：dual-1 经两位审阅确认分类正确
  const dualText = "双用途问句：展柜样品有多重？";
  const explicit = await client.post<CampaignDetail>("/v1/audit/campaigns", {
    id: "camp-dual", name: "双用途个案", mode: "explicit", items: ["dual-1"],
  }, "dispatch");
  assert.equal(explicit.items.length, 1);
  await settleAgree(client, "dual-1", "measure", dualText, "多重");
  const campAfter = await client.get<CampaignDetail>("/v1/audit/campaigns/camp-dual", "dispatch");
  assert.equal(campAfter.summary.confirmedCorrect, 1);

  // 随后抽查轮次抽中同一问法簇：代表选择优先复用已派审的同一来件
  const round = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-dual", scopeId: "scope-dual", seed: "dual-seed", draws: 10,
  }, "dispatch");
  const dualSelection = round.selections.find((view) => view.selection.intakeId === "dual-1");
  assert.ok(dualSelection, "抽查应抽中 dual-1 所在簇且代表复用该来件");
  const dualDetail = await client.get<IntakeDetail>("/v1/audit/intakes/dual-1", "dispatch");
  assert.equal(dualDetail.selections.length, 2); // 一个 case 选择 + 一个 sample 选择
  assert.equal(dualDetail.review?.status, "settled");
  const report = await client.get<Report>("/v1/audit/rounds/round-dual/report", "boss");
  const dualObservations = report.observations.filter((o) => o.intakeId === "dual-1");
  assert.equal(dualObservations.length, 1); // 统计中只贡献一份观察
  assert.equal(report.supervisorBuckets.confirmedCorrect, 1);
  // 个案统计不进入抽查估计：报告中只有 round-dual 的样本选择
  assert.ok(!report.observations.some((o) => o.roundId === null));

  // 反序共享：先被抽查抽中的模板代表，再加入显式个案，仍是同一份审阅
  const tplRound = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-tpl", scopeId: "scope-dual", seed: "tpl-seed", draws: 10,
  }, "dispatch");
  const tplSample = tplRound.selections.find((view) => view.selection.phrasingKey === phrasingKeyOf(TPL_TEXT).key)!;
  const tplIntake = tplSample.selection.intakeId;
  await client.post<CampaignDetail>("/v1/audit/campaigns", {
    id: "camp-tpl-explicit", name: "模板显式个案", mode: "explicit", items: [tplIntake],
  }, "dispatch");
  const tplIntakeDetail = await client.get<IntakeDetail>(`/v1/audit/intakes/${tplIntake}`, "dispatch");
  // 提示个案、两轮抽查样本、显式个案共四条选择凭据，但只对应同一份审阅
  assert.equal(tplIntakeDetail.selections.length, 4);
  assert.equal(tplIntakeDetail.selections.filter((s) => s.purpose === "sample").length, 2);
  assert.equal(tplIntakeDetail.selections.filter((s) => s.purpose === "case").length, 2);
  assert.equal(tplIntakeDetail.review?.status, "open");
});

test("纠正血缘排除后续独立抽查；跨晚场重录分属各轮；补发以实际标签进入发行", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-lineage", name: "血缘范围", taxonomy: "science", channels: ["desk"],
    ranges: [{
      id: "r",
      families: ["fam-corr-bad", "fam-corr-ok", "fam-bf-m2", "fam-bf-m3", "fam-bf-a2", "fam-bf-a3"],
    }],
  }, "editor");

  const badText = "纠正样例要预约吗？";
  const okText = "正常模板有多重？";
  await pushIntake(client, intakeBody({
    id: "corr-bad-1", shift: "eve-2026-12-02", family: "fam-corr-bad", batch: "batch-corr-eve1",
    text: badText, classification: { category: "measure", confidence: 0.9 }, sourceRef: "event-bad-1",
  }));
  await pushIntake(client, intakeBody({
    id: "corr-ok-1", shift: "eve-2026-12-02", family: "fam-corr-ok", batch: "batch-corr-eve1",
    text: okText, classification: { category: "measure", confidence: 0.95 }, sourceRef: "event-ok-1",
  }));
  // 同一问法从另一晚场重新录入（不同来源凭据），沿用同一问法家族
  await pushIntake(client, intakeBody({
    id: "corr-bad-2", shift: "eve-2026-12-03", family: "fam-corr-bad", batch: "batch-corr-eve2",
    text: badText, classification: { category: "measure", confidence: 0.86 }, sourceRef: "event-bad-2",
  }));
  await pushIntake(client, intakeBody({
    id: "corr-ok-2", shift: "eve-2026-12-03", family: "fam-corr-ok", batch: "batch-corr-eve2",
    text: okText, classification: { category: "measure", confidence: 0.94 }, sourceRef: "event-ok-2",
  }));
  // 同一来源凭据重放：识别为应继续的同一次派审，不新建来件
  const reentry = await pushIntake(client, intakeBody({
    id: "corr-bad-retry", shift: "eve-2026-12-03", family: "fam-corr-bad", batch: "batch-corr-eve2",
    text: badText, classification: { category: "measure", confidence: 0.86 }, sourceRef: "event-bad-1",
  }));
  assert.equal(reentry.created, false);
  assert.equal(reentry.intake.id, "corr-bad-1");

  // 为发行准备足够的两类已标签问句（每个问法家族各自独立，避免被发行分组合并）
  const extra: Array<[string, string, string, string, string]> = [
    ["bf-measure-2", "补发测量问法二：样品重多少毫克？", "measure", "多少毫克", "fam-bf-m2"],
    ["bf-measure-3", "补发测量问法三：展柜有多宽？", "measure", "多宽", "fam-bf-m3"],
    ["bf-admission-2", "补发入馆问法二：需要提前购票吗？", "admission", "提前购票", "fam-bf-a2"],
    ["bf-admission-3", "补发入馆问法三：儿童预约怎么操作？", "admission", "预约", "fam-bf-a3"],
  ];
  for (const [id, text, category, , family] of extra) {
    await pushIntake(client, intakeBody({ id, family, text, classification: { category, confidence: 0.9 } }));
  }

  await client.post("/v1/audit/rounds", {
    id: "round-lineage-1", scopeId: "scope-lineage", shift: "eve-2026-12-02", seed: "lineage-1", draws: 10,
  }, "dispatch");
  // 首轮两个簇（坏样例 + 正常模板），坏样例确认为真错
  await settleAgree(client, "corr-bad-1", "admission", badText, "预约");
  await settleAgree(client, "corr-ok-1", "measure", okText, "多重");
  for (const [id, text, intent, quote] of extra) {
    await settleAgree(client, id, intent, text, quote);
  }

  // 未确认误分不能登记纠正
  await client.reject("/v1/audit/intakes/corr-ok-1/correction", { note: "正确项不应登记" }, 409, "not_confirmed_error", "dispatch");
  const correction = await client.post<{ futureSampleExcluded: boolean; correction: { phrasingKey: string } }>(
    "/v1/audit/intakes/corr-bad-1/correction", { note: "已用该同源表达纠正分类器" }, "dispatch");
  assert.equal(correction.futureSampleExcluded, true);

  // 第二晚场抽查：被纠正的同源问法键排除出帧；正常模板簇优先取当班新录入的 corr-ok-2
  const round2 = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-lineage-2", scopeId: "scope-lineage", shift: "eve-2026-12-03", seed: "lineage-2", draws: 10,
  }, "dispatch");
  const badKey = (await client.get<IntakeDetail>("/v1/audit/intakes/corr-bad-1", "dispatch")).intake.phrasingKey;
  assert.ok(round2.round.excludedCorrected.some((entry) => entry.key === badKey));
  assert.ok(!round2.round.frame.some((cluster) => cluster.key === badKey));
  const okCluster = round2.round.frame.find((cluster) => cluster.intakeIds.includes("corr-ok-2"))!;
  assert.equal(okCluster.representativeIntakeId, "corr-ok-2"); // 当班重录件成为本轮观察
  const okSelection = round2.selections.find((view) => view.selection.intakeId === "corr-ok-2")!;
  assert.ok(okSelection);
  await settleAgree(client, "corr-ok-2", "measure", okText, "多重");
  const report2 = await client.get<Report>("/v1/audit/rounds/round-lineage-2/report", "boss");
  // 第二轮帧为被纠正键排除后的全部登记簇：当班重录的 corr-ok-2 新审正确，
  // 另有 4 个已形成标签的补发准备簇在本轮凭据中各贡献一份观察，全部确认未错。
  assert.equal(report2.observations.length, 5);
  assert.equal(report2.supervisorBuckets.confirmedTrueErrors, 0);
  assert.equal(report2.supervisorBuckets.confirmedCorrect, 5);
  assert.ok(report2.observations.some((o) => o.intakeId === "corr-ok-2" && o.roundId === "round-lineage-2"));

  // 问法视图可区分跨晚场各次录入、各自派审与纠正血缘
  const phrasing = await client.get<PhrasingView>(`/v1/audit/phrasings/${badKey}`, "boss");
  assert.equal(phrasing.occurrences.length, 2);
  assert.deepEqual(phrasing.occurrences.map((o) => o.intake.id).sort(), ["corr-bad-1", "corr-bad-2"]);
  assert.equal(phrasing.corrections.length, 1);

  // 补发训练：以实际形成的证据标签为准
  const backfill = await client.post<BackfillDoc>("/v1/audit/backfill-batches", {
    id: "backfill-1", intakeIds: ["corr-bad-1", "corr-ok-1", ...extra.map((row) => row[0])],
  }, "publisher");
  const badLabel = backfill.labels.find((label) => label.intakeId === "corr-bad-1")!;
  assert.equal(badLabel.annotation.outcome, "include");
  assert.equal(badLabel.annotation.intent, "admission");
  assert.equal(badLabel.method, "agreement");
  assert.ok(/^[a-f0-9]{64}$/.test(badLabel.labelFingerprint));
  const eligible = await client.get<{ items: TrainingRow[] }>("/v1/audit/training-eligible?verdict=misclassified", "publisher");
  assert.ok(eligible.items.some((row) => row.intakeId === "corr-bad-1" && row.label.intent === "admission" && row.backfilled));
  await client.reject("/v1/audit/backfill-batches", { id: "backfill-bad", intakeIds: ["corr-bad-2"] }, 409, "not_reviewed", "publisher");

  // 补发标签对应的语料问句可进入既有发行预检并形成清单
  const releasePolicy = { taxonomy: "science", holdoutPercent: 40, minPerIntent: 1, seed: "audit-bf" };
  // 另一晚场重录的同源件也按现有两位审阅原则办结，避免待审条目拦截发行
  await client.vote("corr-bad-2", 1, annotation("admission", badText, "预约"), "first");
  await client.vote("corr-bad-2", 2, annotation("admission", badText, "预约"), "second");
  const preview = await client.preview(releasePolicy);
  assert.equal(preview.ready, true, JSON.stringify(preview.blocks));
  const edition = await client.post<Edition>("/v1/releases", { id: "audit-edition", policy: releasePolicy, fingerprint: preview.fingerprint }, "publisher");
  const files = await Promise.all([client.rows(edition.id, "train"), client.rows(edition.id, "holdout")]);
  const released = files.flatMap((file) => file.rows);
  const badReleased = released.find((row) => row.itemId === "corr-bad-1");
  assert.ok(badReleased, "纠正后的证据标签问句应进入发行");
  assert.equal(badReleased?.intent, "admission");
  assert.equal(badReleased?.spans[0]?.quote, "预约");

  // 批次回查：第二晚场名单中 corr-bad-2 未审、corr-ok-2 已审
  const trace2 = await client.get<BatchTrace>("/v1/audit/batches/batch-corr-eve2", "boss");
  assert.equal(trace2.total, 2);
  assert.equal(trace2.reviewed, 1);
  assert.ok(trace2.items.find((item) => item.intake.id === "corr-ok-2")!.reviewed);
  assert.ok(!trace2.items.find((item) => item.intake.id === "corr-bad-2")!.reviewed);
});

test("分渠道配额抽样让欠缺渠道获得机会，配额越界与非法组合被拒绝", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  await client.post("/v1/audit/scopes", {
    id: "scope-strata", name: "多渠道范围", taxonomy: "science", channels: ["desk", "tour", "inbox"],
    ranges: [{ id: "r", families: ["fam-strata"] }],
  }, "editor");
  // desk 6 个问法键，tour 2 个，inbox 1 个
  const strata: Array<[string, string, "desk" | "tour" | "inbox"]> = [
    ["desk-a", "导览台问法甲：展品多重？", "desk"],
    ["desk-b", "导览台问法乙：几点开馆？", "desk"],
    ["desk-c", "导览台问法丙：门票价格？", "desk"],
    ["desk-d", "导览台问法丁：如何预约？", "desk"],
    ["desk-e", "导览台问法戊：能拍照吗？", "desk"],
    ["desk-f", "导览台问法己：讲解多久？", "desk"],
    ["tour-a", "带团问法甲：这条路线多长？", "tour"],
    ["tour-b", "带团问法乙：团队票怎么订？", "tour"],
    ["inbox-a", "来信问法甲：停车收费吗？", "inbox"],
  ];
  for (const [id, text, channel] of strata) {
    await pushIntake(client, intakeBody({ id, family: "fam-strata", channel, text, classification: { category: "measure", confidence: 0.8 } }));
  }

  // 统一抽样时小渠道可能轮不到；分渠道配额保证 tour/inbox 当班有机会
  const stratified = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-strata", scopeId: "scope-strata", seed: "strata-seed",
    quotas: { desk: 2, tour: 2, inbox: 1 },
  }, "dispatch");
  const byChannel = new Map<string, number>();
  for (const view of stratified.selections) {
    byChannel.set(view.selection.channel, (byChannel.get(view.selection.channel) ?? 0) + 1);
    const cred = view.selection.credential as { probability: number; stratumSize: number; stratumDrawn: number };
    assert.equal(cred.stratumSize, { desk: 6, tour: 2, inbox: 1 }[view.selection.channel]);
    assert.equal(cred.stratumDrawn, { desk: 2, tour: 2, inbox: 1 }[view.selection.channel]);
    assert.equal(cred.probability, cred.stratumDrawn / cred.stratumSize);
  }
  assert.deepEqual([...byChannel.entries()].sort(), [["desk", 2], ["inbox", 1], ["tour", 2]]);
  assert.equal(stratified.selections.length, 5);

  // 配额超过帧内该渠道问法键数 → 409 并给出可用数
  await client.reject("/v1/audit/rounds", {
    id: "round-bad-quota", scopeId: "scope-strata", seed: "x", quotas: { inbox: 3 },
  }, 409, "quota_exceeds_frame", "dispatch");
  // draws 与 quotas 互斥
  await client.reject("/v1/audit/rounds", {
    id: "round-both", scopeId: "scope-strata", seed: "x", draws: 3, quotas: { desk: 1 },
  }, 422, "invalid_input", "dispatch");
  // 配额与种子复算稳定
  const again = await client.post<RoundDetail>("/v1/audit/rounds", {
    id: "round-strata-2", scopeId: "scope-strata", seed: "strata-seed",
    quotas: { desk: 2, tour: 2, inbox: 1 },
  }, "dispatch");
  assert.deepEqual(
    again.selections.map((s) => [s.selection.channel, s.selection.phrasingKey]),
    stratified.selections.map((s) => [s.selection.channel, s.selection.phrasingKey]),
  );
});

test("写操作幂等重放回执与凭据隔离", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupTaxonomy(client);
  const body = {
    id: "scope-idem", name: "幂等范围", taxonomy: "science", channels: ["desk"],
    ranges: [{ id: "r", families: ["fam-idem"] }],
  };
  const first = await client.raw("/v1/audit/scopes", "editor", body, "fixed-key-0001");
  assert.equal(first.status, 201);
  assert.equal(first.headers.get("idempotency-replayed"), "false");
  const second = await client.raw("/v1/audit/scopes", "editor", body, "fixed-key-0001");
  assert.equal(second.status, 201);
  assert.equal(second.headers.get("idempotency-replayed"), "true");
  // 同编号不同内容不得复用回执
  const conflictResponse = await client.raw("/v1/audit/scopes", "editor", { ...body, name: "不同内容" }, "fixed-key-0001");
  assert.equal(conflictResponse.status, 409);
});

/* 响应类型（仅用于测试断言） */
interface RoundDetail {
  round: import("../src/audit/model.js").RoundRecord;
  selections: Array<{
    selection: import("../src/audit/model.js").SelectionRecord;
    disposition: { bucket: string; reason: string | null };
    intake: { id: string; text: string; classification: unknown } | null;
    review: unknown;
  }>;
}
interface Report {
  supervisorBuckets: {
    confirmedTrueErrors: number;
    confirmedCorrect: number;
    incomplete: number;
    incompleteReasons: Record<string, number>;
    displaced: number;
    withdrawn: number;
    replacedBySupplement: number;
  };
  estimate: { errorRate: number | null };
  channelEvaluations: Array<{ channel: string; evaluation: { recommendation: string; reasons: string[] } }>;
  conclusion: { recommendation: string; reasons: string[]; supported: string[]; cannotJudge: string[]; routingAdvice: string };
  observations: Array<{
    selectionId: string; intakeId: string; roundId: string | null; scopeId: string;
    bucket: string; dispositionReason: string | null; verdict: string | null;
  }>;
}
interface ChannelDecision {
  channel: string;
  caps: Array<{ id: string; maxErrorRate: number }>;
  cap?: { maxErrorRate: number } | null;
  evaluation: { recommendation: string } | null;
}
interface Overview {
  actionableErrors: Array<{ intakeId: string; correctionRecorded: boolean }>;
}
interface BatchTrace {
  batch: string;
  total: number;
  reviewed: number;
  settledErrors: number;
  pending: number;
  items: Array<{ intake: { id: string }; reviewed: boolean; review: { verdict: string } | null; selections: unknown[] }>;
}
interface CampaignDetail {
  campaign: { id: string; mode: string };
  summary: { confirmedErrors: number; confirmedCorrect: number; incomplete: number };
  items: Array<{ selection: { id: string; intakeId: string; phrasingKey: string; matchedSignals: string[]; credential: Record<string, unknown> } }>;
  findings: unknown[];
}
interface IntakeDetail {
  intake: { id: string; phrasingKey: string; questionId: string };
  review: { status: string } | null;
  selections: Array<{ id: string; purpose: string; status: string; roundId: string | null; campaignId: string | null; replaces: string | null }>;
}
interface PhrasingView {
  phrasingKey: string;
  occurrences: Array<{ intake: { id: string } }>;
  corrections: unknown[];
}
interface BackfillDoc {
  id: string;
  labels: Array<{ intakeId: string; method: string; labelFingerprint: string; annotation: { outcome: string; intent?: string } }>;
}
interface TrainingRow {
  intakeId: string;
  verdict: string;
  backfilled: boolean;
  label: { intent: string };
}
interface Edition {
  id: string;
}
