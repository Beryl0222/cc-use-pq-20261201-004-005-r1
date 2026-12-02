import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { conflict } from "../errors.js";
import type { Question, Revision } from "../editing/question.js";
import type { Decision, Vote } from "../editing/review.js";
import type { Taxonomy } from "../editing/taxonomy.js";
import type { Candidate } from "../publication/groups.js";
import type { MemberUse } from "../publication/lineage.js";
import type { CorpusRow, Manifest, Plan } from "../publication/plan.js";
import type { Partition } from "../publication/split.js";
import type {
  AuditScope,
  CampaignRecord,
  ChannelCap,
  IntakeRecord,
  RoundRecord,
  SelectionRecord,
} from "../audit/model.js";
import { initialize } from "./schema.js";

interface QuestionRow {
  id: string;
  family: string;
  channel: Question["channel"];
  batch: string;
  author: string;
  latest: number;
  version: number;
  withdrawn: number;
}

interface RevisionRow {
  item: string;
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
}

export interface Withdrawal {
  item: string;
  actor: string;
  reason: string;
  at: string;
}

interface ReleaseSummary {
  id: string;
  taxonomy: string;
  fingerprint: string;
  actor: string;
  issuedAt: string;
  withdrawnMembers: number;
}

export interface Issuance extends MemberUse {
  release: string;
  group: string;
  partition: Partition | null;
  issuedAt: string;
}
 
export interface Release extends ReleaseSummary {
  manifest: Manifest;
}

interface CandidateRow extends QuestionRow {
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
  decision: string | null;
}

interface QueueOptions {
  after: string;
  limit: number;
  taxonomy?: string;
}

interface QueueRow extends CandidateRow {
  voteCount: number;
  ownVote: number;
}

function decode<T>(text: string): T {
  return JSON.parse(text) as T;
}

function questionOf(row: QuestionRow): Question {
  return {
    id: row.id,
    author: row.author,
    family: row.family,
    channel: row.channel,
    batch: row.batch,
    latest: row.latest,
    version: row.version,
    withdrawn: Boolean(row.withdrawn),
  };
}

function revisionOf(row: RevisionRow): Revision {
  return {
    itemId: row.item,
    number: row.number,
    taxonomy: row.taxonomy,
    actor: row.actor,
    text: row.text,
    note: row.note,
    parent: row.parent,
    carry: Boolean(row.carry),
  };
}

function candidateOf(row: CandidateRow): Candidate {
  return {
    question: questionOf(row),
    revision: revisionOf({ ...row, item: row.id }),
    decision: row.decision === null ? undefined : decode<Decision>(row.decision),
  };
}

const selectCandidate = `
  SELECT q.*, r.number, r.taxonomy, r.actor, r.text, r.note, r.parent, r.carry, d.document AS decision
  FROM questions q
  JOIN revisions r ON r.item = q.id AND r.number = q.latest
  LEFT JOIN decisions d ON d.item = r.item AND d.revision = r.number
`;

const releaseSummary = `
  rel.id, rel.taxonomy, rel.fingerprint, rel.actor, rel.issued_at AS issuedAt,
  (SELECT count(*) FROM release_rows rr JOIN withdrawals w ON w.item = rr.item
   WHERE rr.release = rel.id) AS withdrawnMembers
`;

export class Corpus {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      initialize(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) {
      return existing;
    }
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  private run(sql: string, ...values: SQLInputValue[]): void {
    this.statement(sql).run(...values);
  }

  transaction<T>(write: boolean, work: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  request<T>(actor: string, key: string, digest: string, work: () => T): { data: T; replayed: boolean } {
    return this.transaction(true, () => {
      const previous = this.one<{ digest: string; response: string }>(
        "SELECT digest, response FROM requests WHERE actor = ? AND request_key = ?", actor, key,
      );
      if (previous) {
        if (digest !== previous.digest) {
          conflict("request_reused", "该操作编号已用于不同的请求内容");
        }
        return { data: decode<T>(previous.response), replayed: true };
      }
      const data = work();
      this.run("INSERT INTO requests VALUES (?, ?, ?, ?)", actor, key, digest, JSON.stringify(data));
      return { data, replayed: false };
    });
  }

  addTaxonomy(taxonomy: Taxonomy): void {
    this.run("INSERT INTO taxonomies VALUES (?, ?)", taxonomy.id, JSON.stringify(taxonomy));
  }

  taxonomy(id: string): Taxonomy | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM taxonomies WHERE id = ?", id);
    return row && decode<Taxonomy>(row.document);
  }

  taxonomies(after: string, limit: number): Taxonomy[] {
    return this.all<{ document: string }>(
      "SELECT document FROM taxonomies WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<Taxonomy>(row.document));
  }

  addQuestion(question: Question, revision: Revision): void {
    this.run(
      "INSERT INTO questions (id, author, family, channel, batch, latest, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
      question.id, question.author, question.family, question.channel, question.batch, question.latest, question.version,
    );
    this.addRevision(revision);
  }

  question(id: string): Question | undefined {
    const row = this.one<QuestionRow>("SELECT * FROM questions WHERE id = ?", id);
    return row && questionOf(row);
  }

  addRevision(revision: Revision): void {
    this.run(
      "INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      revision.itemId, revision.number, revision.taxonomy, revision.actor, revision.text,
      revision.note, revision.parent, Number(revision.carry),
    );
    if (revision.parent !== null) {
      this.run("UPDATE questions SET latest = ?, version = version + 1 WHERE id = ?", revision.number, revision.itemId);
    }
  }

  revision(item: string, number: number): Revision | undefined {
    const row = this.one<RevisionRow>("SELECT * FROM revisions WHERE item = ? AND number = ?", item, number);
    return row && revisionOf(row);
  }

  revisions(item: string, after: number, limit: number): Revision[] {
    return this.all<RevisionRow>(
      "SELECT * FROM revisions WHERE item = ? AND number > ? ORDER BY number LIMIT ?", item, after, limit,
    ).map(revisionOf);
  }

  votes(item: string, revision: number): Vote[] {
    return this.all<{ actor: string; annotation: string }>(
      "SELECT actor, annotation FROM votes WHERE item = ? AND revision = ? ORDER BY seat", item, revision,
    ).map((record) => ({ actor: record.actor, annotation: decode<Vote["annotation"]>(record.annotation) }));
  }

  addVote(item: string, revision: number, seat: number, vote: Vote): void {
    this.run("INSERT INTO votes VALUES (?, ?, ?, ?, ?)", item, revision, seat, vote.actor, JSON.stringify(vote.annotation));
    this.touch(item);
  }

  decision(item: string, revision: number): Decision | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM decisions WHERE item = ? AND revision = ?", item, revision,
    );
    return row && decode<Decision>(row.document);
  }

  addDecision(item: string, revision: number, decision: Decision): void {
    this.run("INSERT INTO decisions VALUES (?, ?, ?)", item, revision, JSON.stringify(decision));
  }

  touch(item: string): void {
    this.run("UPDATE questions SET version = version + 1 WHERE id = ?", item);
  }

  withdraw(item: string, actor: string, reason: string, at: string): void {
    this.run("INSERT INTO withdrawals VALUES (?, ?, ?, ?)", item, actor, reason, at);
    this.run("UPDATE questions SET withdrawn = 1, version = version + 1 WHERE id = ?", item);
  }

  withdrawal(item: string): Withdrawal | undefined {
    return this.one<Withdrawal>("SELECT * FROM withdrawals WHERE item = ?", item);
  }

  candidates(taxonomy: string, limit: number): Candidate[] {
    return this.all<CandidateRow>(
      selectCandidate + " WHERE r.taxonomy = ? AND q.withdrawn = 0 ORDER BY q.id LIMIT ?", taxonomy, limit,
    ).map(candidateOf);
  }

  queue(role: "reviewer" | "adjudicator", actor: string, options: QueueOptions) {
    const counts = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest)`;
    const self = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest AND v.actor = ?)`;
    const select = selectCandidate.replace("d.document AS decision", `d.document AS decision, ${counts} AS voteCount, ${self} AS ownVote`);
    const seatCondition = role === "reviewer" ? "voteCount < 2" : "voteCount = 2";
    const rows = this.all<QueueRow>(`
      SELECT * FROM (${select}
        WHERE q.id > ? AND q.withdrawn = 0 AND d.document IS NULL
          AND q.author <> ? AND r.actor <> ? AND (? IS NULL OR r.taxonomy = ?)
      ) AS eligible
      WHERE ownVote = 0 AND ${seatCondition}
      ORDER BY id LIMIT ?
    `, actor, options.after, actor, actor, options.taxonomy ?? null, options.taxonomy ?? null, options.limit);
    return rows.map((row) => ({ ...candidateOf(row), voteCount: row.voteCount }));
  }

  addRelease(id: string, actor: string, date: string, plan: Plan): void {
    this.run(
      "INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?)",
      id, plan.manifest.taxonomy.id, plan.fingerprint, JSON.stringify(plan.manifest), actor, date,
    );
    for (const group of plan.manifest.groups) {
      for (const use of group.uses) {
        this.run("INSERT INTO release_members VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, use.itemId, use.revision, group.id, group.partition, use.status, use.representedBy);
      }
    }
    for (const row of plan.rows) {
      this.run(
        "INSERT INTO release_rows VALUES (?, ?, ?, ?, ?)",
        id, row.itemId, row.revision, row.partition, JSON.stringify(row),
      );
    }
  }

  release(id: string): Release | undefined {
    const row = this.one<ReleaseSummary & { manifest: string }>(
      `SELECT ${releaseSummary}, rel.manifest FROM releases rel WHERE rel.id = ?`, id,
    );
    return row && { ...row, manifest: decode<Manifest>(row.manifest) };
  }

  releases(after: string, limit: number, taxonomy?: string): ReleaseSummary[] {
    return this.all<ReleaseSummary>(
      `SELECT ${releaseSummary} FROM releases rel WHERE rel.id > ? AND (? IS NULL OR rel.taxonomy = ?)
      ORDER BY rel.id LIMIT ?`, after, taxonomy ?? null, taxonomy ?? null, limit,
    );
  }

  issuances(itemId: string, after: string, limit: number): Issuance[] {
    return this.all<Issuance>(`
      SELECT m.item AS itemId, m.revision, m.release, m.group_id AS "group", m.partition,
        m.status, m.represented_by AS representedBy, rel.issued_at AS issuedAt
      FROM release_members m JOIN releases rel ON rel.id = m.release
      WHERE m.item = ? AND m.release > ? ORDER BY m.release LIMIT ?
    `, itemId, after, limit);
  }

  releaseRows(id: string, partition: Partition): CorpusRow[] {
    return this.all<{ document: string }>(
      "SELECT document FROM release_rows WHERE release = ? AND partition = ? ORDER BY item",
      id, partition,
    ).map((row) => decode<CorpusRow>(row.document));
  }

  /* ------------------------------- 晚场分类器复审 ------------------------------- */

  addAuditScope(document: AuditScope, createdBy: string, createdAt: string): void {
    this.run("INSERT INTO audit_scopes VALUES (?, ?, ?, ?)",
      document.id, JSON.stringify(document), createdBy, createdAt);
  }

  auditScope(id: string): AuditScope | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM audit_scopes WHERE id = ?", id);
    return row ? decode<AuditScope>(row.document) : undefined;
  }

  auditScopes(after: string, limit: number): AuditScope[] {
    return this.all<{ document: string }>(
      "SELECT document FROM audit_scopes WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<AuditScope>(row.document));
  }

  auditCapByKey(channel: string, taxonomy: string | null): ChannelCap | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM audit_caps WHERE channel = ? AND taxonomy IS ?", channel, taxonomy,
    );
    return row ? decode<ChannelCap>(row.document) : undefined;
  }

  auditCaps(): ChannelCap[] {
    return this.all<{ document: string }>("SELECT document FROM audit_caps ORDER BY channel, taxonomy")
      .map((row) => decode<ChannelCap>(row.document));
  }

  upsertAuditCap(cap: ChannelCap): void {
    this.run(
      `INSERT INTO audit_caps (id, channel, taxonomy, max_error_rate, confidence, document, actor, registered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET channel = excluded.channel, taxonomy = excluded.taxonomy,
         max_error_rate = excluded.max_error_rate, confidence = excluded.confidence,
         document = excluded.document, actor = excluded.actor, registered_at = excluded.registered_at`,
      cap.id, cap.channel, cap.taxonomy, cap.maxErrorRate, cap.confidence,
      JSON.stringify(cap), cap.actor, cap.registeredAt,
    );
  }

  addAuditIntake(intake: IntakeRecord): void {
    this.run(
      `INSERT INTO audit_intakes (id, source_ref, shift, channel, batch, family, taxonomy, phrasing_key,
        question_id, document, created_by, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      intake.id, intake.sourceRef, intake.shift, intake.channel, intake.batch, intake.family,
      intake.taxonomy, intake.phrasingKey, intake.questionId, JSON.stringify(intake),
      intake.createdBy, intake.receivedAt,
    );
  }

  auditIntake(id: string): IntakeRecord | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM audit_intakes WHERE id = ?", id);
    return row ? decode<IntakeRecord>(row.document) : undefined;
  }

  auditIntakeBySourceRef(sourceRef: string): IntakeRecord | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM audit_intakes WHERE source_ref = ?", sourceRef,
    );
    return row ? decode<IntakeRecord>(row.document) : undefined;
  }

  allAuditIntakes(): IntakeRecord[] {
    return this.all<{ document: string }>("SELECT document FROM audit_intakes ORDER BY id")
      .map((row) => decode<IntakeRecord>(row.document));
  }

  auditIntakesPage(options: {
    after: string; limit: number; shift?: string; channel?: string; batch?: string; phrasingKey?: string;
  }): IntakeRecord[] {
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    if (options.after) {
      where.push("id > ?");
      values.push(options.after);
    }
    for (const [column, value] of [
      ["shift", options.shift], ["channel", options.channel], ["batch", options.batch], ["phrasing_key", options.phrasingKey],
    ] as const) {
      if (value !== undefined) {
        where.push(`${column} = ?`);
        values.push(value);
      }
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    values.push(options.limit);
    return this.all<{ document: string }>(
      `SELECT document FROM audit_intakes ${clause} ORDER BY id LIMIT ?`, ...values,
    ).map((row) => decode<IntakeRecord>(row.document));
  }

  addAuditRound(round: RoundRecord): void {
    this.run(
      "INSERT INTO audit_rounds VALUES (?, ?, ?, ?, ?, ?, ?)",
      round.id, round.scopeId, round.shift, JSON.stringify(round), round.status,
      round.createdBy, round.createdAt,
    );
  }

  auditRound(id: string): RoundRecord | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM audit_rounds WHERE id = ?", id);
    return row ? decode<RoundRecord>(row.document) : undefined;
  }

  auditRounds(after: string, limit: number, scopeId?: string): RoundRecord[] {
    const rows = scopeId
      ? this.all<{ document: string }>(
        "SELECT document FROM audit_rounds WHERE id > ? AND scope_id = ? ORDER BY id LIMIT ?", after, scopeId, limit,
      )
      : this.all<{ document: string }>(
        "SELECT document FROM audit_rounds WHERE id > ? ORDER BY id LIMIT ?", after, limit,
      );
    return rows.map((row) => decode<RoundRecord>(row.document));
  }

  updateAuditRoundDocument(round: RoundRecord): void {
    this.run("UPDATE audit_rounds SET document = ? WHERE id = ?", JSON.stringify(round), round.id);
  }

  addAuditCampaign(document: CampaignRecord, status: string, actor: string, at: string): void {
    this.run("INSERT INTO audit_campaigns VALUES (?, ?, ?, ?, ?)",
      document.id, JSON.stringify(document), status, actor, at);
  }

  auditCampaign(id: string): CampaignRecord | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM audit_campaigns WHERE id = ?", id);
    return row ? decode<CampaignRecord>(row.document) : undefined;
  }

  auditCampaigns(after: string, limit: number): CampaignRecord[] {
    return this.all<{ document: string }>(
      "SELECT document FROM audit_campaigns WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<CampaignRecord>(row.document));
  }

  addAuditSelection(selection: SelectionRecord): void {
    this.run(
      `INSERT INTO audit_selections (id, purpose, round_id, campaign_id, scope_id, intake_id, phrasing_key,
        channel, range_id, stratum, draw_rank, probability, credential, matched_signals, status,
        disposition_reason, replaces, replaced_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      selection.id, selection.purpose, selection.roundId, selection.campaignId, selection.scopeId,
      selection.intakeId, selection.phrasingKey, selection.channel, selection.rangeId, selection.stratum,
      selection.drawRank, selection.probability, JSON.stringify(selection.credential),
      JSON.stringify(selection.matchedSignals), selection.status, selection.dispositionReason,
      selection.replaces, selection.replacedBy, selection.createdAt,
    );
  }

  auditSelection(id: string): SelectionRecord | undefined {
    const row = this.one<SelectionRow>("SELECT * FROM audit_selections WHERE id = ?", id);
    return row ? selectionOf(row) : undefined;
  }

  auditSelectionsForRound(roundId: string): SelectionRecord[] {
    return this.all<SelectionRow>(
      "SELECT * FROM audit_selections WHERE round_id = ? ORDER BY draw_rank, id", roundId,
    ).map(selectionOf);
  }

  auditSelectionsForCampaign(campaignId: string): SelectionRecord[] {
    return this.all<SelectionRow>(
      "SELECT * FROM audit_selections WHERE campaign_id = ? ORDER BY draw_rank, id", campaignId,
    ).map(selectionOf);
  }

  auditSelectionsForIntake(intakeId: string): SelectionRecord[] {
    return this.all<SelectionRow>(
      "SELECT * FROM audit_selections WHERE intake_id = ? ORDER BY created_at, id", intakeId,
    ).map(selectionOf);
  }

  updateAuditSelection(id: string, patch: {
    status?: SelectionRecord["status"];
    dispositionReason?: string | null;
    replaces?: string | null;
    replacedBy?: string | null;
  }): void {
    const current = this.auditSelection(id);
    if (!current) {
      return;
    }
    const next = {
      ...current,
      status: patch.status ?? current.status,
      dispositionReason: patch.dispositionReason === undefined ? current.dispositionReason : patch.dispositionReason,
      replaces: patch.replaces === undefined ? current.replaces : patch.replaces,
      replacedBy: patch.replacedBy === undefined ? current.replacedBy : patch.replacedBy,
    };
    this.run(
      `UPDATE audit_selections SET status = ?, disposition_reason = ?, replaces = ?, replaced_by = ? WHERE id = ?`,
      next.status, next.dispositionReason, next.replaces, next.replacedBy, id,
    );
  }

  upsertAuditReview(review: AuditReviewRow): void {
    this.run(
      `INSERT INTO audit_reviews (intake, question, revision, status, verdict, human_intent, label_document,
        hold_reason, seat1_actor, seat2_actor, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(intake) DO UPDATE SET question = excluded.question, revision = excluded.revision,
         status = excluded.status, verdict = excluded.verdict, human_intent = excluded.human_intent,
         label_document = excluded.label_document, hold_reason = excluded.hold_reason,
         seat1_actor = excluded.seat1_actor, seat2_actor = excluded.seat2_actor, updated_at = excluded.updated_at`,
      review.intake, review.question, review.revision, review.status, review.verdict, review.humanIntent,
      review.labelDocument, review.holdReason, review.seat1Actor, review.seat2Actor, review.updatedAt,
    );
  }

  auditReview(intakeId: string): AuditReviewRow | undefined {
    const row = this.one<ReviewRow>("SELECT * FROM audit_reviews WHERE intake = ?", intakeId);
    return row ? reviewOf(row) : undefined;
  }

  auditReviews(): AuditReviewRow[] {
    return this.all<ReviewRow>("SELECT * FROM audit_reviews ORDER BY updated_at, intake").map(reviewOf);
  }

  addAuditEvent(event: AuditEventRow): void {
    this.run("INSERT INTO audit_events VALUES (?, ?, ?, ?, ?, ?)",
      event.id, event.intake, event.kind, event.actor, event.detail, event.at);
  }

  auditEvents(intakeId: string): AuditEventRow[] {
    return this.all<AuditEventRow>(
      "SELECT * FROM audit_events WHERE intake = ? ORDER BY at, id", intakeId,
    );
  }

  addAuditCorrection(correction: AuditCorrectionRow): void {
    this.run("INSERT INTO audit_corrections VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      correction.id, correction.intakeId, correction.phrasingKey, correction.family,
      correction.channel, correction.actor, correction.note, correction.at);
  }

  auditCorrectedKeys(): string[] {
    return this.all<{ phrasing_key: string }>(
      "SELECT DISTINCT phrasing_key AS phrasing_key FROM audit_corrections",
    ).map((row) => row.phrasing_key);
  }

  auditCorrectionsForKey(key: string): AuditCorrectionRow[] {
    return this.all<CorrectionRow>(
      "SELECT * FROM audit_corrections WHERE phrasing_key = ? ORDER BY at, id", key,
    ).map(correctionOf);
  }

  addAuditBackfill(document: unknown, actor: string, at: string): void {
    const backfill = document as { id: string };
    this.run("INSERT INTO audit_backfills VALUES (?, ?, ?, ?)", backfill.id, JSON.stringify(document), actor, at);
  }

  auditBackfill(id: string): { document: string } | undefined {
    return this.one<{ document: string }>("SELECT document FROM audit_backfills WHERE id = ?", id);
  }

  auditBackfills(after: string, limit: number): { document: string }[] {
    return this.all<{ document: string }>(
      "SELECT document FROM audit_backfills WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    );
  }

  addAuditBackfillItem(backfill: string, intake: string, question: string, revision: number, fingerprint: string): void {
    this.run("INSERT INTO audit_backfill_items VALUES (?, ?, ?, ?, ?)",
      backfill, intake, question, revision, fingerprint);
  }

  auditBackfilledIntakes(): Set<string> {
    return new Set(this.all<{ intake: string }>("SELECT DISTINCT intake FROM audit_backfill_items").map((row) => row.intake));
  }
}

export interface AuditReviewRow {
  intake: string;
  question: string;
  revision: number;
  status: "open" | "awaiting_second" | "disputed" | "settled" | "displaced";
  verdict: "correct" | "misclassified" | null;
  humanIntent: string | null;
  labelDocument: string | null;
  holdReason: "lost_contact" | "dropout" | "reassigned" | null;
  seat1Actor: string | null;
  seat2Actor: string | null;
  updatedAt: string;
}

interface ReviewRow {
  intake: string;
  question: string;
  revision: number;
  status: AuditReviewRow["status"];
  verdict: AuditReviewRow["verdict"];
  human_intent: string | null;
  label_document: string | null;
  hold_reason: AuditReviewRow["holdReason"];
  seat1_actor: string | null;
  seat2_actor: string | null;
  updated_at: string;
}

function reviewOf(row: ReviewRow): AuditReviewRow {
  return {
    intake: row.intake,
    question: row.question,
    revision: row.revision,
    status: row.status,
    verdict: row.verdict,
    humanIntent: row.human_intent,
    labelDocument: row.label_document,
    holdReason: row.hold_reason,
    seat1Actor: row.seat1_actor,
    seat2Actor: row.seat2_actor,
    updatedAt: row.updated_at,
  };
}

export interface AuditEventRow {
  id: string;
  intake: string;
  kind: string;
  actor: string;
  detail: string;
  at: string;
}

export interface AuditCorrectionRow {
  id: string;
  intakeId: string;
  phrasingKey: string;
  family: string;
  channel: string;
  actor: string;
  note: string;
  at: string;
}

interface CorrectionRow {
  id: string;
  intake_id: string;
  phrasing_key: string;
  family: string;
  channel: string;
  actor: string;
  note: string;
  at: string;
}

function correctionOf(row: CorrectionRow): AuditCorrectionRow {
  return {
    id: row.id,
    intakeId: row.intake_id,
    phrasingKey: row.phrasing_key,
    family: row.family,
    channel: row.channel,
    actor: row.actor,
    note: row.note,
    at: row.at,
  };
}

interface SelectionRow {
  id: string;
  purpose: SelectionRecord["purpose"];
  round_id: string | null;
  campaign_id: string | null;
  scope_id: string | null;
  intake_id: string;
  phrasing_key: string;
  channel: SelectionRecord["channel"];
  range_id: string | null;
  stratum: string;
  draw_rank: number;
  probability: number;
  credential: string;
  matched_signals: string;
  status: SelectionRecord["status"];
  disposition_reason: string | null;
  replaces: string | null;
  replaced_by: string | null;
  created_at: string;
}

function selectionOf(row: SelectionRow): SelectionRecord {
  return {
    id: row.id,
    purpose: row.purpose,
    roundId: row.round_id,
    campaignId: row.campaign_id,
    scopeId: row.scope_id,
    intakeId: row.intake_id,
    phrasingKey: row.phrasing_key,
    channel: row.channel,
    rangeId: row.range_id,
    stratum: row.stratum,
    drawRank: row.draw_rank,
    probability: row.probability,
    credential: decode(row.credential),
    matchedSignals: decode<string[]>(row.matched_signals),
    status: row.status,
    dispositionReason: row.disposition_reason,
    replaces: row.replaces,
    replacedBy: row.replaced_by,
    createdAt: row.created_at,
  };
}
