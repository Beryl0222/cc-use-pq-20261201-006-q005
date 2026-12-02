import { digest, id, list, object, reject } from "../contract.js";
import type { Budget, Kernel } from "../operator/execute.js";
import { MAX_BATCH_PIXELS, checkAlignment, readRef } from "../operator/layout.js";
import type { Layout, LayoutRef } from "../operator/layout.js";
import type { PairedPage } from "./types.js";
import { channelEvidenceKey, readPairedPage } from "./types.js";
import type { CalibrationBundle } from "./bundle.js";
import { CALIBRATION_VERSION, runCalibratedPages } from "./bundle.js";
import type { CalibratedPageResult } from "./bundle.js";

export type CalibrationRunMode = "preview" | "live";

export interface CalibrationRunRequest {
  id: string;
  mode: CalibrationRunMode;
  target: LayoutRef;
  calibration: string | null;
  pages: PairedPage[];
  kernel: Kernel;
}

export interface CalibrationRunHeader {
  id: string;
  mode: CalibrationRunMode;
  inputDigest: string;
  layout: LayoutRef;
  calibrationId: string | null;
  calibrationDigest: string | null;
  calibrationVersion: string;
  kernel: Kernel;
  budget: Budget;
  pageCount: number;
  reviewQuestions: number;
  markedQuestions: number;
  blankQuestions: number;
  sourceDigests: string[];
  pages: CalibratedPageResult[];
}

const MAX_CALIBRATION_BATCH_PIXELS = 1_048_576;

export function readCalibrationPages(value: unknown): PairedPage[] {
  let pixels = 0;
  const pages = list(value, "pairedPages", 1, 32).map((item, index) => {
    const page = readPairedPage(item, `pairedPages[${index}]`, false);
    pixels += page.width * page.height;
    if (pixels > MAX_CALIBRATION_BATCH_PIXELS) {
      reject("双通道批次张量总量超过上限");
    }
    if (page.labels.length) {
      reject("在线双通道页不能携带人工标注，标注只属于标定资料");
    }
    return page;
  });
  const seen = new Set<string>();
  for (const page of pages) {
    if (seen.has(page.id)) {
      reject("双通道批次页面标识重复");
    }
    seen.add(page.id);
  }
  return pages;
}

export function readCalibrationRun(value: unknown): CalibrationRunRequest {
  const row = object(value, "calibrationRun", [
    "id", "mode", "layout", "calibration", "kernel", "pairedPages",
  ]);
  const mode = row.mode === "preview" || row.mode === "live" ? row.mode
    : reject("mode 应为 preview 或 live");
  // 双通道批次始终显式锁定版式修订与校准，不接受隐式“当前发布”。
  const target = readRef(row.layout);
  const kernel = row.kernel === "sparse" || row.kernel === "integral" || row.kernel === "striped"
    ? row.kernel
    : reject("kernel 应为 sparse、integral 或 striped");
  const calibration = row.calibration === undefined || row.calibration === null
    ? null
    : id(row.calibration, "calibration");
  return {
    id: id(row.id, "calibrationRun.id"),
    mode,
    target,
    calibration,
    kernel,
    pages: readCalibrationPages(row.pairedPages),
  };
}

export function executeCalibrationBatch(
  request: CalibrationRunRequest,
  layout: Layout,
  bundle: CalibrationBundle | null,
  budget: Readonly<Budget>,
): CalibrationRunHeader {
  let reviewQuestions = 0;
  let markedQuestions = 0;
  let blankQuestions = 0;
  if (!bundle) {
    reject("该底纹没有已激活的背景校准，不能把未校正结果当成已校正上线");
  }
  if (request.pages.length === 0) {
    reject("双通道批次至少包含一页");
  }
  if (bundle.shading !== request.pages[0].shading
      || request.pages.some(page => page.shading !== bundle.shading)) {
    reject("批次底纹与校准包支持的底纹不一致，不能借用其他底纹的响应");
  }
  for (const page of request.pages) {
    checkAlignment(layout, {
      id: page.id, width: page.width, height: page.height,
      dx: page.dx, dy: page.dy, logits: page.main,
    });
    if (page.width * page.height > MAX_BATCH_PIXELS) {
      reject(`页面 ${page.id} 像素数超过上限`);
    }
  }
  const pages = runCalibratedPages(layout, bundle, request.pages, request.kernel, budget);
  for (const page of pages) {
    for (const question of page.questions) {
      reviewQuestions += question.kind === "review" ? 1 : 0;
      markedQuestions += question.kind === "marked" ? 1 : 0;
      blankQuestions += question.kind === "blank" ? 1 : 0;
    }
  }
  const header: CalibrationRunHeader = {
    id: request.id,
    mode: request.mode,
    inputDigest: digest(request),
    layout: { id: layout.id, revision: layout.revision },
    calibrationId: bundle?.id ?? null,
    calibrationDigest: bundle?.digest ?? null,
    calibrationVersion: bundle?.version ?? CALIBRATION_VERSION,
    kernel: request.kernel,
    budget: { ...budget },
    pageCount: pages.length,
    reviewQuestions,
    markedQuestions,
    blankQuestions,
    sourceDigests: request.pages.map(channelEvidenceKey),
    pages,
  };
  return header;
}

export function calibrationHeader(run: CalibrationRunHeader): Omit<CalibrationRunHeader, "pages"> {
  const { pages: _pages, ...header } = run;
  return header;
}
