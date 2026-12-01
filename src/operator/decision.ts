import type { Window } from "./geometry.js";
import { PROBABILITY_SCALE } from "./kernels.js";
import type { WindowPool } from "./kernels.js";
import type { Question, Rule } from "./layout.js";

export interface ChoiceEvidence {
  id: string;
  coreValid: number;
  coreSize: number;
  ringValid: number;
  ringSize: number;
  coreMean: number | null;
  ringMean: number | null;
  score: number | null;
}

export type DecisionKind = "blank" | "marked" | "review";
export type ReviewReason = "coverage" | "uncertain" | "close_single" | "too_many_marks";

export interface QuestionResult {
  id: string;
  kind: DecisionKind;
  reasons: ReviewReason[];
  marks: string[];
  choices: ChoiceEvidence[];
}

function mean(count: number, sum: number): number | null {
  if (!count) {
    return null;
  }
  return sum / count / PROBABILITY_SCALE;
}

export function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function evidence(choiceId: string, window: Window, pool: WindowPool): ChoiceEvidence {
  const coreMean = mean(pool.core.count, pool.core.sum);
  const ringMean = mean(pool.ring.count, pool.ring.sum);
  return {
    id: choiceId,
    coreValid: pool.core.count,
    coreSize: window.coreSize,
    ringValid: pool.ring.count,
    ringSize: window.ringSize,
    coreMean,
    ringMean,
    score: coreMean === null || ringMean === null ? null : roundScore(Math.max(0, coreMean - ringMean)),
  };
}

export function decide(question: Question, rule: Rule, choices: ChoiceEvidence[]): QuestionResult {
  const reasons = new Set<ReviewReason>();
  const marked: ChoiceEvidence[] = [];
  for (const choice of choices) {
    if (choice.score === null || choice.coreValid / choice.coreSize < rule.minCoverage
        || choice.ringValid / choice.ringSize < rule.minCoverage) {
      reasons.add("coverage");
    } else if (choice.score >= rule.markAbove) {
      marked.push(choice);
    } else if (choice.score > rule.clearBelow) {
      reasons.add("uncertain");
    }
  }
  if (marked.length > question.maxMarks) {
    reasons.add("too_many_marks");
  }
  if (question.maxMarks === 1 && marked.length === 1) {
    const best = marked[0];
    const nearest = Math.max(0, ...choices.filter(choice => choice !== best).map(choice => choice.score ?? 0));
    if (roundScore(best.score! - nearest) < rule.singleMargin) {
      reasons.add("close_single");
    }
  }
  if (reasons.size) {
    return { id: question.id, kind: "review", reasons: [...reasons], marks: [], choices };
  }
  return {
    id: question.id,
    kind: marked.length ? "marked" : "blank",
    reasons: [],
    marks: marked.map(choice => choice.id),
    choices,
  };
}
