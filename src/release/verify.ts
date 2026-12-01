import { digest } from "../contract.js";
import type { DecisionKind, QuestionResult, ReviewReason } from "../operator/decision.js";
import { planPages, runPage } from "../operator/execute.js";
import type { Budget, KernelRequest, PageResult } from "../operator/execute.js";
import type { Layout, LayoutRef } from "../operator/layout.js";
import { GROUPS, LABELS } from "./suite.js";
import type { Group, Label, Suite, SuiteSummary } from "./suite.js";

export const OPERATOR_VERSION = "box-pool-v1";
export const QUALIFICATION_VERSION = "three-groups-v1";

interface Disagreement {
  page: string;
  question: string;
  reason: "label" | "kernel";
  expected: string;
  actual: string;
}

interface GroupResult {
  pages: number;
  questions: number;
  labelMismatches: number;
  kernelMismatches: number;
  confusion: Record<DecisionKind, Record<DecisionKind, number>>;
  wrongMarks: number;
  reviewReasons: Record<ReviewReason, number>;
  unsafeAcceptances: number;
}

export interface Qualification {
  suite: SuiteSummary;
  layout: LayoutRef;
  operatorVersion: string;
  ruleVersion: string;
  budget: Budget;
  kernel: KernelRequest;
  groups: Record<Group, GroupResult>;
  referenceVisits: number;
  candidateVisits: number;
  parityVisits: number;
  checkedKernels: KernelRequest[];
  worstScratchBytes: number;
  passed: boolean;
  blockers: string[];
  examples: Disagreement[];
  certificate: string;
}

function emptyGroup(): GroupResult {
  return {
    pages: 0,
    questions: 0,
    labelMismatches: 0,
    kernelMismatches: 0,
    confusion: {
      blank: { blank: 0, marked: 0, review: 0 },
      marked: { blank: 0, marked: 0, review: 0 },
      review: { blank: 0, marked: 0, review: 0 },
    },
    wrongMarks: 0,
    reviewReasons: { coverage: 0, uncertain: 0, close_single: 0, too_many_marks: 0 },
    unsafeAcceptances: 0,
  };
}

function labelSignature(result: Pick<QuestionResult, "kind" | "marks"> | Label): string {
  return [result.kind, ...[...result.marks].sort()].join(":");
}

function compare(
  label: Label,
  direct: QuestionResult,
  candidate: QuestionResult,
  alternates: QuestionResult[],
  sampleId: string,
  group: GroupResult,
  examples: Disagreement[],
): void {
  const wanted = labelSignature(label);
  const actual = labelSignature(candidate);
  group.confusion[label.kind][candidate.kind]++;
  for (const reason of candidate.reasons) {
    group.reviewReasons[reason]++;
  }
  if (actual !== wanted) {
    group.labelMismatches++;
    if (label.kind === "marked" && candidate.kind === "marked") {
      group.wrongMarks++;
    }
    if (candidate.kind !== "review") {
      group.unsafeAcceptances++;
    }
    if (examples.length < 24) {
      examples.push({ page: sampleId, question: label.question, reason: "label", expected: wanted, actual });
    }
  }
  // 数值证据、掩码计数、原因和选项顺序都是返回契约的一部分。
  const referenceFingerprint = digest(direct);
  const mismatch = [candidate, ...alternates].map(digest).find(hash => hash !== referenceFingerprint);
  if (mismatch) {
    group.kernelMismatches++;
    if (examples.length < 24) {
      examples.push({
        page: sampleId,
        question: label.question,
        reason: "kernel",
        expected: referenceFingerprint,
        actual: mismatch,
      });
    }
  }
}

function coverageBlockers(summary: SuiteSummary, groups: Record<Group, GroupResult>): string[] {
  const blockers: string[] = [];
  for (const name of GROUPS) {
    const group = groups[name];
    if (!group.pages) {
      blockers.push(`missing_group:${name}`);
    }
    if (group.labelMismatches) {
      blockers.push(`label_mismatch:${name}`);
    }
    if (group.kernelMismatches) {
      blockers.push(`kernel_mismatch:${name}`);
    }
  }
  for (const label of LABELS) {
    if (!summary.labels[label]) {
      blockers.push(`missing_label:${label}`);
    }
  }
  return blockers;
}

function totals(results: readonly PageResult[]): { visits: number; peak: number } {
  let visits = 0;
  let peak = 0;
  for (const page of results) {
    visits += page.pixelVisits;
    peak = Math.max(peak, page.scratchBytes);
  }
  return { visits, peak };
}

export function qualify(
  suite: Suite,
  summary: SuiteSummary,
  layout: Layout,
  kernel: KernelRequest,
  budget: Readonly<Budget>,
): Qualification {
  const pages = suite.samples.map(sample => sample.page);
  const reference = planPages(layout, pages, "sparse", budget);
  const candidate = planPages(layout, pages, kernel, budget);
  const additionalPaths = kernel === "auto" ? ["integral", "striped"] as const : [];
  const alternates = additionalPaths.map(path => planPages(layout, pages, path, budget));
  const groups: Record<Group, GroupResult> = {
    clean: emptyGroup(),
    offset: emptyGroup(),
    masked: emptyGroup(),
  };
  const examples: Disagreement[] = [];
  const references: PageResult[] = [];
  const candidates: PageResult[] = [];
  for (let index = 0; index < suite.samples.length; index++) {
    const sample = suite.samples[index];
    const direct = runPage(layout, reference[index]);
    const result = runPage(layout, candidate[index]);
    const group = groups[sample.group];
    const parity = alternates.map(path => path[index].kernel === result.kernel
      ? result : runPage(layout, path[index]));
    group.pages++;
    group.questions += sample.labels.length;
    const labels = new Map(sample.labels.map(label => [label.question, label]));
    for (let position = 0; position < result.questions.length; position++) {
      const item = result.questions[position];
      compare(labels.get(item.id)!, direct.questions[position], item, parity.map(page => page.questions[position]),
        sample.page.id, group, examples);
    }
    references.push(direct);
    candidates.push(result);
  }

  const blockers = coverageBlockers(summary, groups);
  const candidateTotals = totals(candidates);
  const verified = {
    suite: summary,
    layout: { id: layout.id, revision: layout.revision },
    operatorVersion: OPERATOR_VERSION,
    ruleVersion: QUALIFICATION_VERSION,
    budget: { ...budget },
    kernel,
    groups,
    referenceVisits: totals(references).visits,
    candidateVisits: candidateTotals.visits,
    parityVisits: alternates.flat().reduce((sum, plan) => sum + plan.reservedVisits, 0),
    checkedKernels: Array.from(new Set<KernelRequest>(["sparse", kernel, ...additionalPaths])),
    worstScratchBytes: Math.max(candidateTotals.peak, ...alternates.flat().map(plan => plan.scratchBytes)),
    passed: blockers.length === 0,
    blockers,
    examples,
  };
  return { ...verified, certificate: digest(verified) };
}
