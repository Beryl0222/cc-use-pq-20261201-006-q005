import { choose, conflict, digest, id, list, missing, object, reject, unique } from "../contract.js";
import type { Layout } from "../operator/layout.js";
import type { DecisionKind, QuestionResult, ReviewReason } from "../operator/decision.js";
import type { Run } from "./batch.js";

type ConfirmedKind = Exclude<DecisionKind, "review">;

export interface ReviewInput {
  run: string;
  page: string;
  question: string;
  reviewer: string;
  kind: ConfirmedKind;
  marks: string[];
  evidence: string;
}

interface QueueItem {
  page: string;
  question: string;
  reasons: ReviewReason[];
  evidence: string;
  resolution: ReviewInput | null;
}

export interface Queue {
  run: string;
  unresolved: number;
  outcomes: Record<DecisionKind, number>;
  total: number;
  nextOffset: number | null;
  items: QueueItem[];
}

export function readReview(value: unknown): ReviewInput {
  const row = object(value, "review", ["run", "page", "question", "reviewer", "kind", "marks", "evidence"]);
  const kind = choose(row.kind, "kind", ["blank", "marked"]);
  const marks = list(row.marks, "marks", kind === "blank" ? 0 : 1, kind === "blank" ? 0 : 16)
    .map((mark, index) => id(mark, `marks[${index}]`));
  unique(marks, mark => mark, "marks");
  if (typeof row.evidence !== "string" || !/^[a-f0-9]{64}$/.test(row.evidence)) {
    reject("evidence 应为待复核题目的摘要");
  }
  return {
    run: id(row.run, "run"),
    page: id(row.page, "page"),
    question: id(row.question, "question"),
    reviewer: id(row.reviewer, "reviewer"),
    kind,
    marks: marks.sort(),
    evidence: row.evidence,
  };
}

export function reviewKey(review: Pick<ReviewInput, "page" | "question">): string {
  return `${review.page}:${review.question}`;
}

export function reviewEvidence(run: Run, page: string, question: QuestionResult): string {
  return digest({
    run: run.id,
    page,
    generation: run.generation,
    layoutDigest: run.layoutDigest,
    question,
  });
}

export function checkReview(run: Run, layout: Layout, input: ReviewInput): void {
  if (run.mode !== "live") {
    conflict("预览批次不进入人工确认");
  }
  const decision = run.pages.find(page => page.id === input.page)
    ?.questions.find(question => question.id === input.question);
  if (!decision) {
    missing("该批次下没有对应的页面与题目");
  }
  if (decision.kind !== "review" || reviewEvidence(run, input.page, decision) !== input.evidence) {
    conflict("该题无需复核或查看的证据与原结果不一致");
  }
  const question = layout.questions.find(item => item.id === decision.id)!;
  const allowed = new Set(question.choices.map(choice => choice.id));
  if (input.marks.length > question.maxMarks || input.marks.some(mark => !allowed.has(mark))) {
    reject("人工确认的选项必须属于原批次版式，并满足可选数量");
  }
}

export function reviewQueue(
  run: Run,
  resolutions: ReadonlyMap<string, ReviewInput>,
  offset: number,
  limit: number,
  pendingOnly: boolean,
): Queue {
  if (run.mode !== "live") {
    conflict("预览批次没有人工复核队列");
  }
  const outcomes = { ...run.outcomes };
  const items: QueueItem[] = [];
  let position = 0;
  for (const page of run.pages) {
    for (const question of page.questions) {
      if (question.kind !== "review") {
        continue;
      }
      const resolution = resolutions.get(reviewKey({ page: page.id, question: question.id })) ?? null;
      if (resolution) {
        outcomes.review--;
        outcomes[resolution.kind]++;
        if (pendingOnly) {
          continue;
        }
      }
      if (position >= offset && items.length < limit) {
        items.push({
          page: page.id,
          question: question.id,
          reasons: question.reasons,
          evidence: reviewEvidence(run, page.id, question),
          resolution,
        });
      }
      position++;
    }
  }
  return {
    run: run.id,
    total: position,
    unresolved: outcomes.review,
    outcomes,
    nextOffset: offset + items.length < position ? offset + items.length : null,
    items,
  };
}
