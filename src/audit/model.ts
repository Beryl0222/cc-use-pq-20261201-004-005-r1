import { createHash } from "node:crypto";
import { invalid } from "../errors.js";
import { choice, fields, id, integer, labelText, list, string } from "../input.js";
import { prepareText } from "../language/text.js";
import type { Question } from "../editing/question.js";

export type Channel = Question["channel"];
export const channels = ["desk", "tour", "inbox"] as const satisfies readonly Channel[];

export const AUDIT_RNG = "mulberry32-v1";
export const AUDIT_RULES = "evening-audit-v1";

export type SelectionPurpose = "sample" | "case";
export type SelectionStatus =
  | "drawn" // 已派出，审阅未形成结论
  | "completed" // 人工结论已形成
  | "blocked" // 派出后遇到运营阻断（失联/退出），仍在台账内
  | "displaced" // 临时改稿使原修订无法继续计入原抽查
  | "withdrawn" // 原件撤回
  | "replaced"; // 被补抽替换的原名额

export type ReviewStatus = "open" | "awaiting_second" | "disputed" | "settled" | "displaced";
export type HoldReason = "lost_contact" | "dropout" | "reassigned";
export type Verdict = "correct" | "misclassified";

export type IncompleteReason =
  | "awaiting_first"
  | "awaiting_second"
  | "awaiting_adjudication"
  | "lost_contact"
  | "reassigned"
  | "reviewer_dropout";

/* ---------------------------------- 来件与问法键 ---------------------------------- */

export interface CandidateIntent {
  intent: string;
  confidence: number | null;
}

export interface ClassifierOutput {
  category: string;
  confidence: number;
  candidates: CandidateIntent[];
  model: string | null;
}

export interface IntakeRecord {
  id: string;
  sourceRef: string | null;
  shift: string;
  channel: Channel;
  batch: string;
  family: string;
  taxonomy: string;
  text: string;
  normalized: string;
  phrasingKey: string;
  note: string;
  classification: ClassifierOutput;
  questionId: string;
  createdBy: string;
  receivedAt: string;
}

export function phrasingKeyOf(text: string): { key: string; normalized: string } {
  const prepared = prepareText(text);
  const normalized = prepared.tokens.join("");
  if (!normalized) {
    invalid("问句归一化后为空");
  }
  const digest = createHash("sha256").update("evening-phrasing-v1\n" + normalized, "utf8").digest("hex");
  return { key: `pk-${digest.slice(0, 24)}`, normalized };
}

export function normalizeMatch(text: string): string {
  return prepareText(text).tokens.join("");
}

function confidenceValue(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    invalid(`${label}须为 0 至 1 之间的数值`);
  }
  return value;
}

export function readClassification(value: unknown, intentIds: readonly string[]): ClassifierOutput {
  const data = fields(value, ["category", "confidence"], ["candidates", "model"]);
  const category = id(data.category, "分类器类别");
  if (!intentIds.includes(category)) {
    invalid("分类器类别须来自登记规范的意图编号");
  }
  const confidence = confidenceValue(data.confidence, "分类置信度");
  let candidates: CandidateIntent[] = [];
  if (data.candidates !== undefined) {
    const rows = list(data.candidates, "候选意图", 0, 16);
    const seen = new Set<string>();
    candidates = rows.map((part) => {
      const item = fields(part, ["intent"], ["confidence"]);
      const intent = id(item.intent, "候选意图");
      if (!intentIds.includes(intent)) {
        invalid("候选意图须来自登记规范的意图编号");
      }
      if (seen.has(intent)) {
        invalid("候选意图中有重复项");
      }
      seen.add(intent);
      return {
        intent,
        confidence: item.confidence === undefined ? null : confidenceValue(item.confidence, "候选置信度"),
      };
    });
  }
  if (candidates.length === 0) {
    candidates = [{ intent: category, confidence }];
  }
  const model = data.model === undefined ? null : labelText(data.model, "分类器标识", 80);
  return { category, confidence, candidates, model };
}

export interface IntakeInput {
  id?: string;
  sourceRef: string | null;
  shift: string;
  channel: Channel;
  batch: string;
  family?: string;
  taxonomy: string;
  text: string;
  note: string;
  classification: ClassifierOutput;
  questionId?: string;
}

export function readIntake(value: unknown, intentIds: readonly string[]): IntakeInput {
  const data = fields(value,
    ["shift", "channel", "batch", "taxonomy", "text", "classification"],
    ["id", "sourceRef", "family", "note", "questionId"]);
  const text = string(data.text, "问句原文", 400);
  prepareText(text); // 复用统一校验（控制字符、至少含文字数字）
  const result: IntakeInput = {
    shift: id(data.shift, "晚场编号"),
    channel: choice(data.channel, "采集渠道", channels),
    batch: id(data.batch, "采集批次"),
    taxonomy: id(data.taxonomy, "标注规范编号"),
    text,
    note: data.note === undefined ? "" : labelText(data.note, "来件说明", 300),
    classification: readClassification(data.classification, intentIds),
    sourceRef: data.sourceRef === undefined || data.sourceRef === null
      ? null
      : labelText(data.sourceRef, "同源来件凭据", 120),
  };
  if (data.id !== undefined) {
    result.id = id(data.id, "来件编号");
  }
  if (data.family !== undefined) {
    result.family = id(data.family, "问法家族");
  }
  if (data.questionId !== undefined) {
    result.questionId = id(data.questionId, "语料问句编号");
  }
  return result;
}

/* ---------------------------------- 登记范围与上限 ---------------------------------- */

export interface PhrasingRange {
  id: string;
  label: string | null;
  families: string[];
  keys: string[];
  itemIds: string[];
  contains: string | null;
  containsNormalized: string | null;
}

export interface AuditScope {
  id: string;
  name: string;
  taxonomy: string;
  channels: Channel[];
  ranges: PhrasingRange[];
  note: string | null;
  createdBy: string;
  createdAt: string;
}

function readRange(value: unknown): PhrasingRange {
  const data = fields(value, ["id"], ["label", "families", "keys", "itemIds", "contains"]);
  const range: PhrasingRange = {
    id: id(data.id, "问法范围编号"),
    label: data.label === undefined ? null : labelText(data.label, "问法范围名称", 80),
    families: [],
    keys: [],
    itemIds: [],
    contains: null,
    containsNormalized: null,
  };
  if (data.families !== undefined) {
    range.families = list(data.families, "家族编号", 1, 32).map((item) => id(item, "问法家族"));
  }
  if (data.keys !== undefined) {
    range.keys = list(data.keys, "问法键", 1, 64).map((item) => id(item, "问法键"));
  }
  if (data.itemIds !== undefined) {
    range.itemIds = list(data.itemIds, "登记问句编号", 1, 200).map((item) => id(item, "问句编号"));
  }
  if (data.contains !== undefined) {
    range.contains = labelText(data.contains, "范围字面片段", 120);
    range.containsNormalized = normalizeMatch(range.contains);
  }
  if (range.families.length === 0 && range.keys.length === 0
    && range.itemIds.length === 0 && !range.containsNormalized) {
    invalid("每个问法范围至少登记一种匹配凭据（家族、问法键、问句或字面片段）");
  }
  const all = [...range.families, ...range.keys, ...range.itemIds];
  if (new Set(all).size !== all.length) {
    invalid("同一问法范围中的登记凭据有重复");
  }
  return range;
}

export function readScope(value: unknown, actor: string, at: string): AuditScope {
  const data = fields(value, ["id", "name", "taxonomy", "channels", "ranges"], ["note"]);
  const scopeId = id(data.id, "登记范围编号");
  const channelRows = list(data.channels, "登记渠道", 1, channels.length)
    .map((item) => choice(item, "采集渠道", channels));
  if (new Set(channelRows).size !== channelRows.length) {
    invalid("登记渠道有重复");
  }
  const ranges = list(data.ranges, "问法范围", 1, 12).map(readRange);
  if (new Set(ranges.map((range) => range.id)).size !== ranges.length) {
    invalid("问法范围编号有重复");
  }
  return {
    id: scopeId,
    name: labelText(data.name, "登记范围名称", 120),
    taxonomy: id(data.taxonomy, "标注规范编号"),
    channels: channelRows,
    ranges,
    note: data.note === undefined ? null : labelText(data.note, "范围说明", 500),
    createdBy: actor,
    createdAt: at,
  };
}

export interface ChannelCap {
  id: string;
  channel: Channel;
  taxonomy: string | null;
  maxErrorRate: number;
  confidence: number;
  note: string | null;
  actor: string;
  registeredAt: string;
}

export function readCap(value: unknown, actor: string, at: string, intentTaxonomies: readonly string[]): ChannelCap {
  const data = fields(value, ["id", "channel", "maxErrorRate"], ["taxonomy", "confidence", "note"]);
  const maxErrorRate = data.maxErrorRate;
  if (typeof maxErrorRate !== "number" || !Number.isFinite(maxErrorRate)
    || maxErrorRate <= 0 || maxErrorRate >= 1) {
    invalid("可容忍误分上限须为 0 至 1 之间的小数（不含端点）");
  }
  let confidence = 0.95;
  if (data.confidence !== undefined) {
    confidence = data.confidence as number;
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0.5 || confidence > 0.9999) {
      invalid("置信水平须在 0.5 至 0.9999 之间");
    }
  }
  let taxonomy: string | null = null;
  if (data.taxonomy !== undefined && data.taxonomy !== null) {
    taxonomy = id(data.taxonomy, "标注规范编号");
    if (!intentTaxonomies.includes(taxonomy)) {
      invalid("上限所属标注规范不存在");
    }
  }
  return {
    id: id(data.id, "上限登记编号"),
    channel: choice(data.channel, "采集渠道", channels),
    taxonomy,
    maxErrorRate,
    confidence,
    note: data.note === undefined ? null : labelText(data.note, "上限说明", 500),
    actor,
    registeredAt: at,
  };
}

export interface ScopeMatch {
  matched: boolean;
  rangeId: string | null;
  matchedBy: string[];
}

export function matchScope(intake: Pick<IntakeRecord, "channel" | "family" | "phrasingKey" | "id" | "questionId" | "normalized">,
  scope: AuditScope): ScopeMatch {
  if (!scope.channels.includes(intake.channel)) {
    return { matched: false, rangeId: null, matchedBy: [] };
  }
  for (const range of scope.ranges) {
    const matchedBy: string[] = [];
    if (range.families.includes(intake.family)) {
      matchedBy.push(`family:${intake.family}`);
    }
    if (range.keys.includes(intake.phrasingKey)) {
      matchedBy.push(`key:${intake.phrasingKey}`);
    }
    if (range.itemIds.includes(intake.id) || range.itemIds.includes(intake.questionId)) {
      matchedBy.push(`item:${intake.id}`);
    }
    if (range.containsNormalized && intake.normalized.includes(range.containsNormalized)) {
      matchedBy.push(`contains:${range.id}`);
    }
    if (matchedBy.length > 0) {
      return { matched: true, rangeId: range.id, matchedBy: [`range:${range.id}`, ...matchedBy] };
    }
  }
  return { matched: false, rangeId: null, matchedBy: [] };
}

/* ---------------------------------- 抽查抽样 ---------------------------------- */

export interface FrameCluster {
  key: string;
  normalized: string;
  family: string;
  channel: Channel;
  rangeId: string;
  matchedBy: string[];
  intakeIds: string[];
  representativeIntakeId: string;
  occurrences: number;
}

export interface RoundPolicy {
  mode: "uniform" | "stratified";
  draws: number | null;
  quotas: Partial<Record<Channel, number>>;
  seed: string;
}

export interface SelectionCredential {
  rng: typeof AUDIT_RNG;
  seed: string;
  seedHash: string;
  frameFingerprint: string;
  probability: number;
  randomU32: string;
  stratum: string;
  stratumSize: number;
  stratumDrawn: number;
  drawRank: number;
  supplementIndex: number | null;
  supplementReason: string | null;
  supplementReplaces: string[];
}

export interface SelectionRecord {
  id: string;
  purpose: SelectionPurpose;
  roundId: string | null;
  campaignId: string | null;
  scopeId: string | null;
  intakeId: string;
  phrasingKey: string;
  channel: Channel;
  rangeId: string | null;
  stratum: string;
  drawRank: number;
  probability: number;
  credential: SelectionCredential | Record<string, unknown>;
  status: SelectionStatus;
  dispositionReason: string | null;
  replaces: string | null;
  replacedBy: string | null;
  matchedSignals: string[];
  createdAt: string;
}

export interface SupplementRecord {
  id: string;
  index: number;
  at: string;
  reason: string;
  count: number;
  replace: string[];
  selectionIds: string[];
}

export interface RoundRecord {
  id: string;
  scopeId: string;
  shift: string | null;
  seed: string;
  policy: RoundPolicy;
  frame: FrameCluster[];
  excludedCorrected: { key: string; reason: string }[];
  frameFingerprint: string;
  status: "dispatched" | "closed";
  createdBy: string;
  createdAt: string;
  supplements: SupplementRecord[];
}

export function readRoundCommand(value: unknown): {
  id: string;
  scopeId: string;
  shift: string | null;
  seed: string;
  draws: number | null;
  quotas: Partial<Record<Channel, number>> | null;
  note: string | null;
} {
  const data = fields(value, ["id", "scopeId", "seed"], ["shift", "draws", "quotas", "note"]);
  const seed = id(data.seed, "抽查种子");
  let draws: number | null = null;
  let quotas: Partial<Record<Channel, number>> | null = null;
  if (data.draws !== undefined && data.quotas !== undefined) {
    invalid("统一名额与分渠道配额只能选择一种");
  }
  if (data.draws !== undefined) {
    draws = integer(data.draws, "抽查问法数", 1, 500);
  }
  if (data.quotas !== undefined) {
    const rows = fields(data.quotas, [], [...channels]);
    const parsed: Partial<Record<Channel, number>> = {};
    for (const channel of channels) {
      if (Object.hasOwn(rows, channel)) {
        parsed[channel] = integer(rows[channel], `渠道 ${channel} 配额`, 1, 500);
      }
    }
    if (Object.keys(parsed).length === 0) {
      invalid("分渠道配额至少登记一个渠道");
    }
    quotas = parsed;
  }
  if (draws === null && quotas === null) {
    invalid("须提供 draws 统一名额或 quotas 分渠道配额");
  }
  return {
    id: id(data.id, "抽查轮次编号"),
    scopeId: id(data.scopeId, "登记范围编号"),
    shift: data.shift === undefined ? null : id(data.shift, "晚场编号"),
    seed,
    draws,
    quotas,
    note: data.note === undefined ? null : labelText(data.note, "轮次说明", 500),
  };
}

export function seedHash(seed: string, domain: string): string {
  return createHash("sha256").update(`${domain}\n${seed}`, "utf8").digest("hex");
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function u32FromHash(hex: string): number {
  return Number.parseInt(hex.slice(0, 8), 16) >>> 0;
}

export interface DrawnUnit {
  cluster: FrameCluster;
  randomU32: number;
  probability: number;
  stratumSize: number;
  stratumDrawn: number;
}

/**
 * 确定性的无放回簇抽样：每个问法键是一个观察单位，模板的重复来件只构成簇内次数。
 * 随机值由种子派生并随选择凭据留存，任何人可用同一种子与冻结帧复算同一批名单。
 */
export function drawClusters(
  frame: readonly FrameCluster[],
  policy: RoundPolicy,
  frameFingerprint: string,
  options: { supplementIndex?: number | null; supplementReason?: string | null; supplementReplaces?: string[] } = {},
): { units: DrawnUnit[]; credentials: Array<Omit<SelectionCredential, "drawRank">> } {
  const domain = options.supplementIndex ? `audit-supplement-${options.supplementIndex}` : "audit-round-v1";
  const hash = seedHash(policy.seed, domain);
  const rng = mulberry32(u32FromHash(hash));
  const randomFor = new Map<string, number>();
  for (const cluster of frame) {
    randomFor.set(cluster.key, Math.floor(rng() * 0x1_0000_0000) >>> 0);
  }
  const credentials: Array<Omit<SelectionCredential, "drawRank">> = [];
  const units: DrawnUnit[] = [];

  const emit = (cluster: FrameCluster, probability: number, stratumSize: number, stratumDrawn: number, randomU32: number) => {
    units.push({ cluster, randomU32, probability, stratumSize, stratumDrawn });
    credentials.push({
      rng: AUDIT_RNG,
      seed: policy.seed,
      seedHash: hash,
      frameFingerprint,
      probability,
      randomU32: randomU32.toString(16).padStart(8, "0"),
      stratum: cluster.channel,
      stratumSize,
      stratumDrawn,
      supplementIndex: options.supplementIndex ?? null,
      supplementReason: options.supplementReason ?? null,
      supplementReplaces: options.supplementReplaces ?? [],
    });
  };

  if (policy.mode === "uniform" || !policy.quotas || Object.keys(policy.quotas).length === 0) {
    const wanted = Math.min(policy.draws ?? frame.length, frame.length);
    const ordered = [...frame].sort((a, b) => {
      const ra = randomFor.get(a.key)!;
      const rb = randomFor.get(b.key)!;
      return ra - rb || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    const chosen = ordered.slice(0, wanted);
    const probability = frame.length === 0 ? 0 : wanted / frame.length;
    for (const cluster of chosen) {
      emit(cluster, probability, frame.length, wanted, randomFor.get(cluster.key)!);
    }
    return { units, credentials };
  }

  for (const channel of channels) {
    const quota = policy.quotas[channel];
    if (quota === undefined) {
      continue;
    }
    const pool = frame.filter((cluster) => cluster.channel === channel)
      .sort((a, b) => {
        const ra = randomFor.get(a.key)!;
        const rb = randomFor.get(b.key)!;
        return ra - rb || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      });
    const wanted = Math.min(quota, pool.length);
    const probability = pool.length === 0 ? 0 : wanted / pool.length;
    for (const cluster of pool.slice(0, wanted)) {
      emit(cluster, probability, pool.length, wanted, randomFor.get(cluster.key)!);
    }
  }
  return { units, credentials };
}

/* ---------------------------------- 统计与上限判定 ---------------------------------- */

export interface WilsonInterval {
  lower: number | null;
  upper: number | null;
  confidence: number;
}

export function wilson(k: number, n: number, confidence = 0.95): WilsonInterval {
  if (n <= 0) {
    return { lower: null, upper: null, confidence };
  }
  const z = confidence === 0.99 ? 2.5758 : confidence === 0.9 ? 1.6449 : 1.959964;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half), confidence };
}

export type CapRecommendation = "resume" | "pause" | "insufficient_evidence" | "no_cap" | "no_data";

export interface CapEvaluation {
  channel: Channel | null;
  cap: ChannelCap | null;
  settled: number;
  confirmedError: number;
  confirmedCorrect: number;
  incomplete: number;
  removed: number;
  totalActive: number;
  errorRate: number | null;
  wilson: WilsonInterval;
  bestCaseRate: number | null; // 未决全部正确：E / N
  worstCaseRate: number | null; // 未决全部错误：(E + U) / N
  recommendation: CapRecommendation;
  reasons: string[];
}

/**
 * 上限判定只使用抽查观察，不使用目的性个案。
 * 恢复建议要求：已复核部分的 Wilson 上界与未决的最坏情形都不越线；
 * 只要未决结果可能把比率推过上限，就只能给出“证据不足”，不得建议恢复自动分流。
 */
export function evaluateCap(input: {
  channel: Channel | null;
  cap: ChannelCap | null;
  confirmedError: number;
  confirmedCorrect: number;
  incomplete: number;
  removed: number;
}): CapEvaluation {
  const { confirmedError: e, confirmedCorrect: c, incomplete: u, removed } = input;
  const settled = e + c;
  const n = settled + u;
  const errorRate = settled > 0 ? e / settled : null;
  const wilsonInterval = wilson(e, settled, input.cap?.confidence ?? 0.95);
  const bestCaseRate = n > 0 ? e / n : null;
  const worstCaseRate = n > 0 ? (e + u) / n : null;
  const reasons: string[] = [];

  if (!input.cap) {
    return {
      channel: input.channel, cap: null, settled, confirmedError: e, confirmedCorrect: c, incomplete: u,
      removed, totalActive: n, errorRate, wilson: wilsonInterval, bestCaseRate, worstCaseRate,
      recommendation: "no_cap", reasons: ["该渠道没有主管事先登记的误分上限，不产生自动分流建议"],
    };
  }
  if (n === 0) {
    return {
      channel: input.channel, cap: input.cap, settled, confirmedError: e, confirmedCorrect: c, incomplete: u,
      removed, totalActive: n, errorRate, wilson: wilsonInterval, bestCaseRate, worstCaseRate,
      recommendation: "no_data", reasons: ["当前范围还没有形成任何可统计的抽查观察"],
    };
  }
  const cap = input.cap.maxErrorRate;
  const settledOverCap = errorRate !== null && errorRate > cap;
  const confirmedAloneOver = bestCaseRate !== null && bestCaseRate > cap;
  const wilsonUpperOver = wilsonInterval.upper !== null && wilsonInterval.upper > cap;
  const worstOver = worstCaseRate !== null && worstCaseRate > cap;

  let recommendation: CapRecommendation;
  if (settledOverCap || confirmedAloneOver) {
    recommendation = "pause";
    reasons.push(`已确认误分率 ${(errorRate! * 100).toFixed(1)}% 已超过上限 ${(cap * 100).toFixed(1)}%`);
    if (confirmedAloneOver) {
      reasons.push(`即便未决全部判对，当前台账误分占比 ${(bestCaseRate! * 100).toFixed(1)}% 仍越线`);
    }
  } else if (!wilsonUpperOver && !worstOver) {
    recommendation = "resume";
    reasons.push(`已复核 ${settled} 份，误分 ${e} 份；置信上界 ${(wilsonInterval.upper! * 100).toFixed(1)}% 与未决最坏情形 ${(worstCaseRate! * 100).toFixed(1)}% 均不超过上限 ${(cap * 100).toFixed(1)}%`);
  } else {
    recommendation = "insufficient_evidence";
    if (wilsonUpperOver) {
      reasons.push(`已确认样本的置信上界 ${(wilsonInterval.upper! * 100).toFixed(1)}% 可能越过上限`);
    }
    if (worstOver) {
      reasons.push(`尚有 ${u} 份未决，若全部为误分，比率可达 ${(worstCaseRate! * 100).toFixed(1)}%，可能越过上限`);
    }
    reasons.push("当前证据只能支持已确认部分，不能据此建议恢复自动分流");
  }
  return {
    channel: input.channel, cap: input.cap, settled, confirmedError: e, confirmedCorrect: c, incomplete: u,
    removed, totalActive: n, errorRate, wilson: wilsonInterval, bestCaseRate, worstCaseRate,
    recommendation, reasons,
  };
}

export function newAuditId(prefix: string): string {
  return `${prefix}-${createHash("sha256").update(`${Date.now()}:${Math.random()}:${prefix}`).digest("hex").slice(0, 20)}`;
}

/* ---------------------------------- 个案用途（目的性派审） ---------------------------------- */

export interface CampaignHints {
  minConfidence: number | null;
  maxConfidence: number | null;
  categories: string[];
  candidateIntents: string[];
  mismatch: boolean;
  highConfidenceAtLeast: number | null;
  phrasingKeys: string[];
  families: string[];
  channels: Channel[];
  limit: number;
}

export interface CampaignRecord {
  id: string;
  name: string;
  mode: "explicit" | "hints";
  scopeId: string | null;
  items: string[];
  hints: CampaignHints | null;
  status: "dispatched" | "closed";
  createdBy: string;
  createdAt: string;
}

export function readCampaign(value: unknown, intentIds: readonly string[]): CampaignRecord {
  const data = fields(value, ["id", "name", "mode"], ["items", "scopeId", "hints"]);
  const mode = choice(data.mode, "派审方式", ["explicit", "hints"] as const);
  const base = {
    id: id(data.id, "个案名单编号"),
    name: labelText(data.name, "个案名单名称", 120),
    mode,
    scopeId: data.scopeId === undefined || data.scopeId === null ? null : id(data.scopeId, "登记范围编号"),
    status: "dispatched" as const,
    createdBy: "",
    createdAt: "",
    items: [] as string[],
    hints: null as CampaignHints | null,
  };
  if (mode === "explicit") {
    const items = list(data.items, "指定来件", 1, 100).map((item) => id(item, "来件编号"));
    if (new Set(items).size !== items.length) {
      invalid("个案名单中的来件有重复");
    }
    base.items = items;
    return base;
  }
  const rawHints = fields(data.hints, [], [
    "minConfidence", "maxConfidence", "categories", "candidateIntents", "mismatch",
    "highConfidenceAtLeast", "phrasingKeys", "families", "channels", "limit",
  ]);
  const hints: CampaignHints = {
    minConfidence: rawHints.minConfidence === undefined ? null
      : confidenceValue(rawHints.minConfidence, "最低置信度"),
    maxConfidence: rawHints.maxConfidence === undefined ? null
      : confidenceValue(rawHints.maxConfidence, "最高置信度"),
    categories: rawHints.categories === undefined ? []
      : list(rawHints.categories, "类别筛选", 1, 32).map((item) => {
        const intent = id(item, "分类器类别");
        if (!intentIds.includes(intent)) {
          invalid("提示中的类别须来自登记规范");
        }
        return intent;
      }),
    candidateIntents: rawHints.candidateIntents === undefined ? []
      : list(rawHints.candidateIntents, "候选意图筛选", 1, 32).map((item) => id(item, "候选意图")),
    mismatch: rawHints.mismatch === undefined ? false : Boolean(rawHints.mismatch),
    highConfidenceAtLeast: rawHints.highConfidenceAtLeast === undefined ? null
      : confidenceValue(rawHints.highConfidenceAtLeast, "高置信阈值"),
    phrasingKeys: rawHints.phrasingKeys === undefined ? []
      : list(rawHints.phrasingKeys, "问法键筛选", 1, 64).map((item) => id(item, "问法键")),
    families: rawHints.families === undefined ? []
      : list(rawHints.families, "家族筛选", 1, 32).map((item) => id(item, "问法家族")),
    channels: rawHints.channels === undefined ? []
      : list(rawHints.channels, "渠道筛选", 1, channels.length).map((item) => choice(item, "采集渠道", channels)),
    limit: rawHints.limit === undefined ? 20 : integer(rawHints.limit, "个案条数上限", 1, 100),
  };
  if (hints.minConfidence !== null && hints.maxConfidence !== null
    && hints.minConfidence > hints.maxConfidence) {
    invalid("置信度区间的下限不能高于上限");
  }
  if (hints.candidateIntents.some((intent) => !intentIds.includes(intent))) {
    invalid("候选意图筛选须使用登记规范内的意图");
  }
  if (hints.categories.length === 0 && hints.candidateIntents.length === 0
    && hints.phrasingKeys.length === 0 && hints.families.length === 0
    && hints.channels.length === 0 && hints.minConfidence === null && hints.maxConfidence === null
    && hints.highConfidenceAtLeast === null && !hints.mismatch) {
    invalid("提示派审至少提供一种分类器或问法线索");
  }
  base.hints = hints;
  return base;
}
