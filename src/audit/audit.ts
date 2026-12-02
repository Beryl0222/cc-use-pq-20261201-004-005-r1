import { conflict, invalid, missing } from "../errors.js";
import { choice, compare, fingerprint, id, integer, labelText, list } from "../input.js";
import type { Actor, Workspace } from "../editing/workspace.js";
import { newQuestion } from "../editing/question.js";
import type { Decision } from "../editing/review.js";
import type { Corpus, AuditReviewRow } from "../storage/corpus.js";
import {
  AUDIT_RNG,
  AUDIT_RULES,
  channels,
  drawClusters,
  evaluateCap,
  matchScope,
  newAuditId,
  phrasingKeyOf,
  readCampaign,
  readCap,
  readIntake,
  readRoundCommand,
  readScope,
  type ChannelCap,
  type FrameCluster,
  type IncompleteReason,
  type IntakeRecord,
  type RoundRecord,
  type SelectionRecord,
  type ScopeMatch,
} from "./model.js";

interface AccountDirectory {
  actor(id: string): Actor | undefined;
}

interface ListPage {
  after?: string;
  limit: number;
}

export interface Disposition {
  bucket: "error" | "correct" | "incomplete" | "displaced" | "withdrawn" | "replaced";
  reason: string | null;
  verdict: "correct" | "misclassified" | null;
}

interface BucketCounts {
  confirmedError: number;
  confirmedCorrect: number;
  incomplete: number;
  displaced: number;
  withdrawn: number;
  replaced: number;
  incompleteReasons: Record<IncompleteReason, number>;
}

const emptyReasons = (): Record<IncompleteReason, number> => ({
  awaiting_first: 0,
  awaiting_second: 0,
  awaiting_adjudication: 0,
  lost_contact: 0,
  reassigned: 0,
  reviewer_dropout: 0,
});

export class AuditService {
  constructor(
    private readonly corpus: Corpus,
    private readonly workspace: Workspace,
    private readonly directory: AccountDirectory,
    private readonly clock: () => string,
  ) {}

  private now(): string {
    return this.clock();
  }

  private taxonomyIds(): string[] {
    return this.corpus.taxonomies("", 1000).map((taxonomy) => taxonomy.id);
  }

  private allIntentIds(): string[] {
    return this.corpus.taxonomies("", 1000).flatMap((taxonomy) => taxonomy.intents.map((intent) => intent.id));
  }

  private requireTaxonomy(taxonomyId: string) {
    return this.corpus.taxonomy(taxonomyId) ?? missing("标注规范");
  }

  private addEvent(intakeId: string, kind: string, actor: string, detail: unknown): void {
    this.corpus.addAuditEvent({
      id: newAuditId("evt"),
      intake: intakeId,
      kind,
      actor,
      detail: JSON.stringify(detail),
      at: this.now(),
    });
  }

  /* ------------------------------ 登记范围与上限 ------------------------------ */

  defineScope(body: unknown, actor: Actor) {
    const scope = readScope(body, actor.id, this.now());
    this.requireTaxonomy(scope.taxonomy);
    if (this.corpus.auditScope(scope.id)) {
      conflict("scope_exists", "登记范围编号已存在，需另建编号");
    }
    this.corpus.addAuditScope(scope, actor.id, scope.createdAt);
    return scope;
  }

  listScopes(options: ListPage) {
    const rows = this.corpus.auditScopes(options.after ?? "", options.limit + 1);
    return { items: rows.slice(0, options.limit), next: rows.length > options.limit ? rows.at(-1)!.id : null };
  }

  scopeDetail(scopeId: string) {
    return this.corpus.auditScope(scopeId) ?? missing("登记范围");
  }

  registerCap(body: unknown, actor: Actor): ChannelCap {
    const cap = readCap(body, actor.id, this.now(), this.taxonomyIds());
    const existing = this.corpus.auditCapByKey(cap.channel, cap.taxonomy);
    if (existing && existing.id !== cap.id) {
      conflict("cap_key_exists", "该渠道（与规范）已登记可容忍上限，修改请沿用原上限编号", { existingId: existing.id });
    }
    this.corpus.upsertAuditCap(cap);
    return cap;
  }

  listCaps(): ChannelCap[] {
    return this.corpus.auditCaps();
  }

  /* ---------------------------------- 来件接收 ---------------------------------- */

  ingest(body: unknown, actor: Actor) {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      invalid("需要 JSON 对象");
    }
    const taxonomyId = id((body as Record<string, unknown>).taxonomy, "标注规范编号");
    const taxonomy = this.requireTaxonomy(taxonomyId);
    const input = readIntake(body, taxonomy.intents.map((intent) => intent.id));
    const at = this.now();

    if (input.sourceRef) {
      const prior = this.corpus.auditIntakeBySourceRef(input.sourceRef);
      if (prior) {
        return { intake: prior, created: false, continuation: this.continuationView(prior) };
      }
    }

    const intakeId = input.id ?? newAuditId("ai");
    const { key, normalized } = phrasingKeyOf(input.text);
    const questionId = input.questionId ?? intakeId;
    if (this.corpus.question(questionId)) {
      conflict("item_exists", "来件对应的语料问句编号已存在", { questionId });
    }
    const family = input.family ?? key;
    const intake: IntakeRecord = {
      id: intakeId,
      sourceRef: input.sourceRef,
      shift: input.shift,
      channel: input.channel,
      batch: input.batch,
      family,
      taxonomy: taxonomyId,
      text: input.text,
      normalized,
      phrasingKey: key,
      note: input.note,
      classification: input.classification,
      questionId,
      createdBy: actor.id,
      receivedAt: at,
    };
    const { question, revision } = newQuestion({
      id: questionId,
      family,
      channel: intake.channel,
      batch: intake.batch,
      taxonomy: taxonomyId,
      text: intake.text,
      note: intake.note || "晚场分类器来件",
    }, actor.id);
    this.corpus.addQuestion(question, revision);
    this.corpus.addAuditIntake(intake);
    this.addEvent(intake.id, "received", actor.id, {
      shift: intake.shift,
      channel: intake.channel,
      phrasingKey: key,
      category: intake.classification.category,
      confidence: intake.classification.confidence,
    });
    return { intake, created: true, continuation: null };
  }

  ingestBatch(body: unknown, actor: Actor) {
    const data = fieldsObject(body);
    const rows = list(data.items, "来件批次", 1, 200);
    const items = rows.map((part) => this.ingest(part, actor));
    return {
      received: items.length,
      items: items.map((result) => ({
        id: result.intake.id,
        created: result.created,
        phrasingKey: result.intake.phrasingKey,
        continuation: result.continuation,
      })),
    };
  }

  private continuationView(intake: IntakeRecord) {
    return {
      intakeId: intake.id,
      shift: intake.shift,
      phrasingKey: intake.phrasingKey,
      review: this.corpus.auditReview(intake.id) ?? null,
      selections: this.corpus.auditSelectionsForIntake(intake.id).map((selection) => ({
        id: selection.id,
        purpose: selection.purpose,
        roundId: selection.roundId,
        campaignId: selection.campaignId,
        status: selection.status,
      })),
    };
  }

  listIntakes(options: ListPage & { shift?: string; channel?: string; batch?: string; phrasingKey?: string }) {
    const rows = this.corpus.auditIntakesPage({ ...options, after: options.after ?? "", limit: options.limit + 1 });
    return { items: rows.slice(0, options.limit), next: rows.length > options.limit ? rows.at(-1)!.id : null };
  }

  intakeDetail(intakeId: string) {
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    return {
      intake,
      review: this.corpus.auditReview(intakeId) ?? null,
      events: this.corpus.auditEvents(intakeId),
      selections: this.corpus.auditSelectionsForIntake(intakeId),
      corrections: this.corpus.auditCorrectionsForKey(intake.phrasingKey),
      backfilled: this.corpus.auditBackfilledIntakes().has(intakeId),
    };
  }

  phrasingView(key: string) {
    const occurrences = this.corpus.allAuditIntakes().filter((intake) => intake.phrasingKey === key);
    if (occurrences.length === 0) {
      missing("问法键");
    }
    return {
      phrasingKey: key,
      occurrences: occurrences.map((intake) => ({
        intake: intake,
        review: this.corpus.auditReview(intake.id) ?? null,
        selections: this.corpus.auditSelectionsForIntake(intake.id),
      })),
      corrections: this.corpus.auditCorrectionsForKey(key),
    };
  }

  /* ---------------------------------- 抽查轮次 ---------------------------------- */

  private buildFrame(scope: ReturnType<AuditService["scopeDetail"]>, shift: string | null) {
    const corrected = new Set(this.corpus.auditCorrectedKeys());
    const clusters = new Map<string, FrameCluster>();
    const excludedCorrected: { key: string; reason: string }[] = [];
    for (const intake of this.corpus.allAuditIntakes()) {
      const match: ScopeMatch = matchScope(intake, scope);
      if (!match.matched || !match.rangeId) {
        continue;
      }
      if (corrected.has(intake.phrasingKey)) {
        if (!excludedCorrected.some((entry) => entry.key === intake.phrasingKey)) {
          excludedCorrected.push({ key: intake.phrasingKey, reason: "same_source_corrected" });
        }
        continue;
      }
      let cluster = clusters.get(intake.phrasingKey);
      if (!cluster) {
        cluster = {
          key: intake.phrasingKey,
          normalized: intake.normalized,
          family: intake.family,
          channel: intake.channel,
          rangeId: match.rangeId,
          matchedBy: [...new Set(match.matchedBy)],
          intakeIds: [],
          representativeIntakeId: "",
          occurrences: 0,
        };
        clusters.set(intake.phrasingKey, cluster);
      }
      cluster.intakeIds.push(intake.id);
    }
    for (const cluster of clusters.values()) {
      cluster.intakeIds.sort(compare);
      cluster.occurrences = cluster.intakeIds.length;
      // 代表选择：优先本轮当班晚场的录入（跨晚场重录各属各轮口径），
      // 其次优先已有派审的来件（让同一来件同时服务两种用途、共享一份审阅），
      // 最后按编号确定性取最早。
      const rank = (intakeId: string): [number, number, string] => {
        const intake = this.corpus.auditIntake(intakeId)!;
        return [
          shift !== null && intake.shift === shift ? 0 : 1,
          this.corpus.auditReview(intakeId) ? 0 : 1,
          intakeId,
        ];
      };
      const representativeId = [...cluster.intakeIds].sort((left, right) => {
        const [shiftL, reviewL, idL] = rank(left);
        const [shiftR, reviewR, idR] = rank(right);
        return shiftL - shiftR || reviewL - reviewR || compare(idL, idR);
      })[0]!;
      cluster.representativeIntakeId = representativeId;
      const representative = this.corpus.auditIntake(representativeId)!;
      cluster.channel = representative.channel;
      const repMatch = matchScope(representative, scope);
      cluster.rangeId = repMatch.rangeId ?? cluster.rangeId;
    }
    const frame = [...clusters.values()].sort((left, right) => compare(left.key, right.key));
    return { frame, excludedCorrected };
  }

  createRound(body: unknown, actor: Actor) {
    const command = readRoundCommand(body);
    const scope = this.scopeDetail(command.scopeId);
    if (this.corpus.auditRound(command.id)) {
      conflict("round_exists", "抽查轮次编号已存在");
    }
    const { frame, excludedCorrected } = this.buildFrame(scope, command.shift);
    if (frame.length === 0) {
      conflict("empty_frame", "登记范围内没有派出前可核对的合格问法键", { scopeId: scope.id });
    }
    const policy: RoundRecord["policy"] = command.quotas
      ? { mode: "stratified", draws: null, quotas: command.quotas, seed: command.seed }
      : { mode: "uniform", draws: command.draws, quotas: {}, seed: command.seed };
    if (policy.mode === "stratified" && command.quotas) {
      for (const channel of channels) {
        const quota = command.quotas[channel];
        if (quota === undefined) {
          continue;
        }
        const available = frame.filter((cluster) => cluster.channel === channel).length;
        if (quota > available) {
          conflict("quota_exceeds_frame", `渠道 ${channel} 的配额超过帧内可抽问法键数`, {
            channel, quota, available,
          });
        }
      }
    }
    const frameFingerprint = fingerprint({
      rules: AUDIT_RULES,
      scopeId: scope.id,
      frame: frame.map((cluster) => ({
        key: cluster.key, channel: cluster.channel, rangeId: cluster.rangeId,
        intakeIds: cluster.intakeIds, representative: cluster.representativeIntakeId,
      })),
    });
    const round: RoundRecord = {
      id: command.id,
      scopeId: scope.id,
      shift: command.shift,
      seed: command.seed,
      policy,
      frame,
      excludedCorrected,
      frameFingerprint,
      status: "dispatched",
      createdBy: actor.id,
      createdAt: this.now(),
      supplements: [],
    };
    this.corpus.addAuditRound(round);
    const { units, credentials } = drawClusters(frame, policy, frameFingerprint);
    this.persistDraws(round, units, credentials, {
      supplementIndex: null, reason: null, replaces: [], actor: actor.id, startRank: 0,
    });
    return this.roundDetail(round.id);
  }

  private persistDraws(
    round: RoundRecord,
    units: ReturnType<typeof drawClusters>["units"],
    credentials: ReturnType<typeof drawClusters>["credentials"],
    options: {
      supplementIndex: number | null; reason: string | null; replaces: string[];
      actor: string; startRank: number;
    },
  ): SelectionRecord[] {
    const created: SelectionRecord[] = [];
    units.forEach((unit, index) => {
      const rank = options.startRank + index + 1;
      const credential = { ...credentials[index]!, drawRank: rank };
      const selection: SelectionRecord = {
        id: newAuditId("sel"),
        purpose: "sample",
        roundId: round.id,
        campaignId: null,
        scopeId: round.scopeId,
        intakeId: unit.cluster.representativeIntakeId,
        phrasingKey: unit.cluster.key,
        channel: unit.cluster.channel,
        rangeId: unit.cluster.rangeId,
        stratum: unit.cluster.channel,
        drawRank: rank,
        probability: unit.probability,
        credential,
        status: "drawn",
        dispositionReason: null,
        replaces: null,
        replacedBy: null,
        matchedSignals: [`frame_range:${unit.cluster.rangeId ?? "none"}`],
        createdAt: this.now(),
      };
      this.corpus.addAuditSelection(selection);
      this.ensureReview(selection.intakeId);
      this.addEvent(selection.intakeId, "selected_sample", options.actor, {
        selectionId: selection.id, roundId: round.id, rank,
        supplementIndex: options.supplementIndex, reason: options.reason,
      });
      created.push(selection);
    });
    return created;
  }

  listRounds(options: ListPage & { scopeId?: string }) {
    const rows = this.corpus.auditRounds(options.after ?? "", options.limit + 1, options.scopeId);
    const items = rows.slice(0, options.limit).map((round) => ({
      id: round.id,
      scopeId: round.scopeId,
      shift: round.shift,
      seed: round.seed,
      policy: round.policy,
      frameClusters: round.frame.length,
      frameOccurrences: round.frame.reduce((sum, cluster) => sum + cluster.occurrences, 0),
      excludedCorrected: round.excludedCorrected.length,
      supplements: round.supplements.length,
      status: round.status,
      createdBy: round.createdBy,
      createdAt: round.createdAt,
    }));
    return { items, next: rows.length > options.limit ? rows.at(-1)!.id : null };
  }

  roundDetail(roundId: string) {
    const round = this.corpus.auditRound(roundId) ?? missing("抽查轮次");
    const selections = this.corpus.auditSelectionsForRound(roundId);
    return {
      round,
      selections: selections.map((selection) => this.selectionView(selection)),
      report: this.roundReport(roundId),
    };
  }

  private selectionView(selection: SelectionRecord) {
    const intake = this.corpus.auditIntake(selection.intakeId);
    const review = this.corpus.auditReview(selection.intakeId);
    return {
      selection,
      disposition: this.deriveDisposition(selection),
      intake: intake ? {
        id: intake.id,
        shift: intake.shift,
        channel: intake.channel,
        batch: intake.batch,
        family: intake.family,
        text: intake.text,
        phrasingKey: intake.phrasingKey,
        classification: intake.classification,
      } : null,
      review: review ?? null,
    };
  }

  supplementRound(roundId: string, body: unknown, actor: Actor) {
    const round = this.corpus.auditRound(roundId) ?? missing("抽查轮次");
    const data = fieldsObject(body);
    const reason = labelText(data.reason, "补抽理由", 300);
    const replace = data.replace === undefined ? [] : list(data.replace, "替换名额", 1, 100).map((item) => id(item, "原选择编号"));
    const count = data.count === undefined ? Math.max(1, replace.length) : integer(data.count, "补抽问法数", 1, 100);
    const existing = this.corpus.auditSelectionsForRound(roundId);
    const byId = new Map(existing.map((selection) => [selection.id, selection]));
    for (const replaceId of replace) {
      const target = byId.get(replaceId);
      if (!target || target.roundId !== roundId) {
        conflict("replace_target_missing", "待替换的选择不属于该轮次", { replaceId });
      }
    }
    const selectedKeys = new Set(existing.map((selection) => selection.phrasingKey));
    const pool = round.frame.filter((cluster) => !selectedKeys.has(cluster.key));
    if (pool.length === 0) {
      conflict("supplement_frame_exhausted", "原宣布帧中已没有未抽中的问法键可补抽");
    }
    const index = round.supplements.length + 1;
    const supplementPolicy: RoundRecord["policy"] = {
      mode: "uniform", draws: count, quotas: {}, seed: round.seed,
    };
    const { units, credentials } = drawClusters(pool, supplementPolicy, round.frameFingerprint, {
      supplementIndex: index, supplementReason: reason, supplementReplaces: replace,
    });
    if (units.length === 0) {
      conflict("supplement_frame_exhausted", "补抽名额超过原帧剩余问法键");
    }
    const startRank = existing.reduce((max, selection) => Math.max(max, selection.drawRank), 0);
    const created = this.persistDraws(round, units, credentials, {
      supplementIndex: index, reason, replaces: replace, actor: actor.id, startRank,
    });
    const supplementId = newAuditId("sup");
    round.supplements.push({
      id: supplementId, index, at: this.now(), reason, count: created.length,
      replace, selectionIds: created.map((selection) => selection.id),
    });
    this.corpus.updateAuditRoundDocument(round);

    if (replace.length > 0) {
      const paired = replace.length === created.length;
      replace.forEach((replaceId, position) => {
        const target = byId.get(replaceId)!;
        const replacement = paired ? created[position] : null;
        this.corpus.updateAuditSelection(replaceId, {
          status: "replaced",
          dispositionReason: reason,
          replacedBy: replacement ? replacement.id : created.map((selection) => selection.id).join(","),
        });
        this.addEvent(target.intakeId, "slot_replaced", actor.id, {
          reason, replacementIds: created.map((selection) => selection.id), supplementId,
        });
        if (replacement) {
          this.corpus.updateAuditSelection(replacement.id, { replaces: replaceId });
        }
      });
    }
    return this.roundDetail(roundId);
  }

  reconcileRound(roundId: string, actor: Actor) {
    this.corpus.auditRound(roundId) ?? missing("抽查轮次");
    const selections = this.corpus.auditSelectionsForRound(roundId);
    const changes: Array<{ selectionId: string; intakeId: string; from: string; to: string }> = [];
    for (const selection of selections) {
      if (selection.status !== "drawn" && selection.status !== "blocked") {
        continue;
      }
      const intake = this.corpus.auditIntake(selection.intakeId);
      if (!intake) {
        continue;
      }
      const question = this.corpus.question(intake.questionId);
      const review = this.corpus.auditReview(selection.intakeId);
      if (question?.withdrawn) {
        this.corpus.updateAuditSelection(selection.id, {
          status: "withdrawn", dispositionReason: "question_withdrawn",
        });
        this.addEvent(intake.id, "selection_withdrawn", actor.id, { selectionId: selection.id });
        changes.push({ selectionId: selection.id, intakeId: intake.id, from: selection.status, to: "withdrawn" });
        continue;
      }
      if (review && question && question.latest > review.revision) {
        this.corpus.updateAuditSelection(selection.id, {
          status: "displaced",
          dispositionReason: `revision_${review.revision}_to_${question.latest}`,
        });
        this.corpus.upsertAuditReview({ ...review, status: "displaced", updatedAt: this.now() });
        this.addEvent(intake.id, "selection_displaced", actor.id, {
          selectionId: selection.id, fromRevision: review.revision, toRevision: question.latest,
        });
        changes.push({
          selectionId: selection.id, intakeId: intake.id,
          from: `revision:${review.revision}`, to: `revision:${question.latest}`,
        });
      }
    }
    return { roundId, changes, note: "改稿移出只影响该名额在原抽查中的计数；已确认的别件结果保持原用途" };
  }

  /* ---------------------------------- 统计报告 ---------------------------------- */

  private deriveDisposition(selection: SelectionRecord): Disposition {
    if (selection.status === "completed") {
      const review = this.corpus.auditReview(selection.intakeId);
      const verdict = review?.verdict ?? null;
      return {
        bucket: verdict === "misclassified" ? "error" : "correct",
        reason: null,
        verdict: verdict === "correct" || verdict === "misclassified" ? verdict : null,
      };
    }
    if (selection.status === "replaced") {
      return { bucket: "replaced", reason: selection.dispositionReason, verdict: null };
    }
    if (selection.status === "displaced") {
      return { bucket: "displaced", reason: selection.dispositionReason ?? "revision_changed", verdict: null };
    }
    if (selection.status === "withdrawn") {
      return { bucket: "withdrawn", reason: selection.dispositionReason ?? "withdrawn", verdict: null };
    }
    const intake = this.corpus.auditIntake(selection.intakeId);
    const review = this.corpus.auditReview(selection.intakeId);
    const question = intake ? this.corpus.question(intake.questionId) : undefined;
    if (question?.withdrawn) {
      return { bucket: "withdrawn", reason: "question_withdrawn", verdict: null };
    }
    if (review?.status === "displaced" || (review && question && question.latest > review.revision)) {
      return {
        bucket: "displaced",
        reason: review ? `revision_${review.revision}_to_${question?.latest ?? "?"}` : "revision_changed",
        verdict: null,
      };
    }
    if (review?.holdReason === "lost_contact") {
      return { bucket: "incomplete", reason: "lost_contact", verdict: null };
    }
    if (review?.holdReason === "reassigned") {
      return { bucket: "incomplete", reason: "reassigned", verdict: null };
    }
    if (review?.holdReason === "dropout") {
      return { bucket: "incomplete", reason: "reviewer_dropout", verdict: null };
    }
    switch (review?.status) {
      case "disputed":
        return { bucket: "incomplete", reason: "awaiting_adjudication", verdict: null };
      case "awaiting_second":
        return { bucket: "incomplete", reason: "awaiting_second", verdict: null };
      case "settled": {
        const verdict = review.verdict ?? "correct";
        return { bucket: verdict === "misclassified" ? "error" : "correct", reason: null, verdict };
      }
      case "open":
      default:
        return { bucket: "incomplete", reason: "awaiting_first", verdict: null };
    }
  }

  private countDispositions(selections: readonly SelectionRecord[]): BucketCounts {
    const counts: BucketCounts = {
      confirmedError: 0,
      confirmedCorrect: 0,
      incomplete: 0,
      displaced: 0,
      withdrawn: 0,
      replaced: 0,
      incompleteReasons: emptyReasons(),
    };
    for (const selection of selections) {
      const disposition = this.deriveDisposition(selection);
      switch (disposition.bucket) {
        case "error": counts.confirmedError += 1; break;
        case "correct": counts.confirmedCorrect += 1; break;
        case "displaced": counts.displaced += 1; break;
        case "withdrawn": counts.withdrawn += 1; break;
        case "replaced": counts.replaced += 1; break;
        case "incomplete":
          counts.incomplete += 1;
          counts.incompleteReasons[(disposition.reason as IncompleteReason) ?? "awaiting_first"] += 1;
          break;
      }
    }
    return counts;
  }

  private capFor(scope: ReturnType<AuditService["scopeDetail"]>, channel: string): ChannelCap | null {
    return this.corpus.auditCapByKey(channel, scope.taxonomy)
      ?? this.corpus.auditCapByKey(channel, null)
      ?? this.corpus.auditCaps().find((cap) => cap.channel === channel && cap.taxonomy === null)
      ?? null;
  }

  roundReport(roundId: string) {
    const round = this.corpus.auditRound(roundId) ?? missing("抽查轮次");
    const scope = this.corpus.auditScope(round.scopeId) ?? null;
    const selections = this.corpus.auditSelectionsForRound(roundId);
    const totals = this.countDispositions(selections);

    const channelEvaluations = channels
      .filter((channel) => scope ? scope.channels.includes(channel) : selections.some((s) => s.channel === channel))
      .map((channel) => {
        const slice = selections.filter((selection) => selection.channel === channel);
        const counts = this.countDispositions(slice);
        const cap = scope ? this.capFor(scope, channel) : null;
        const evaluation = evaluateCap({
          channel,
          cap,
          confirmedError: counts.confirmedError,
          confirmedCorrect: counts.confirmedCorrect,
          incomplete: counts.incomplete,
          removed: counts.displaced + counts.withdrawn + counts.replaced,
        });
        return { channel, counts, evaluation };
      });

    const pooled = evaluateCap({
      channel: null,
      cap: null,
      confirmedError: totals.confirmedError,
      confirmedCorrect: totals.confirmedCorrect,
      incomplete: totals.incomplete,
      removed: totals.displaced + totals.withdrawn + totals.replaced,
    });

    const recommendationOrder: Record<string, number> = {
      pause: 4, insufficient_evidence: 3, resume: 2, no_cap: 1, no_data: 0,
    };
    const overallRecommendation = channelEvaluations
      .map((entry) => entry.evaluation.recommendation)
      .sort((left, right) => recommendationOrder[right]! - recommendationOrder[left]!)[0]
      ?? "no_data";
    const overallReasons = channelEvaluations.flatMap((entry) =>
      entry.evaluation.recommendation === "resume" || entry.evaluation.recommendation === "pause"
        || entry.evaluation.recommendation === "insufficient_evidence"
        ? [`[${entry.channel}] ${entry.evaluation.reasons.join("；")}`]
        : []);

    const observations = selections.map((selection) => {
      const disposition = this.deriveDisposition(selection);
      const intake = this.corpus.auditIntake(selection.intakeId);
      const review = this.corpus.auditReview(selection.intakeId);
      const decision = review?.labelDocument ? JSON.parse(review.labelDocument) as Decision : null;
      const credential = selection.credential as { supplementIndex?: number | null };
      return {
        selectionId: selection.id,
        roundId: round.id,
        scopeId: round.scopeId,
        intakeId: selection.intakeId,
        phrasingKey: selection.phrasingKey,
        channel: selection.channel,
        rangeId: selection.rangeId,
        drawRank: selection.drawRank,
        selectionStatus: selection.status,
        bucket: disposition.bucket,
        dispositionReason: disposition.reason,
        verdict: disposition.verdict,
        reviewStatus: review?.status ?? "open",
        holdReason: review?.holdReason ?? null,
        classifier: intake?.classification ?? null,
        humanIntent: review?.humanIntent ?? null,
        formedMethod: decision?.method ?? null,
        reviewers: decision?.reviewers ?? [],
        supplementIndex: credential.supplementIndex ?? null,
        text: intake?.text ?? null,
      };
    });

    const unreachable = observations.filter((item) =>
      item.bucket === "incomplete" && (item.dispositionReason === "lost_contact" || item.dispositionReason === "reviewer_dropout"));
    const coverage = (scope?.channels ?? channels).map((channel) => ({
      channel,
      frameClusters: round.frame.filter((cluster) => cluster.channel === channel).length,
      drawnSelections: selections.filter((selection) => selection.channel === channel && selection.status !== "replaced").length,
      activeObservations: observations.filter((item) => item.channel === channel && ["error", "correct", "incomplete"].includes(item.bucket)).length,
    }));

    const supported: string[] = [];
    const cannotJudge: string[] = [];
    supported.push(`已复核形成标签 ${totals.confirmedError + totals.confirmedCorrect} 份：真错 ${totals.confirmedError}、已确认未错 ${totals.confirmedCorrect}`);
    if (totals.incomplete > 0) {
      cannotJudge.push(`未完成 ${totals.incomplete} 份（${Object.entries(totals.incompleteReasons)
        .filter(([, value]) => value > 0).map(([reason, value]) => `${reason}=${value}`).join("、")}）`);
    }
    if (totals.displaced + totals.withdrawn > 0) {
      cannotJudge.push(`改稿移出 ${totals.displaced} 份、撤回 ${totals.withdrawn} 份，不占原抽查观察名额但保留台账`);
    }
    if (unreachable.length > 0) {
      cannotJudge.push(`接触不到的来件 ${unreachable.length} 份：${unreachable.map((item) => item.intakeId).join("、")}`);
    }
    if (overallRecommendation === "insufficient_evidence") {
      cannotJudge.push("未决结果可能使误分率跨过渠道上限，当前不能支持恢复自动分流");
    }

    return {
      report: "audit-round-report-v1",
      rules: AUDIT_RULES,
      round: {
        id: round.id, scopeId: round.scopeId, shift: round.shift, seed: round.seed,
        policy: round.policy, status: round.status, createdAt: round.createdAt,
        frameFingerprint: round.frameFingerprint,
      },
      scope: scope ? { id: scope.id, name: scope.name, taxonomy: scope.taxonomy, channels: scope.channels } : null,
      announced: {
        frameClusters: round.frame.length,
        frameOccurrences: round.frame.reduce((sum, cluster) => sum + cluster.occurrences, 0),
        excludedCorrected: round.excludedCorrected,
        rng: AUDIT_RNG,
        strata: coverage,
        supplements: round.supplements,
      },
      supervisorBuckets: {
        confirmedTrueErrors: totals.confirmedError,
        confirmedCorrect: totals.confirmedCorrect,
        incomplete: totals.incomplete,
        incompleteReasons: totals.incompleteReasons,
        displaced: totals.displaced,
        withdrawn: totals.withdrawn,
        replacedBySupplement: totals.replaced,
      },
      estimate: pooled,
      channelEvaluations,
      conclusion: {
        recommendation: overallRecommendation,
        reasons: overallReasons,
        supported,
        cannotJudge,
        routingAdvice: overallRecommendation === "resume"
          ? "证据支持在登记上限内恢复该渠道自动分流"
          : overallRecommendation === "pause"
            ? "已确认误分越过登记上限，应暂停该渠道自动分流并优先修正真错"
            : overallRecommendation === "insufficient_evidence"
              ? "证据不足：不得据此恢复自动分流，应先办结未决审阅或补抽"
              : "缺少上限或观察，无法给出分流建议",
      },
      unreachable,
      observations,
    };
  }

  channelDecision(channelInput: string, shift?: string) {
    const channel = choice(channelInput, "采集渠道", channels);
    const caps = this.corpus.auditCaps().filter((cap) => cap.channel === channel);
    const rounds = this.corpus.auditRounds("", 500)
      .map((round) => ({ round, scope: this.corpus.auditScope(round.scopeId) }))
      .filter((entry) => entry.scope?.channels.includes(channel))
      .filter((entry) => !shift || entry.round.shift === shift)
      .sort((left, right) => compare(right.round.createdAt + right.round.id, left.round.createdAt + left.round.id));
    const newest = rounds[0];
    if (!newest) {
      return { channel, caps, round: null, evaluation: null };
    }
    const report = this.roundReport(newest.round.id);
    const slice = report.channelEvaluations.find((entry) => entry.channel === channel) ?? null;
    return {
      channel,
      caps,
      round: { id: newest.round.id, shift: newest.round.shift, createdAt: newest.round.createdAt },
      counts: slice?.counts ?? null,
      evaluation: slice?.evaluation ?? null,
    };
  }

  /* ---------------------------------- 个案名单 ---------------------------------- */

  createCampaign(body: unknown, actor: Actor) {
    const command = readCampaign(body, this.allIntentIds());
    if (this.corpus.auditCampaign(command.id)) {
      conflict("campaign_exists", "个案名单编号已存在");
    }
    command.createdBy = actor.id;
    command.createdAt = this.now();

    type Picked = { intake: IntakeRecord; signals: string[] };
    const picked: Picked[] = [];
    const seen = new Set<string>();

    if (command.mode === "explicit") {
      for (const intakeId of command.items) {
        const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
        if (seen.has(intake.id)) {
          continue;
        }
        seen.add(intake.id);
        picked.push({ intake, signals: ["explicit_registration"] });
      }
    } else if (command.hints) {
      const hints = command.hints;
      const scope = command.scopeId ? this.scopeDetail(command.scopeId) : null;
      const candidates = this.corpus.allAuditIntakes()
        .filter((intake) => !scope || matchScope(intake, scope).matched)
        .sort((left, right) => compare(left.id, right.id));
      const matched: Array<{ intake: IntakeRecord; signals: string[] }> = [];
      for (const intake of candidates) {
        const classification = intake.classification;
        const signals: string[] = [];
        let passes = true;
        const require = (condition: boolean, signal: string) => {
          if (!condition) {
            passes = false;
          } else {
            signals.push(signal);
          }
        };
        if (hints.channels.length > 0) {
          require(hints.channels.includes(intake.channel), `channel:${intake.channel}`);
        }
        if (hints.families.length > 0) {
          require(hints.families.includes(intake.family), `family:${intake.family}`);
        }
        if (hints.phrasingKeys.length > 0) {
          require(hints.phrasingKeys.includes(intake.phrasingKey), `phrasingKey:${intake.phrasingKey}`);
        }
        if (hints.categories.length > 0) {
          require(hints.categories.includes(classification.category), `category:${classification.category}`);
        }
        if (hints.candidateIntents.length > 0) {
          const hit = classification.candidates.some((candidate) => hints.candidateIntents.includes(candidate.intent));
          require(hit, "candidate_intent_match");
        }
        if (hints.minConfidence !== null) {
          require(classification.confidence >= hints.minConfidence, `confidence>=${hints.minConfidence}`);
        }
        if (hints.maxConfidence !== null) {
          require(classification.confidence <= hints.maxConfidence, `confidence<=${hints.maxConfidence}`);
        }
        if (hints.highConfidenceAtLeast !== null) {
          require(classification.confidence >= hints.highConfidenceAtLeast, `high_confidence>=${hints.highConfidenceAtLeast}`);
        }
        if (hints.mismatch) {
          const hasAlternative = classification.candidates.some((candidate) => candidate.intent !== classification.category);
          require(hasAlternative, "candidate_alternative_present");
        }
        if (passes) {
          matched.push({ intake, signals });
        }
      }
      // 提示派审同样按问法键收敛：模板重复不能凭条目数占满个案时段；
      // 同一键保留编号最小的代表来件，簇内次数记入凭据。
      const representativeByKey = new Map<string, { intake: IntakeRecord; signals: string[]; clusterSize: number }>();
      for (const entry of matched) {
        if (representativeByKey.has(entry.intake.phrasingKey)) {
          continue;
        }
        const clusterSize = candidates.filter((candidate) => candidate.phrasingKey === entry.intake.phrasingKey).length;
        representativeByKey.set(entry.intake.phrasingKey, { ...entry, clusterSize });
      }
      picked.push(...[...representativeByKey.values()].slice(0, hints.limit).map((entry) => ({
        intake: entry.intake,
        signals: [...entry.signals, `phrasing_cluster_size:${entry.clusterSize}`],
      })));
    }

    if (picked.length === 0) {
      conflict("campaign_empty", "按登记提示没有选出任何可派审来件；提示只能定位个案，不能替代抽样");
    }
    this.corpus.addAuditCampaign(command, command.status, actor.id, command.createdAt);
    picked.forEach((entry, index) => {
      const selection: SelectionRecord = {
        id: newAuditId("sel"),
        purpose: "case",
        roundId: null,
        campaignId: command.id,
        scopeId: command.scopeId,
        intakeId: entry.intake.id,
        phrasingKey: entry.intake.phrasingKey,
        channel: entry.intake.channel,
        rangeId: null,
        stratum: entry.intake.channel,
        drawRank: index + 1,
        probability: 0,
        credential: { purpose: "case", mode: command.mode, hints: command.hints, signals: entry.signals, rng: null },
        status: "drawn",
        dispositionReason: null,
        replaces: null,
        replacedBy: null,
        matchedSignals: entry.signals,
        createdAt: this.now(),
      };
      this.corpus.addAuditSelection(selection);
      this.ensureReview(entry.intake.id);
      this.addEvent(entry.intake.id, "selected_case", actor.id, { campaignId: command.id, selectionId: selection.id, signals: entry.signals });
    });
    return this.campaignDetail(command.id);
  }

  listCampaigns(options: ListPage) {
    const rows = this.corpus.auditCampaigns(options.after ?? "", options.limit + 1);
    return { items: rows.slice(0, options.limit), next: rows.length > options.limit ? rows.at(-1)!.id : null };
  }

  campaignDetail(campaignId: string) {
    const campaign = this.corpus.auditCampaign(campaignId) ?? missing("个案名单");
    const selections = this.corpus.auditSelectionsForCampaign(campaignId);
    const items = selections.map((selection) => this.selectionView(selection));
    const counts = this.countDispositions(selections);
    const findings = items
      .filter((item) => item.disposition.bucket === "error")
      .map((item) => ({
        intakeId: item.selection.intakeId,
        text: item.intake?.text ?? null,
        channel: item.selection.channel,
        classifier: item.intake?.classification ?? null,
        humanIntent: item.review?.humanIntent ?? null,
        label: item.review?.labelDocument ? (JSON.parse(item.review.labelDocument) as Decision).annotation : null,
        correction: this.corpus.auditCorrectionsForKey(item.selection.phrasingKey).at(-1) ?? null,
      }));
    return {
      campaign,
      summary: {
        dispatched: selections.length,
        confirmedErrors: counts.confirmedError,
        confirmedCorrect: counts.confirmedCorrect,
        incomplete: counts.incomplete,
        incompleteReasons: counts.incompleteReasons,
      },
      findings,
      items,
    };
  }

  /* ------------------------------ 盲审队列与投票流转 ------------------------------ */

  private ensureReview(intakeId: string): AuditReviewRow {
    const existing = this.corpus.auditReview(intakeId);
    if (existing) {
      return existing;
    }
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const question = this.corpus.question(intake.questionId);
    const row: AuditReviewRow = {
      intake: intakeId,
      question: intake.questionId,
      revision: question?.latest ?? 1,
      status: "open",
      verdict: null,
      humanIntent: null,
      labelDocument: null,
      holdReason: null,
      seat1Actor: null,
      seat2Actor: null,
      updatedAt: this.now(),
    };
    this.corpus.upsertAuditReview(row);
    return row;
  }

  reviewQueue(actor: Actor, options: ListPage) {
    const entries: Array<Record<string, unknown>> = [];
    for (const review of this.corpus.auditReviews()) {
      if (review.status === "settled" || review.status === "displaced") {
        continue;
      }
      const intake = this.corpus.auditIntake(review.intake);
      const question = intake ? this.corpus.question(intake.questionId) : undefined;
      if (!intake || !question || question.withdrawn) {
        continue;
      }
      if (question.latest > review.revision) {
        continue; // 临时改稿后的旧名额不在盲审队列办理
      }
      const revision = this.corpus.revision(question.id, question.latest);
      if (!revision) {
        continue;
      }
      if (actor.id === question.author || actor.id === revision.actor) {
        continue;
      }
      const votes = this.corpus.votes(question.id, question.latest);
      if (votes.some((vote) => vote.actor === actor.id)) {
        continue;
      }
      const decision = this.corpus.decision(question.id, question.latest);
      if (actor.role === "reviewer" && (votes.length >= 2 || decision)) {
        continue;
      }
      if (actor.role === "adjudicator" && (votes.length !== 2 || decision)) {
        continue;
      }
      entries.push({
        intakeId: review.intake,
        questionId: question.id,
        revision: question.latest,
        version: question.version,
        taxonomy: revision.taxonomy,
        text: revision.text,
        voteCount: votes.length,
        state: decision ? "included" : votes.length === 2 ? "disputed" : votes.length === 1 ? "awaiting_second" : "awaiting_review",
      });
    }
    entries.sort((left, right) => compare(String(left.intakeId), String(right.intakeId)));
    const afterIndex = options.after ? entries.findIndex((entry) => entry.intakeId === options.after) : -1;
    const start = afterIndex >= 0 ? afterIndex + 1 : 0;
    const pageRows = entries.slice(start, start + options.limit + 1);
    return {
      items: pageRows.slice(0, options.limit),
      next: pageRows.length > options.limit ? String(pageRows.at(-1)!.intakeId) : null,
    };
  }

  submitVote(intakeId: string, body: unknown, actor: Actor) {
    const review = this.corpus.auditReview(intakeId);
    if (!review) {
      missing("该来件的派审记录");
    }
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const result = this.workspace.vote(intake.questionId, body, actor);
    this.refreshReview(intakeId, true);
    return { ...result, intakeId };
  }

  submitDecision(intakeId: string, body: unknown, actor: Actor) {
    const review = this.corpus.auditReview(intakeId);
    if (!review) {
      missing("该来件的派审记录");
    }
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const result = this.workspace.decide(intake.questionId, body, actor);
    this.refreshReview(intakeId, true);
    return { ...result, intakeId };
  }

  private refreshReview(intakeId: string, resumed: boolean): AuditReviewRow {
    const existing = this.corpus.auditReview(intakeId) ?? missing("派审记录");
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const question = this.corpus.question(intake.questionId);
    const revisionNumber = question?.latest ?? existing.revision;
    const decision = this.corpus.decision(intake.questionId, revisionNumber);
    const votes = this.corpus.votes(intake.questionId, revisionNumber);

    let status: AuditReviewRow["status"] = existing.status;
    let verdict = existing.verdict;
    let humanIntent = existing.humanIntent;
    let labelDocument = existing.labelDocument;
    if (decision) {
      status = "settled";
      labelDocument = JSON.stringify(decision);
      if (decision.annotation.outcome === "include") {
        humanIntent = decision.annotation.intent;
        verdict = decision.annotation.intent === intake.classification.category ? "correct" : "misclassified";
      } else {
        humanIntent = null;
        verdict = "misclassified";
      }
    } else if (question && question.latest > existing.revision) {
      status = "displaced";
    } else if (votes.length >= 2) {
      status = "disputed";
    } else if (votes.length === 1) {
      status = "awaiting_second";
    } else {
      status = "open";
    }

    const updated: AuditReviewRow = {
      ...existing,
      status,
      verdict,
      humanIntent,
      labelDocument,
      holdReason: resumed && !decision ? null : existing.holdReason,
      updatedAt: this.now(),
    };
    this.corpus.upsertAuditReview(updated);

    if (decision && !existing.labelDocument) {
      this.addEvent(intakeId, "settled", "system", {
        verdict, humanIntent, method: decision.method, reviewers: decision.reviewers,
      });
      for (const selection of this.corpus.auditSelectionsForIntake(intakeId)) {
        if (selection.status === "drawn" || selection.status === "blocked") {
          this.corpus.updateAuditSelection(selection.id, { status: "completed" });
        }
      }
    }
    return updated;
  }

  assignReview(intakeId: string, body: unknown, actor: Actor) {
    const review = this.corpus.auditReview(intakeId) ?? missing("派审记录");
    const data = fieldsObject(body);
    const seat = integer(data.seat, "审阅席位", 1, 2);
    const reviewerId = id(data.reviewerId, "审阅人编号");
    const target = this.directory.actor(reviewerId);
    if (!target || target.role !== "reviewer") {
      conflict("reviewer_unknown", "改派对象须是配置中的审阅人角色操作员");
    }
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const question = this.corpus.question(intake.questionId);
    const revision = question ? this.corpus.revision(question.id, question.latest) : undefined;
    if (question && (reviewerId === question.author || (revision && reviewerId === revision.actor))) {
      conflict("reviewer_conflict", "录入者与当前修订者不能审校该稿");
    }
    const updated: AuditReviewRow = {
      ...review,
      seat1Actor: seat === 1 ? reviewerId : review.seat1Actor,
      seat2Actor: seat === 2 ? reviewerId : review.seat2Actor,
      updatedAt: this.now(),
    };
    this.corpus.upsertAuditReview(updated);
    this.addEvent(intakeId, "assigned", actor.id, { seat, reviewerId, note: data.note ?? null });
    return { review: updated };
  }

  reassignReview(intakeId: string, body: unknown, actor: Actor) {
    const review = this.corpus.auditReview(intakeId) ?? missing("派审记录");
    const data = fieldsObject(body);
    const seat = integer(data.seat, "审阅席位", 1, 2);
    const toReviewerId = id(data.toReviewerId, "改派审阅人编号");
    const reason = labelText(data.reason, "改派理由", 300);
    const target = this.directory.actor(toReviewerId);
    if (!target || target.role !== "reviewer") {
      conflict("reviewer_unknown", "改派对象须是配置中的审阅人角色操作员");
    }
    const from = seat === 1 ? review.seat1Actor : review.seat2Actor;
    const updated: AuditReviewRow = {
      ...review,
      seat1Actor: seat === 1 ? toReviewerId : review.seat1Actor,
      seat2Actor: seat === 2 ? toReviewerId : review.seat2Actor,
      holdReason: "reassigned",
      updatedAt: this.now(),
    };
    this.corpus.upsertAuditReview(updated);
    this.addEvent(intakeId, "reassigned", actor.id, { seat, from, to: toReviewerId, reason });
    return { review: updated, event: "reassigned" };
  }

  markBlocked(intakeId: string, body: unknown, actor: Actor) {
    const review = this.corpus.auditReview(intakeId) ?? missing("派审记录");
    const data = fieldsObject(body);
    const kind = choice(data.kind, "阻断类型", ["lost_contact", "dropout", "unavailable"] as const);
    const note = data.note === undefined ? null : labelText(data.note, "阻断说明", 300);
    const holdReason = kind === "lost_contact" ? "lost_contact" : "dropout";
    this.corpus.upsertAuditReview({ ...review, holdReason, updatedAt: this.now() });
    this.addEvent(intakeId, "blocked", actor.id, { kind, note });
    return { review: this.corpus.auditReview(intakeId), holdReason };
  }

  /* ------------------------------ 纠正血缘与补发训练 ------------------------------ */

  recordCorrection(intakeId: string, body: unknown, actor: Actor) {
    const intake = this.corpus.auditIntake(intakeId) ?? missing("来件");
    const review = this.corpus.auditReview(intakeId);
    if (!review || review.status !== "settled" || review.verdict !== "misclassified") {
      conflict("not_confirmed_error", "只有两位独立审阅（或裁决）形成标签并确认误分的来件，才能登记为纠正来源");
    }
    const data = fieldsObject(body);
    const note = data.note === undefined ? "已用于纠正本地分类器" : labelText(data.note, "纠正说明", 500);
    const correction = {
      id: newAuditId("cor"),
      intakeId,
      phrasingKey: intake.phrasingKey,
      family: intake.family,
      channel: intake.channel,
      actor: actor.id,
      note,
      at: this.now(),
    };
    this.corpus.addAuditCorrection(correction);
    this.addEvent(intakeId, "correction_recorded", actor.id, {
      correctionId: correction.id, phrasingKey: intake.phrasingKey,
    });
    return { correction, futureSampleExcluded: true };
  }

  trainingEligible(options: ListPage & { verdict?: string; backfilled?: string }) {
    const backfilled = this.corpus.auditBackfilledIntakes();
    const rows = this.corpus.auditReviews()
      .filter((review) => review.status === "settled")
      .map((review) => {
        const intake = this.corpus.auditIntake(review.intake);
        const decision = review.labelDocument ? JSON.parse(review.labelDocument) as Decision : null;
        return {
          intakeId: review.intake,
          questionId: review.question,
          revision: review.revision,
          taxonomy: intake?.taxonomy ?? null,
          channel: intake?.channel ?? null,
          batch: intake?.batch ?? null,
          family: intake?.family ?? null,
          phrasingKey: intake?.phrasingKey ?? null,
          text: intake?.text ?? null,
          verdict: review.verdict,
          humanIntent: review.humanIntent,
          label: decision?.annotation ?? null,
          formedMethod: decision?.method ?? null,
          reviewers: decision?.reviewers ?? [],
          backfilled: backfilled.has(review.intake),
        };
      })
      .filter((row) => !options.verdict || row.verdict === options.verdict)
      .filter((row) => options.backfilled === undefined || String(row.backfilled) === options.backfilled)
      .sort((left, right) => compare(left.intakeId, right.intakeId));
    const start = options.after ? rows.findIndex((row) => row.intakeId > options.after!) : 0;
    const sliced = rows.slice(Math.max(0, start), Math.max(0, start) + options.limit + 1);
    return { items: sliced.slice(0, options.limit), next: sliced.length > options.limit ? sliced.at(-1)!.intakeId : null };
  }

  createBackfill(body: unknown, actor: Actor) {
    const data = fieldsObject(body);
    const idValue = id(data.id, "补发批次编号");
    if (this.corpus.auditBackfill(idValue)) {
      conflict("backfill_exists", "补发批次编号已存在");
    }
    const intakeIds = list(data.intakeIds, "补发来件名单", 1, 200).map((item) => id(item, "来件编号"));
    if (new Set(intakeIds).size !== intakeIds.length) {
      conflict("backfill_duplicate", "补发名单中有重复来件");
    }
    const labels = intakeIds.map((intakeId) => {
      const review = this.corpus.auditReview(intakeId);
      if (!review || review.status !== "settled" || !review.labelDocument) {
        conflict("not_reviewed", `来件 ${intakeId} 尚未形成实际证据标签，不能补发训练`);
      }
      const decision = JSON.parse(review.labelDocument) as Decision;
      return {
        intakeId,
        questionId: review.question,
        revision: review.revision,
        labelFingerprint: fingerprint(decision.annotation),
        annotation: decision.annotation,
        method: decision.method,
      };
    });
    const document = {
      id: idValue,
      intakeIds,
      labels,
      createdBy: actor.id,
      createdAt: this.now(),
      principle: "以实际形成的证据标签为准；已用于纠正分类器的同源表达仅排除后续独立抽查，不影响补发资格",
    };
    this.corpus.addAuditBackfill(document, actor.id, document.createdAt);
    for (const label of labels) {
      this.corpus.addAuditBackfillItem(idValue, label.intakeId, label.questionId, label.revision, label.labelFingerprint);
    }
    return document;
  }

  listBackfills(options: ListPage) {
    const rows = this.corpus.auditBackfills(options.after ?? "", options.limit + 1);
    return {
      items: rows.slice(0, options.limit).map((row) => JSON.parse(row.document)),
      next: rows.length > options.limit ? JSON.parse(rows.at(-1)!.document).id : null,
    };
  }

  /* ---------------------------------- 回查与总览 ---------------------------------- */

  batchTrace(batch: string) {
    const intakes = this.corpus.auditIntakesPage({ after: "", limit: 500, batch });
    const items = intakes.map((intake) => {
      const review = this.corpus.auditReview(intake.id);
      const selections = this.corpus.auditSelectionsForIntake(intake.id);
      const dispositions = selections.map((selection) => ({
        selectionId: selection.id,
        purpose: selection.purpose,
        roundId: selection.roundId,
        campaignId: selection.campaignId,
        scopeId: selection.scopeId,
        status: selection.status,
        disposition: this.deriveDisposition(selection),
      }));
      return {
        intake,
        review: review ? { status: review.status, verdict: review.verdict, humanIntent: review.humanIntent } : null,
        selections: dispositions,
        reviewed: review?.status === "settled",
      };
    });
    return {
      batch,
      total: items.length,
      reviewed: items.filter((item) => item.reviewed).length,
      settledErrors: items.filter((item) => item.review?.verdict === "misclassified").length,
      pending: items.filter((item) => item.selections.some((selection) =>
        selection.disposition.bucket === "incomplete") && !item.reviewed).length,
      items,
    };
  }

  overview() {
    const intakes = this.corpus.allAuditIntakes();
    const reviews = this.corpus.auditReviews();
    const rounds = this.corpus.auditRounds("", 500);
    const campaigns = this.corpus.auditCampaigns("", 500);
    const correctedKeys = new Set(this.corpus.auditCorrectedKeys());
    const actionableErrors = reviews
      .filter((review) => review.status === "settled" && review.verdict === "misclassified")
      .map((review) => {
        const intake = this.corpus.auditIntake(review.intake);
        return {
          intakeId: review.intake,
          channel: intake?.channel ?? null,
          shift: intake?.shift ?? null,
          text: intake?.text ?? null,
          classifier: intake?.classification ?? null,
          humanIntent: review.humanIntent,
          correctionRecorded: intake ? correctedKeys.has(intake.phrasingKey) : false,
        };
      })
      .sort((left, right) => compare(left.intakeId, right.intakeId));
    return {
      counts: {
        intakes: intakes.length,
        shifts: new Set(intakes.map((intake) => intake.shift)).size,
        rounds: rounds.length,
        campaigns: campaigns.length,
        reviewsSettled: reviews.filter((review) => review.status === "settled").length,
        reviewsOpen: reviews.filter((review) => review.status !== "settled" && review.status !== "displaced").length,
        confirmedErrors: reviews.filter((review) => review.verdict === "misclassified").length,
        confirmedCorrect: reviews.filter((review) => review.verdict === "correct").length,
        correctedPhrasingKeys: correctedKeys.size,
      },
      byChannel: channels.map((channel) => ({
        channel,
        intakes: intakes.filter((intake) => intake.channel === channel).length,
        caps: this.corpus.auditCaps().filter((cap) => cap.channel === channel),
      })),
      rounds: rounds.map((round) => {
        const selections = this.corpus.auditSelectionsForRound(round.id);
        const counts = this.countDispositions(selections);
        return {
          id: round.id, scopeId: round.scopeId, shift: round.shift, createdAt: round.createdAt,
          ...counts,
        };
      }),
      actionableErrors,
      nextShiftUsable: actionableErrors.filter((item) => !item.correctionRecorded),
    };
  }
}

function fieldsObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid("需要 JSON 对象");
  }
  return value as Record<string, unknown>;
}
