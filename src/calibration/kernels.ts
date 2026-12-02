import { allocateTable, populateTable, tableBox } from "../operator/kernels.js";
import type { Pool, Tables, WindowPool } from "../operator/kernels.js";
import type { Window } from "../operator/geometry.js";
import type { Rect, Page } from "../operator/layout.js";
import type { StripePlan } from "../operator/stripes.js";
import type { GroupCalibration } from "./response.js";
import { predictPaper } from "./response.js";
import type { NormalizedPage } from "./exposure.js";

/**
 * 成对证据池：
 * - pairedValid：两通道都有效、且该窗口有可用校准的像素数
 * - residualSum：主通道标称值减去模型纸面贡献后的残差和（不是整环亮值）
 * - rawMainSum/rawControlSum：校正前的两通道原始标称值，用于可复核的前后证据
 * - paperSum：被抵消的纸面贡献量
 * - missingPair：落在窗口内但至少一个通道缺测、或该窗口无校准支持的像素数
 */
export interface PairedPool {
  pairedValid: number;
  missingPair: number;
  residualSum: number;
  paperSum: number;
  rawMainSum: number;
  rawControlSum: number;
}

export interface PairedWindowPool extends WindowPool {
  paired: PairedPool;
}

export interface CalibrationContext {
  normalized: NormalizedPage;
  /** 题 id -> 支持该题的空白组（同底纹、同一次曝光解释）。 */
  questionGroups: Map<string, GroupCalibration>;
  /** 题 id -> 不能校正的具体原因。 */
  unsupported: Map<string, UnsupportedReason>;
}

export type UnsupportedReason =
  | "channel_missing"
  | "control_insufficient"
  | "calibration_unsupported"
  | "exposure_outside";

export const UNSUPPORTED_REASONS: readonly UnsupportedReason[] = [
  "channel_missing",
  "control_insufficient",
  "calibration_unsupported",
  "exposure_outside",
];

interface ResidualTable {
  residual: Tables;
  paper: Tables;
  main: Tables;
  control: Tables;
  pairCount: Tables;
  missingCount: Tables;
  stride: number;
}

function resolveGroup(
  context: CalibrationContext,
  questionId: string,
): GroupCalibration | null {
  const { normalized, unsupported } = context;
  if (normalized.exposure.status !== "ok" || unsupported.has(questionId)) {
    return null;
  }
  return context.questionGroups.get(questionId) ?? null;
}

/** 单像素残差：只减模型预测的纸面贡献，避免把整环亮值从核心直接减掉。 */
function residualAt(
  normalized: NormalizedPage,
  group: GroupCalibration,
  index: number,
): { residual: number; paper: number; main: number; control: number } | null {
  const main = normalized.main[index];
  const control = normalized.control[index];
  if (main === null || control === null || group.relation === null) {
    return null;
  }
  const paper = predictPaper(group.relation, control);
  return { residual: main - paper, paper, main, control };
}

function emptyPaired(): PairedPool {
  return { pairedValid: 0, missingPair: 0, residualSum: 0, paperSum: 0, rawMainSum: 0, rawControlSum: 0 };
}

/** 旧单通道口径的逐矩形池化（基于主通道原始 logit），用于保留旧版式覆盖分母。 */
function legacyPool(page: Page, rect: Rect): Pool {
  const pool: Pool = { count: 0, sum: 0 };
  for (let y = rect.y0; y < rect.y1; y++) {
    const end = y * page.width + rect.x1;
    for (let index = y * page.width + rect.x0; index < end; index++) {
      const logit = page.logits[index];
      if (logit !== null) {
        pool.count++;
        pool.sum += Math.round(1_000_000_000 / (1 + Math.exp(-logit)));
      }
    }
  }
  return pool;
}

function legacyWindow(page: Page, window: Window): { core: Pool; ring: Pool } {
  const core = legacyPool(page, window.core);
  const ring: Pool = { count: 0, sum: 0 };
  for (const part of window.ring) {
    const partial = legacyPool(page, part);
    ring.count += partial.count;
    ring.sum += partial.sum;
  }
  return { core, ring };
}

function mergePaired(core: PairedPool, ring: PairedPool): PairedPool {
  return {
    pairedValid: core.pairedValid + ring.pairedValid,
    missingPair: core.missingPair + ring.missingPair,
    residualSum: core.residualSum + ring.residualSum,
    paperSum: core.paperSum + ring.paperSum,
    rawMainSum: core.rawMainSum + ring.rawMainSum,
    rawControlSum: core.rawControlSum + ring.rawControlSum,
  };
}

function sparseAccumulate(rect: Rect, context: CalibrationContext, group: GroupCalibration | null, pool: PairedPool): void {
  const { normalized } = context;
  for (let y = rect.y0; y < rect.y1; y++) {
    const end = y * normalized.page.width + rect.x1;
    for (let index = y * normalized.page.width + rect.x0; index < end; index++) {
      const mainMissing = normalized.page.main[index] === null;
      const controlMissing = normalized.page.control[index] === null;
      // 两通道缺测不同步、或校准不支持时都不能伪装背景已校正。
      if (mainMissing || controlMissing || group === null) {
        pool.missingPair++;
        continue;
      }
      const value = residualAt(normalized, group, index);
      if (!value) {
        pool.missingPair++;
        continue;
      }
      pool.pairedValid++;
      pool.residualSum += value.residual;
      pool.paperSum += value.paper;
      pool.rawMainSum += value.main;
      pool.rawControlSum += value.control;
    }
  }
}

/** 稀疏 CPU 路径：逐窗口直接遍历，作为所有其他路径的数值参考。 */
export function pairedSparsePooler(
  layoutPage: Page,
  context: CalibrationContext,
  questionId: string,
): (window: Window) => PairedWindowPool {
  const group = resolveGroup(context, questionId);
  return (window: Window) => {
    const { core, ring } = legacyWindow(layoutPage, window);
    const pairedCore = emptyPaired();
    const pairedRing = emptyPaired();
    sparseAccumulate(window.core, context, group, pairedCore);
    for (const part of window.ring) {
      sparseAccumulate(part, context, group, pairedRing);
    }
    return { core, ring, paired: mergePaired(pairedCore, pairedRing) };
  };
}

function allocateResidualTables(width: number, rows: number): ResidualTable {
  const make = () => allocateTable(width, rows);
  return {
    residual: make(),
    paper: make(),
    main: make(),
    control: make(),
    pairCount: make(),
    missingCount: make(),
    stride: width + 1,
  };
}

function populateResidual(
  tables: ResidualTable,
  context: CalibrationContext,
  group: GroupCalibration | null,
  y0: number,
  y1: number,
): void {
  const { normalized } = context;
  const { stride } = tables;
  let sampleIndex = y0 * normalized.page.width;
  for (let y = 1; y <= y1 - y0; y++) {
    let residual = 0;
    let paper = 0;
    let mainSum = 0;
    let controlSum = 0;
    let pairs = 0;
    let missing = 0;
    for (let x = 1; x <= normalized.page.width; x++, sampleIndex++) {
      const mainMissing = normalized.page.main[sampleIndex] === null;
      const controlMissing = normalized.page.control[sampleIndex] === null;
      if (!mainMissing && !controlMissing && group !== null) {
        const value = residualAt(normalized, group, sampleIndex);
        if (value) {
          residual += value.residual;
          paper += value.paper;
          mainSum += value.main;
          controlSum += value.control;
          pairs++;
        } else {
          missing++;
        }
      } else {
        missing++;
      }
      const cell = y * stride + x;
      tables.residual.weights[cell] = tables.residual.weights[cell - stride] + residual;
      tables.paper.weights[cell] = tables.paper.weights[cell - stride] + paper;
      tables.main.weights[cell] = tables.main.weights[cell - stride] + mainSum;
      tables.control.weights[cell] = tables.control.weights[cell - stride] + controlSum;
      tables.pairCount.counts[cell] = tables.pairCount.counts[cell - stride] + pairs;
      tables.missingCount.counts[cell] = tables.missingCount.counts[cell - stride] + missing;
    }
  }
}

function residualBox(tables: ResidualTable, rect: Rect): PairedPool {
  return {
    pairedValid: tableBox(tables.pairCount, rect).count,
    missingPair: tableBox(tables.missingCount, rect).count,
    residualSum: tableBox(tables.residual, rect).sum,
    paperSum: tableBox(tables.paper, rect).sum,
    rawMainSum: tableBox(tables.main, rect).sum,
    rawControlSum: tableBox(tables.control, rect).sum,
  };
}

/** 积分图 CPU 路径：每题一次构建，重叠题窗复用同一份表，不重复读整页。 */
export function pairedIntegralPooler(
  layoutPage: Page,
  context: CalibrationContext,
  questionId: string,
): (window: Window) => PairedWindowPool {
  const group = resolveGroup(context, questionId);
  const tables = allocateResidualTables(layoutPage.width, layoutPage.height);
  populateResidual(tables, context, group, 0, layoutPage.height);
  const legacyTables = allocateTable(layoutPage.width, layoutPage.height);
  populateTable(legacyTables, layoutPage, 0, layoutPage.height);
  return (window: Window) => {
    const core = tableBox(legacyTables, window.core);
    const whole = tableBox(legacyTables, window.outer);
    const ring = { count: whole.count - core.count, sum: whole.sum - core.sum };
    const pairedCore = residualBox(tables, window.core);
    const pairedWhole = residualBox(tables, window.outer);
    const pairedRing: PairedPool = {
      pairedValid: pairedWhole.pairedValid - pairedCore.pairedValid,
      missingPair: pairedWhole.missingPair - pairedCore.missingPair,
      residualSum: pairedWhole.residualSum - pairedCore.residualSum,
      paperSum: pairedWhole.paperSum - pairedCore.paperSum,
      rawMainSum: pairedWhole.rawMainSum - pairedCore.rawMainSum,
      rawControlSum: pairedWhole.rawControlSum - pairedCore.rawControlSum,
    };
    return { core, ring, paired: mergePaired(pairedCore, pairedRing) };
  };
}

/**
 * 条带 CPU 路径：按条带构建残差积分表并累加窗口，内存受 scratch 预算约束。
 * 数值口径与稀疏/积分路径完全一致（换 CPU 路径不改变结论）。
 */
export function pairedStripedPooler(
  layoutPage: Page,
  context: CalibrationContext,
  questionId: string,
  plan: StripePlan,
  windows: Window[],
): (window: Window) => PairedWindowPool {
  const group = resolveGroup(context, questionId);
  const tables = allocateResidualTables(layoutPage.width, plan.rows);
  const legacyTables = allocateTable(layoutPage.width, plan.rows);
  const accumulators = new Map<Window, { core: PairedPool; outer: PairedPool; legacyCore: Pool; legacyOuter: Pool }>();
  for (const window of windows) {
    accumulators.set(window, {
      core: emptyPaired(),
      outer: emptyPaired(),
      legacyCore: { count: 0, sum: 0 },
      legacyOuter: { count: 0, sum: 0 },
    });
  }
  for (let y0 = 0; y0 < layoutPage.height; y0 += plan.rows) {
    const y1 = Math.min(layoutPage.height, y0 + plan.rows);
    populateResidual(tables, context, group, y0, y1);
    populateTable(legacyTables, layoutPage, y0, y1);
    for (const window of windows) {
      const acc = accumulators.get(window)!;
      accumulateResidualSlice(acc.outer, tables, window.outer, y0, y1);
      accumulateResidualSlice(acc.core, tables, window.core, y0, y1);
      accumulateLegacySlice(acc.legacyOuter, legacyTables, window.outer, y0, y1);
      accumulateLegacySlice(acc.legacyCore, legacyTables, window.core, y0, y1);
    }
  }
  return window => {
    const acc = accumulators.get(window)!;
    const pairedRing: PairedPool = {
      pairedValid: acc.outer.pairedValid - acc.core.pairedValid,
      missingPair: acc.outer.missingPair - acc.core.missingPair,
      residualSum: acc.outer.residualSum - acc.core.residualSum,
      paperSum: acc.outer.paperSum - acc.core.paperSum,
      rawMainSum: acc.outer.rawMainSum - acc.core.rawMainSum,
      rawControlSum: acc.outer.rawControlSum - acc.core.rawControlSum,
    };
    return {
      core: acc.legacyCore,
      ring: {
        count: acc.legacyOuter.count - acc.legacyCore.count,
        sum: acc.legacyOuter.sum - acc.legacyCore.sum,
      },
      paired: mergePaired(acc.core, pairedRing),
    };
  };
}

function accumulateResidualSlice(total: PairedPool, tables: ResidualTable, rect: Rect, y0: number, y1: number): void {
  const start = Math.max(rect.y0, y0);
  const stop = Math.min(rect.y1, y1);
  if (start >= stop || rect.x0 >= rect.x1) {
    return;
  }
  const partial = residualBox(tables, { x0: rect.x0, x1: rect.x1, y0: start - y0, y1: stop - y0 });
  total.pairedValid += partial.pairedValid;
  total.missingPair += partial.missingPair;
  total.residualSum += partial.residualSum;
  total.paperSum += partial.paperSum;
  total.rawMainSum += partial.rawMainSum;
  total.rawControlSum += partial.rawControlSum;
}

function accumulateLegacySlice(total: Pool, table: Tables, rect: Rect, y0: number, y1: number): void {
  const start = Math.max(rect.y0, y0);
  const stop = Math.min(rect.y1, y1);
  if (start >= stop || rect.x0 >= rect.x1) {
    return;
  }
  const partial = tableBox(table, { x0: rect.x0, x1: rect.x1, y0: start - y0, y1: stop - y0 });
  total.count += partial.count;
  total.sum += partial.sum;
}
