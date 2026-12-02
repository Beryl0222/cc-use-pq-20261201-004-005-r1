import { invalid, missing, Problem } from "../errors.js";
import { choice, fields, id, integer } from "../input.js";
import { queueOptions, type Actor, type Workspace } from "../editing/workspace.js";
import type { Editions } from "../publication/editions.js";
import type { AuditService } from "../audit/audit.js";

type Role = Actor["role"];
type Query = Record<string, string>;
interface Route {
  roles: readonly Role[];
  status?: number;
  mode?: "write" | "preview";
  jsonLines?: boolean;
  execute: (actor: Actor, body: unknown) => unknown;
}

const editors = ["editor"] as const;
const publishers = ["publisher"] as const;
const reviewers = ["reviewer", "adjudicator"] as const;
const itemReaders = ["editor", "reviewer", "adjudicator", "publisher"] as const;
const editionReaders = ["publisher", "reader"] as const;
const auditReaders = ["editor", "dispatcher", "supervisor"] as const;
const dispatchers = ["dispatcher", "editor"] as const;
const supervisors = ["supervisor"] as const;
const correctionActors = ["dispatcher", "supervisor", "editor"] as const;
const trainingReaders = ["publisher", "editor", "supervisor", "dispatcher"] as const;
const backfillWriters = ["publisher", "editor"] as const;

function noQuery(query: Query): void {
  fields(query, []);
}

function pageOptions(query: Query): { after?: string; limit: number } {
  return {
    after: query.after === undefined ? undefined : id(query.after, "分页位置"),
    limit: query.limit === undefined ? 25 : numeric(query.limit, "每页数量", 1, 100) ?? 25,
  };
}

function numeric(input: string | undefined, label: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (input === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(input)) {
    invalid(`${label}须为整数`);
  }
  return integer(Number(input), label, min, max);
}

export class Routes {
  constructor(
    private readonly workspace: Workspace,
    private readonly editions: Editions,
    private readonly audit: AuditService,
  ) {}

  match(method: string, path: string, query: Query): Route {
    const routes = this.at(path, query);
    const route = routes[method];
    if (!Object.hasOwn(routes, method) || !route) {
      throw new Problem(405, "method_not_allowed", "该路径不支持此 HTTP 方法", Object.keys(routes));
    }
    return route;
  }

  private at(path: string, query: Query): Record<string, Route> {
    if (path === "/v1/audit" || path.startsWith("/v1/audit/")) {
      return this.auditRoutes(path, query);
    }
    switch (path) {
      case "/v1/taxonomies":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.taxonomies(queueOptions(query));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.workspace.define(body);
          } },
        };
      case "/v1/questions":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.ingest(body, actor);
          } },
        };
      case "/v1/review-queue":
        return {
          GET: { roles: reviewers, execute: (actor) => this.workspace.queue(queueOptions(query), actor) },
        };
      case "/v1/variant-preview":
        return {
          POST: { roles: editors, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.workspace.variants(body);
          } },
        };
      case "/v1/release-plans":
        return {
          POST: { roles: publishers, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.editions.preview(body);
          } },
        };
      case "/v1/releases":
        return {
          GET: { roles: editionReaders, execute: () => this.editions.list(queueOptions(query)) },
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.editions.issue(body, actor.id);
          } },
        };
    }
    const match = /^\/v1\/(taxonomies|questions|releases)\/([a-z][a-z0-9_-]{0,47})(?:\/([a-z-]+))?$/.exec(path);
    if (!match) {
      missing("接口");
    }
    const [, section, itemId, action] = match;
    if (section === "questions") {
      return this.question(id(itemId, "问句编号"), action, query);
    }
    if (section === "taxonomies" && !action) {
      return {
        GET: { roles: itemReaders, execute: () => {
          noQuery(query);
          return this.workspace.taxonomy(itemId!);
        } },
      };
    }
    if (section === "releases") {
      return this.release(id(itemId, "发行编号"), action, query);
    }
    missing("接口");
  }

  private auditRoutes(path: string, query: Query): Record<string, Route> {
    switch (path) {
      case "/v1/audit/scopes":
        return {
          GET: { roles: auditReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.audit.listScopes(pageOptions(query));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => this.audit.defineScope(body, actor) },
        };
      case "/v1/audit/channel-caps":
        return {
          GET: { roles: auditReaders, execute: () => {
            noQuery(query);
            return this.audit.listCaps();
          } },
          POST: { roles: supervisors, mode: "write", status: 201, execute: (actor, body) => this.audit.registerCap(body, actor) },
        };
      case "/v1/audit/intakes":
        return {
          GET: { roles: auditReaders, execute: () => {
            fields(query, [], ["after", "limit", "shift", "channel", "batch", "phrasingKey"]);
            return this.audit.listIntakes({
              ...pageOptions(query),
              shift: query.shift, channel: query.channel, batch: query.batch, phrasingKey: query.phrasingKey,
            });
          } },
          POST: { roles: ["editor", "dispatcher"], mode: "write", status: 201, execute: (actor, body) => this.audit.ingest(body, actor) },
        };
      case "/v1/audit/intake-batch":
        return {
          POST: { roles: ["editor", "dispatcher"], mode: "write", status: 201, execute: (actor, body) => this.audit.ingestBatch(body, actor) },
        };
      case "/v1/audit/rounds":
        return {
          GET: { roles: auditReaders, execute: () => {
            fields(query, [], ["after", "limit", "scopeId"]);
            return this.audit.listRounds({ ...pageOptions(query), scopeId: query.scopeId });
          } },
          POST: { roles: dispatchers, mode: "write", status: 201, execute: (actor, body) => this.audit.createRound(body, actor) },
        };
      case "/v1/audit/campaigns":
        return {
          GET: { roles: auditReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.audit.listCampaigns(pageOptions(query));
          } },
          POST: { roles: dispatchers, mode: "write", status: 201, execute: (actor, body) => this.audit.createCampaign(body, actor) },
        };
      case "/v1/audit/review-queue":
        return {
          GET: { roles: reviewers, execute: (actor) => {
            fields(query, [], ["after", "limit"]);
            return this.audit.reviewQueue(actor, pageOptions(query));
          } },
        };
      case "/v1/audit/training-eligible":
        return {
          GET: { roles: trainingReaders, execute: () => {
            fields(query, [], ["after", "limit", "verdict", "backfilled"]);
            return this.audit.trainingEligible({
              ...pageOptions(query), verdict: query.verdict, backfilled: query.backfilled,
            });
          } },
        };
      case "/v1/audit/backfill-batches":
        return {
          GET: { roles: trainingReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.audit.listBackfills(pageOptions(query));
          } },
          POST: { roles: backfillWriters, mode: "write", status: 201, execute: (actor, body) => this.audit.createBackfill(body, actor) },
        };
      case "/v1/audit/overview":
        return {
          GET: { roles: auditReaders, execute: () => {
            noQuery(query);
            return this.audit.overview();
          } },
        };
    }

    const match = /^\/v1\/audit\/([a-z-]+)(?:\/([a-z][a-z0-9_-]{0,47}))?(?:\/([a-z-]+))?$/.exec(path);
    if (!match) {
      missing("接口");
    }
    const [, section, itemId, action] = match;
    switch (section) {
      case "scopes":
        if (!itemId || action) {
          missing("接口");
        }
        return {
          GET: { roles: auditReaders, execute: () => this.audit.scopeDetail(itemId!) },
        };
      case "intakes":
        if (!itemId) {
          missing("接口");
        }
        if (!action) {
          return { GET: { roles: auditReaders, execute: () => this.audit.intakeDetail(itemId!) } };
        }
        if (action === "correction") {
          return {
            POST: { roles: correctionActors, mode: "write", status: 201, execute: (actor, body) =>
              this.audit.recordCorrection(itemId!, body, actor) },
          };
        }
        missing("接口");
      case "phrasings":
        if (!itemId || action) {
          missing("接口");
        }
        return { GET: { roles: auditReaders, execute: () => this.audit.phrasingView(itemId!) } };
      case "rounds":
        if (!itemId) {
          missing("接口");
        }
        if (!action) {
          return { GET: { roles: auditReaders, execute: () => this.audit.roundDetail(itemId!) } };
        }
        if (action === "report") {
          return { GET: { roles: auditReaders, execute: () => this.audit.roundReport(itemId!) } };
        }
        if (action === "supplement") {
          return {
            POST: { roles: dispatchers, mode: "write", status: 201, execute: (actor, body) =>
              this.audit.supplementRound(itemId!, body, actor) },
          };
        }
        if (action === "reconcile") {
          return {
            POST: { roles: dispatchers, mode: "write", status: 201, execute: (actor) =>
              this.audit.reconcileRound(itemId!, actor) },
          };
        }
        missing("接口");
      case "campaigns":
        if (!itemId || action) {
          missing("接口");
        }
        return { GET: { roles: auditReaders, execute: () => this.audit.campaignDetail(itemId!) } };
      case "reviews":
        if (!itemId || !action) {
          missing("接口");
        }
        if (action === "votes") {
          return {
            POST: { roles: ["reviewer"], mode: "write", status: 201, execute: (actor, body) =>
              this.audit.submitVote(itemId!, body, actor) },
          };
        }
        if (action === "decision") {
          return {
            POST: { roles: ["adjudicator"], mode: "write", status: 201, execute: (actor, body) =>
              this.audit.submitDecision(itemId!, body, actor) },
          };
        }
        if (action === "assign") {
          return {
            POST: { roles: ["dispatcher"], mode: "write", status: 201, execute: (actor, body) =>
              this.audit.assignReview(itemId!, body, actor) },
          };
        }
        if (action === "reassign") {
          return {
            POST: { roles: ["dispatcher"], mode: "write", status: 201, execute: (actor, body) =>
              this.audit.reassignReview(itemId!, body, actor) },
          };
        }
        if (action === "block") {
          return {
            POST: { roles: ["dispatcher"], mode: "write", status: 201, execute: (actor, body) =>
              this.audit.markBlocked(itemId!, body, actor) },
          };
        }
        missing("接口");
      case "batches":
        if (!itemId || action) {
          missing("接口");
        }
        return { GET: { roles: auditReaders, execute: () => this.audit.batchTrace(itemId!) } };
      case "channels":
        if (!itemId || action !== "decision") {
          missing("接口");
        }
        return {
          GET: { roles: auditReaders, execute: () => {
            fields(query, [], ["shift"]);
            return this.audit.channelDecision(itemId!, query.shift);
          } },
        };
      default:
        missing("接口");
    }
  }

  private question(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    switch (action) {
      case undefined:
        return {
          GET: { roles: itemReaders, execute: (actor) => {
            fields(query, [], ["revision"]);
            return this.workspace.detail(itemId, numeric(query.revision, "修订号", 1), actor);
          } },
        };
      case "revisions":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.history(itemId, numeric(query.after, "分页位置", 0) ?? 0, numeric(query.limit, "每页数量", 1, 100) ?? 25);
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.revise(itemId, body, actor);
          } },
        };
      case "issuances":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.issuances(itemId, queueOptions(query));
          } },
        };
      case "comparison":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, ["from", "to"]);
            const from = numeric(query.from, "起始修订号", 1)!;
            const to = numeric(query.to, "最终修订号", 1)!;
            if (from >= to) {
              invalid("最终修订号须晚于起始修订号");
            }
            return this.workspace.compare(itemId, from, to);
          } },
        };
      case "votes":
        return {
          POST: { roles: ["reviewer"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.vote(itemId, body, actor);
          } },
        };
      case "decision":
        return {
          POST: { roles: ["adjudicator"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.decide(itemId, body, actor);
          } },
        };
      case "withdrawal":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.withdraw(itemId, body, actor);
          } },
        };
      default:
        missing("接口");
    }
  }

  private release(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (!action) {
      return {
        GET: { roles: editionReaders, execute: () => {
          noQuery(query);
          return this.editions.detail(itemId);
        } },
      };
    }
    if (action === "rows") {
      return {
        GET: { roles: editionReaders, jsonLines: true, execute: () => {
          const data = fields(query, ["partition"]);
          return this.editions.export(itemId, choice(data.partition, "分区", ["train", "holdout"]));
        } },
      };
    }
    missing("接口");
  }
}
