import { choose, digest, id, integer, list, object, reject, unique } from "../contract.js";
import { planPages, readKernel, runPage } from "../operator/execute.js";
import type { Budget, KernelRequest, PageResult } from "../operator/execute.js";
import { MAX_BATCH_PIXELS, readPage, readRef } from "../operator/layout.js";
import type { Layout, LayoutRef, Page } from "../operator/layout.js";
import type { DecisionKind } from "../operator/decision.js";
import { OPERATOR_VERSION } from "../release/verify.js";

type Mode = "preview" | "live";

interface Pins {
  generation: number;
  certificate: string;
}

export interface RunRequest {
  id: string;
  mode: Mode;
  target: LayoutRef | string;
  requestedGeneration: number | null;
  kernel: KernelRequest;
  pages: Page[];
}

export interface RunHeader {
  id: string;
  mode: Mode;
  inputDigest: string;
  layout: LayoutRef;
  layoutDigest: string;
  operatorVersion: string;
  generation: number | null;
  certificate: string | null;
  kernel: KernelRequest;
  budget: Budget;
  pageCount: number;
  outcomes: Record<DecisionKind, number>;
  visits: number;
  scratchPeakBytes: number;
}

export interface Run extends RunHeader {
  pages: PageResult[];
}

export function readPages(value: unknown): Page[] {
  let pixels = 0;
  const pages = list(value, "pages", 1, 32).map((page, index) => {
    const parsed = readPage(page, `pages[${index}]`);
    pixels += parsed.logits.length;
    if (pixels > MAX_BATCH_PIXELS) {
      reject("批次张量总量超过上限");
    }
    return parsed;
  });
  unique(pages, page => page.id, "pages");
  return pages;
}

export function readRun(value: unknown): RunRequest {
  const row = object(value, "run", ["id", "mode", "layout", "generation", "kernel", "pages"]);
  const mode = choose(row.mode, "mode", ["preview", "live"]);
  let target: string | LayoutRef;
  let requestedGeneration: number | null = null;
  let kernel: KernelRequest = "auto";
  if (mode === "preview") {
    target = readRef(row.layout);
    kernel = readKernel(row.kernel);
    if (row.generation !== undefined) {
      reject("预览仅锁定版式修订");
    }
  } else {
    target = id(row.layout, "layout");
    if (row.generation !== undefined) {
      requestedGeneration = integer(row.generation, "generation", 1, Number.MAX_SAFE_INTEGER);
    }
    if (row.kernel !== undefined) {
      reject("在线批次由发布证明确定算子路径");
    }
  }
  return {
    id: id(row.id, "run.id"),
    mode,
    target,
    requestedGeneration,
    kernel,
    pages: readPages(row.pages),
  };
}

export function runHeader(run: Run): RunHeader {
  const { pages: _pages, ...header } = run;
  return header;
}

export function executeBatch(
  request: RunRequest,
  layout: Layout,
  kernel: KernelRequest,
  pins: Pins | null,
  budget: Readonly<Budget>,
): Run {
  const plans = planPages(layout, request.pages, kernel, budget);
  const outcomes: Record<DecisionKind, number> = { marked: 0, blank: 0, review: 0 };
  const pages: PageResult[] = [];
  let visits = 0;
  let scratchPeakBytes = 0;
  for (const plan of plans) {
    const page = runPage(layout, plan);
    for (const row of page.questions) {
      outcomes[row.kind]++;
    }
    pages.push(page);
    scratchPeakBytes = Math.max(scratchPeakBytes, page.scratchBytes);
    visits += page.pixelVisits;
  }
  return {
    id: request.id,
    mode: request.mode,
    inputDigest: digest(request),
    layout: { id: layout.id, revision: layout.revision },
    layoutDigest: digest(layout),
    operatorVersion: OPERATOR_VERSION,
    generation: pins?.generation ?? null,
    certificate: pins?.certificate ?? null,
    kernel,
    budget: { ...budget },
    pageCount: pages.length,
    outcomes,
    visits,
    scratchPeakBytes,
    pages,
  };
}
