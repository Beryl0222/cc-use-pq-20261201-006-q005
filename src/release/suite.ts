import { choose, digest, id, list, object, reject, unique } from "../contract.js";
import { checkAlignment, pageEvidenceKey, readPage, readRef } from "../operator/layout.js";
import type { Layout, LayoutRef, Page } from "../operator/layout.js";
import type { DecisionKind } from "../operator/decision.js";

export const LABELS = ["blank", "marked", "review"] as const;
export const GROUPS = ["clean", "offset", "masked"] as const;
export type Group = typeof GROUPS[number];

export interface Label {
  question: string;
  kind: DecisionKind;
  marks: string[];
}

export interface Sample {
  group: Group;
  page: Page;
  labels: Label[];
}

export interface Suite {
  id: string;
  layout: LayoutRef;
  samples: Sample[];
}

export interface SuiteSummary {
  id: string;
  layout: LayoutRef;
  fingerprint: string;
  pages: number;
  counts: Record<Group, number>;
  labels: Record<DecisionKind, number>;
}

const MAX_SUITE_PIXELS = 524_288;

function readLabel(value: unknown, path: string): Label {
  const row = object(value, path, ["question", "kind", "marks"]);
  const kind = choose(row.kind, path + ".kind", LABELS);
  const marks = list(row.marks, path + ".marks", kind === "marked" ? 1 : 0, kind === "marked" ? 16 : 0)
    .map((item, index) => id(item, `${path}.marks[${index}]`));
  unique(marks, item => item, path + ".marks");
  return { question: id(row.question, path + ".question"), kind, marks: marks.sort() };
}

export function readSuite(value: unknown): Suite {
  const row = object(value, "suite", ["id", "layout", "samples"]);
  let pixels = 0;
  const samples = list(row.samples, "suite.samples", 1, 32).map((item, index) => {
    const path = `samples[${index}]`;
    const sample = object(item, path, ["group", "page", "labels"]);
    const page = readPage(sample.page, path + ".page");
    pixels += page.logits.length;
    if (pixels > MAX_SUITE_PIXELS) {
      reject("校验集张量总量超过上限");
    }
    const labels = list(sample.labels, path + ".labels", 1, 64)
      .map((item, position) => readLabel(item, `${path}.labels[${position}]`));
    unique(labels, label => label.question, path + ".labels");
    labels.sort((a, b) => a.question < b.question ? -1 : a.question > b.question ? 1 : 0);
    return { group: choose(sample.group, path + ".group", GROUPS), page, labels };
  });
  unique(samples, sample => sample.page.id, "suite.samples");
  unique(samples, sample => pageEvidenceKey(sample.page), "suite.samples 的校验证据");
  return {
    id: id(row.id, "suite.id"),
    layout: readRef(row.layout),
    samples,
  };
}

export function characterize(suite: Suite, layout: Layout): SuiteSummary {
  const counts: Record<Group, number> = { clean: 0, offset: 0, masked: 0 };
  const labels: Record<DecisionKind, number> = { blank: 0, marked: 0, review: 0 };
  for (const sample of suite.samples) {
    const { page } = sample;
    checkAlignment(layout, page);
    const hasMask = page.logits.includes(null);
    const shifted = page.dx !== 0 || page.dy !== 0;
    const dimsMatch = page.width === layout.width && page.height === layout.height;
    if ((sample.group === "clean" && (hasMask || shifted || !dimsMatch))
        || (sample.group === "offset" && (!shifted || hasMask))
        || (sample.group === "masked" && !hasMask)) {
      reject(`校验页面 ${page.id} 与分组 ${sample.group} 的声明不符`);
    }
    if (sample.labels.length !== layout.questions.length) {
      reject(`校验页面 ${page.id} 需要给版式的每道题标注真值`);
    }
    const byQuestion = new Map(sample.labels.map(label => [label.question, label]));
    for (const question of layout.questions) {
      const label = byQuestion.get(question.id);
      if (!label) {
        reject(`校验页面 ${page.id} 缺少题目 ${question.id} 的真值`);
      }
      const validChoices = new Set(question.choices.map(choice => choice.id));
      if (label.marks.length > question.maxMarks || label.marks.some(mark => !validChoices.has(mark))) {
        reject(`校验页面 ${page.id} 的题目 ${question.id} 真值不符合版式`);
      }
      labels[label.kind]++;
    }
    counts[sample.group]++;
  }
  return {
    id: suite.id,
    layout: suite.layout,
    pages: suite.samples.length,
    fingerprint: digest(suite),
    counts,
    labels,
  };
}
