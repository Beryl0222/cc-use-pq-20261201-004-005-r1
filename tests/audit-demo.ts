import assert from "node:assert/strict";
import { annotation, session, taxonomy } from "./support.js";

/* 晚场分类器复审验收：登记范围 → 模板涌进去簇 → 两种用途派审 → 盲审两票 →
   三桶统计与上限判定 → 补抽/改派/失联分账 → 纠正血缘与跨晚场重录 → 补发标签。 */

const client = await session();
try {
  await client.post("/v1/taxonomies", taxonomy);

  // 编辑预先登记渠道与问法范围；主管事先登记渠道误分上限
  await client.post("/v1/audit/scopes", {
    id: "scope-evening",
    name: "晚场导览台问法登记范围",
    taxonomy: "science",
    channels: ["desk"],
    ranges: [{ id: "r-demo", label: "晚场合成问法家族", families: ["fam-demo"] }],
  }, "editor");
  await client.post("/v1/audit/channel-caps", {
    id: "cap-desk-evening", channel: "desk", taxonomy: "science", maxErrorRate: 0.25,
    confidence: 0.95, note: "晚场可容忍误分上限 25%（合成演练）",
  }, "boss");

  const tplText = "展柜的样品有多重？";
  const qualText = "展柜的样品有多重，门票多少钱？";
  const intake = (
    id: string,
    text: string,
    classification: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
  ) => ({
    id, shift: "eve-2026-12-02", channel: "desk", batch: "batch-demo-eve1", family: "fam-demo",
    taxonomy: "science", text, note: "验收合成来件", sourceRef: null,
    classification,
    ...overrides,
  });

  // 模板涌入：12 条同归一化问法
  await client.post("/v1/audit/intake-batch", {
    items: Array.from({ length: 12 }, (_, index) =>
      intake(`demo-tpl-${String(index + 1).padStart(2, "0")}`, tplText, { category: "measure", confidence: 0.96 })),
  }, "dispatch");
  // 含改变意图限定语的少数来件（主类别被误判为量问，且给出入馆候选）
  await client.post("/v1/audit/intakes", intake("demo-qual", qualText, {
    category: "measure", confidence: 0.88,
    candidates: [{ intent: "measure", confidence: 0.88 }, { intent: "admission", confidence: 0.71 }],
  }), "dispatch");
  await client.post("/v1/audit/intakes", intake("demo-ok1", "这块样品标了多少毫克？", { category: "measure", confidence: 0.95 }), "dispatch");
  await client.post("/v1/audit/intakes", intake("demo-ok2", "场馆今天几点开门？", { category: "admission", confidence: 0.92 }), "dispatch");
  await client.post("/v1/audit/intakes", intake("demo-wait", "观众可以从后门进馆吗？", { category: "admission", confidence: 0.8 }), "dispatch");
  await client.post("/v1/audit/intakes", intake("demo-lost", "场馆的开放时间是怎样的？", { category: "admission", confidence: 0.7 }), "dispatch");
  // 高置信错误：分类器 0.99 判为量问，真实口径是入馆时间
  await client.post("/v1/audit/intakes", intake("demo-high", "上午几点可以进场参观？", { category: "measure", confidence: 0.99 }), "dispatch");

  // 当班抽查：种子确定、帧在派出前冻结，每个问法键一个观察单位
  const round = await client.post<{
    round: { id: string; frame: Array<{ key: string; occurrences: number; representativeIntakeId: string }> };
    selections: Array<{ selection: { id: string; intakeId: string; phrasingKey: string; drawRank: number; credential: unknown } }>;
  }>("/v1/audit/rounds", {
    id: "demo-round-1", scopeId: "scope-evening", shift: "eve-2026-12-02", seed: "evening-demo-seed", draws: 7,
  }, "dispatch");
  const tplFrame = round.round.frame.find((cluster) => cluster.representativeIntakeId === "demo-tpl-01")!;
  assert.equal(tplFrame.occurrences, 12);
  assert.equal(round.selections.length, 7);

  // 盲审投票助手：审阅人只从自己的队列取版本，队列载荷不含分类输出与选中理由
  const vote = async (intakeId: string, who: "first" | "second" | "third", intent: string, text: string, quote: string) => {
    const queue = await client.get<{ items: Array<{ intakeId: string; version: number; revision: number }> }>(
      "/v1/audit/review-queue?limit=100", who);
    const entry = queue.items.find((item) => item.intakeId === intakeId)!;
    assert.ok(entry, `${who} 队列缺少 ${intakeId}`);
    return client.post(`/v1/audit/reviews/${intakeId}/votes`, {
      version: entry.version, revision: entry.revision, annotation: annotation(intent, text, quote),
    }, who);
  };
  const agree = async (intakeId: string, intent: string, text: string, quote: string) => {
    await vote(intakeId, "first", intent, text, quote);
    await vote(intakeId, "second", intent, text, quote);
  };

  await agree("demo-tpl-01", "measure", tplText, "多重");
  await agree("demo-qual", "admission", qualText, "门票多少钱");
  await agree("demo-ok1", "measure", "这块样品标了多少毫克？", "多少毫克");
  await agree("demo-ok2", "admission", "场馆今天几点开门？", "几点");
  await agree("demo-high", "admission", "上午几点可以进场参观？", "几点");
  await vote("demo-wait", "first", "admission", "观众可以从后门进馆吗？", "后门进馆");
  await client.post("/v1/audit/reviews/demo-lost/block", { kind: "lost_contact", note: "晚场结束前联系不上该审阅人" }, "dispatch");
  // 第二审阅人退出：把未完成的第二票时间改派给 third，改派后同标签一致确认
  await client.post("/v1/audit/reviews/demo-wait/reassign", {
    seat: 2, toReviewerId: "third", reason: "second 临时退出晚场，时间改派第三审阅人",
  }, "dispatch");
  await vote("demo-wait", "third", "admission", "观众可以从后门进馆吗？", "后门进馆");

  // 用途一：分类器提示组织个案名单（候选不一致 + 显式名单），提示不替代人工标签
  const hintCampaign = await client.post<{ summary: { confirmedErrors: number }; items: unknown[] }>("/v1/audit/campaigns", {
    id: "demo-camp-hints", name: "候选意图不一致个案", mode: "hints", hints: { mismatch: true },
  }, "dispatch");
  assert.equal(hintCampaign.items.length, 1);
  await client.post("/v1/audit/campaigns", {
    id: "demo-camp-explicit", name: "高置信疑似错误名单", mode: "explicit", items: ["demo-high", "demo-qual"],
  }, "dispatch");

  const report = await client.get<{
    supervisorBuckets: Record<string, number | Record<string, number>>;
    conclusion: { recommendation: string; routingAdvice: string; cannotJudge: string[] };
    channelEvaluations: Array<{ channel: string; evaluation: { recommendation: string; reasons: string[] } }>;
  }>("/v1/audit/rounds/demo-round-1/report", "boss");
  const buckets = report.supervisorBuckets as unknown as {
    confirmedTrueErrors: number; confirmedCorrect: number; incomplete: number;
    incompleteReasons: Record<string, number>;
  };
  assert.equal(buckets.confirmedTrueErrors, 2);
  assert.equal(buckets.confirmedCorrect, 4);
  assert.equal(buckets.incomplete, 1);
  assert.equal(buckets.incompleteReasons.lost_contact, 1);
  assert.equal(report.conclusion.recommendation, "pause");
  const channelDecision = await client.get<{ evaluation: { recommendation: string } }>(
    "/v1/audit/channels/desk/decision?shift=eve-2026-12-02", "boss");
  assert.equal(channelDecision.evaluation?.recommendation, "pause");

  // 登记纠正血缘：被确认误分的同源问法不得进入后续独立抽查
  await client.post("/v1/audit/intakes/demo-qual/correction", { note: "已用该证据标签修正本地分类器模板" }, "dispatch");

  // 同一问法从另一晚场重新录入：新轮次按当班口径抽样，纠正键被排除
  await client.post("/v1/audit/intakes", intake("demo-qual-eve2", qualText, { category: "measure", confidence: 0.85 }, {
    shift: "eve-2026-12-03", batch: "batch-demo-eve2", sourceRef: "event-qual-eve2",
  }), "dispatch");
  await client.post("/v1/audit/intakes", intake("demo-ok1-eve2", "这块样品标了多少毫克？", { category: "measure", confidence: 0.94 }, {
    shift: "eve-2026-12-03", batch: "batch-demo-eve2", sourceRef: "event-ok1-eve2",
  }), "dispatch");
  const round2 = await client.post<{
    round: { id: string; frame: Array<{ key: string; representativeIntakeId: string }>; excludedCorrected: Array<{ key: string }> };
    selections: Array<{ selection: { intakeId: string } }>;
  }>("/v1/audit/rounds", {
    id: "demo-round-2", scopeId: "scope-evening", shift: "eve-2026-12-03", seed: "evening-demo-seed-2", draws: 10,
  }, "dispatch");
  const qualKey = (await client.get<{ intake: { phrasingKey: string } }>("/v1/audit/intakes/demo-qual", "dispatch")).intake.phrasingKey;
  assert.ok(round2.round.excludedCorrected.some((entry) => entry.key === qualKey));
  const ok1Cluster = round2.round.frame.find((cluster) => cluster.representativeIntakeId === "demo-ok1-eve2")!;
  assert.ok(ok1Cluster);
  await agree("demo-ok1-eve2", "measure", "这块样品标了多少毫克？", "多少毫克");

  // 批名单回查与下一班可用判断
  const trace = await client.get<{ total: number; reviewed: number; items: Array<{ intake: { id: string }; reviewed: boolean }> }>(
    "/v1/audit/batches/batch-demo-eve2", "boss");
  assert.equal(trace.total, 2);
  assert.equal(trace.reviewed, 1);
  const overview = await client.get<{ counts: Record<string, number>; nextShiftUsable: Array<{ intakeId: string }> }>(
    "/v1/audit/overview", "boss");

  // 复审材料补发训练：以实际形成的证据标签为准
  const backfill = await client.post<{ id: string; labels: Array<{ intakeId: string; method: string; labelFingerprint: string }> }>(
    "/v1/audit/backfill-batches", {
      id: "demo-backfill-1",
      intakeIds: ["demo-qual", "demo-high", "demo-ok1", "demo-ok2", "demo-tpl-01"],
    }, "publisher");
  assert.equal(backfill.labels.length, 5);
  const eligible = await client.get<{ items: Array<{ intakeId: string; verdict: string; label: { intent: string } }> }>(
    "/v1/audit/training-eligible?verdict=misclassified", "publisher");
  const misLabels = eligible.items.filter((item) => ["demo-qual", "demo-high"].includes(item.intakeId));
  assert.deepEqual(misLabels.map((item) => [item.intakeId, item.label.intent]).sort(), [["demo-high", "admission"], ["demo-qual", "admission"]]);

  console.log(JSON.stringify({
    晚场: "eve-2026-12-02",
    模板去簇: { 模板来件: 12, 帧内问法键: round.round.frame.length, 模板簇观察: "demo-tpl-01" },
    第一轮抽查: {
      名单: round.selections.map((item) => item.selection.intakeId),
      已复核真错: buckets.confirmedTrueErrors,
      已确认未错: buckets.confirmedCorrect,
      未完成: buckets.incomplete,
      未决明细: buckets.incompleteReasons,
      上限建议: report.conclusion.recommendation,
      值班提示: report.conclusion.routingAdvice,
      暂不能判断: report.conclusion.cannotJudge,
    },
    个案用途: { 提示名单: hintCampaign.items.length, 显式名单已派: 2 },
    纠正与跨晚场: {
      被排除的纠正键: round2.round.excludedCorrected.map((entry) => entry.key),
      第二轮帧簇数: round2.round.frame.length,
      当班重录代表: ok1Cluster.representativeIntakeId,
      第二晚批次回查: { 总数: trace.total, 已审: trace.reviewed },
    },
    补发训练: { 批次: backfill.id, 标签份数: backfill.labels.length, 真错证据意图: misLabels.map((item) => item.label.intent) },
    总览计数: overview.counts,
    下一班待修正: overview.nextShiftUsable.map((item) => item.intakeId),
  }, null, 2));
} finally {
  await client.dispose();
}
