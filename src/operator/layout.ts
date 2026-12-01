import { digest, id, integer, list, object, real, reject, unique } from "../contract.js";

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Choice {
  id: string;
  core: Rect;
  border: number;
}

export interface Question {
  id: string;
  maxMarks: number;
  choices: Choice[];
}

export interface Rule {
  minCoverage: number;
  clearBelow: number;
  markAbove: number;
  singleMargin: number;
}

export interface Layout {
  id: string;
  revision: number;
  width: number;
  height: number;
  maxShift: number;
  rule: Rule;
  questions: Question[];
}

export interface LayoutRef {
  id: string;
  revision: number;
}

export interface Page {
  id: string;
  width: number;
  height: number;
  dx: number;
  dy: number;
  logits: (number | null)[];
}

export const MAX_PIXELS = 262_144;
export const MAX_BATCH_PIXELS = 1_048_576;
export const MAX_SHIFT = 32;

export function area(rect: Rect): number {
  return (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
}

export function expand(core: Rect, border: number): Rect {
  return {
    x0: core.x0 - border,
    y0: core.y0 - border,
    x1: core.x1 + border,
    y1: core.y1 + border,
  };
}

function intersect(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function rectangle(value: unknown, path: string, width: number, height: number): Rect {
  const row = object(value, path, ["x0", "y0", "x1", "y1"]);
  const x0 = integer(row.x0, path + ".x0", 0, width - 1);
  const y0 = integer(row.y0, path + ".y0", 0, height - 1);
  return {
    x0,
    y0,
    x1: integer(row.x1, path + ".x1", x0 + 1, width),
    y1: integer(row.y1, path + ".y1", y0 + 1, height),
  };
}

function rule(value: unknown): Rule {
  const row = object(value, "rule", ["minCoverage", "clearBelow", "markAbove", "singleMargin"]);
  const result = {
    minCoverage: real(row.minCoverage, "rule.minCoverage", 0.05, 1),
    clearBelow: real(row.clearBelow, "rule.clearBelow", 0, 1),
    markAbove: real(row.markAbove, "rule.markAbove", 0, 1),
    singleMargin: real(row.singleMargin, "rule.singleMargin", 0, 1),
  };
  if (result.markAbove - result.clearBelow < 0.000002) {
    reject("清空阈值和标记阈值至少相隔 0.000002");
  }
  return result;
}

function validateWindows(questions: Question[], width: number, height: number): void {
  const choices = questions.flatMap(question => question.choices);
  for (let i = 0; i < choices.length; i++) {
    const outer = expand(choices[i].core, choices[i].border);
    if (outer.x0 < 0 || outer.y0 < 0 || outer.x1 > width || outer.y1 > height) {
      reject("参考版式中每个标记的背景环应完整位于画布内");
    }
    for (let j = 0; j < choices.length; j++) {
      if (i !== j && intersect(outer, choices[j].core)) {
        reject("标记窗口不能把其他选项的核心当成背景");
      }
    }
  }
}

export function readLayout(value: unknown): Layout {
  const row = object(value, "layout", [
    "id", "revision", "width", "height", "maxShift", "rule", "questions",
  ]);
  const width = integer(row.width, "layout.width", 3, 1024);
  const height = integer(row.height, "layout.height", 3, 1024);
  if (width * height > MAX_PIXELS) {
    reject("参考画布像素数超过上限");
  }
  const questions = list(row.questions, "layout.questions", 1, 64).map((item, index) => {
    const path = `questions[${index}]`;
    const entry = object(item, path, ["id", "maxMarks", "choices"]);
    const choices = list(entry.choices, path + ".choices", 2, 16).map((item, position) => {
      const field = `${path}.choices[${position}]`;
      const choice = object(item, field, ["id", "core", "border"]);
      return {
        id: id(choice.id, field + ".id"),
        core: rectangle(choice.core, field + ".core", width, height),
        border: integer(choice.border, field + ".border", 1, 16),
      };
    });
    unique(choices, choice => choice.id, path + ".choices");
    return {
      id: id(entry.id, path + ".id"),
      maxMarks: integer(entry.maxMarks, path + ".maxMarks", 1, choices.length),
      choices,
    };
  });
  unique(questions, question => question.id, "layout.questions");
  validateWindows(questions, width, height);
  return {
    id: id(row.id, "layout.id"),
    revision: integer(row.revision, "layout.revision", 1, 2_147_483_647),
    width,
    height,
    maxShift: integer(row.maxShift, "layout.maxShift", 0, MAX_SHIFT),
    rule: rule(row.rule),
    questions,
  };
}

export function readRef(value: unknown): LayoutRef {
  const row = object(value, "layoutRef", ["id", "revision"]);
  return {
    id: id(row.id, "layoutRef.id"),
    revision: integer(row.revision, "layoutRef.revision", 1, 2_147_483_647),
  };
}

export function layoutKey(ref: LayoutRef): string {
  return `${ref.id}:${ref.revision}`;
}

export function readPage(value: unknown, path: string): Page {
  const row = object(value, path, ["id", "width", "height", "dx", "dy", "logits"]);
  const width = integer(row.width, path + ".width", 1, 1024);
  const height = integer(row.height, path + ".height", 1, 1024);
  const size = width * height;
  if (size > MAX_PIXELS) {
    reject(`${path} 像素数超过上限`);
  }
  const logits = list(row.logits, path + ".logits", size, size).map((sample, index) => (
    sample === null ? null : Math.fround(real(sample, `${path}.logits[${index}]`, -32, 32))
  ));
  return {
    id: id(row.id, path + ".id"),
    width,
    height,
    dx: integer(row.dx, path + ".dx", -MAX_SHIFT, MAX_SHIFT),
    dy: integer(row.dy, path + ".dy", -MAX_SHIFT, MAX_SHIFT),
    logits,
  };
}

export function checkAlignment(layout: Layout, page: Page): void {
  if (Math.abs(page.dx) > layout.maxShift || Math.abs(page.dy) > layout.maxShift) {
    reject(`页面 ${page.id} 偏移量超出版式允许范围`);
  }
}

export function pageEvidenceKey(page: Page): string {
  // 同一份张量改名后仍是同一份准入证据。
  return digest({
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
    logits: page.logits,
  });
}
