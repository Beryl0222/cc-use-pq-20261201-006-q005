import type { BlankGroup, PairedPage } from "./types.js";
import type { NormalizedPage } from "./exposure.js";
import type { Rect } from "../operator/layout.js";

/** 校准对一个空白组的支持状态。 */
export type GroupStatus = "supported" | "discrimination_lacking" | "evidence_outside" | "insufficient_pairs";

export interface ResponseRelation {
  /** 标称主通道纸面贡献 = intercept + slope × 标称对照通道。 */
  intercept: number;
  slope: number;
  /** 在成对空白上还原纹理的 RMSE（标称灰阶单位）。 */
  blankRmse: number;
  /** 对照通道在该组空白上的辨识力（标准差）。 */
  discrimination: number;
  pairedSamples: number;
}

export interface GroupCalibration {
  groupId: string;
  shading: string;
  questions: string[];
  rects: Rect[];
  status: GroupStatus;
  reason: string | null;
  relation: ResponseRelation | null;
  /** 只有控制块支持的曝光范围内才能外推到同底纹其他页。 */
  exposureMin: number | null;
  exposureMax: number | null;
  sourcePages: string[];
}

export interface FitOutcome {
  groups: GroupCalibration[];
}

export const MIN_PAIRED_SAMPLES = 8;

interface Sample {
  main: number;
  control: number;
}

/**
 * 已填涂题参考位置不能混入空白分布：标注为 marked 的题所关联的空白组，
 * 其全部像素在该页上排除。未标注（无法确认）的题同样按不可混入处理。
 */
export function blockedPixels(page: PairedPage): Set<number> {
  const blocked = new Set<number>();
  const labeledQuestions = new Set(page.labels.map(label => label.question));
  const markedOrUnknown = new Set(
    page.labels.filter(label => label.kind === "marked").map(label => label.question),
  );
  for (const group of page.groups) {
    const touchesMarked = group.questions.some(question => markedOrUnknown.has(question));
    const hasUnlabeled = group.questions.some(question => !labeledQuestions.has(question));
    if (!touchesMarked && !hasUnlabeled) {
      continue;
    }
    for (const rect of group.rects) {
      for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) {
          blocked.add(y * page.width + x);
        }
      }
    }
  }
  return blocked;
}

function leastSquares(samples: Sample[]): ResponseRelation {
  const n = samples.length;
  const meanMain = samples.reduce((sum, sample) => sum + sample.main, 0) / n;
  const meanControl = samples.reduce((sum, sample) => sum + sample.control, 0) / n;
  let cov = 0;
  let variance = 0;
  for (const sample of samples) {
    const dx = sample.control - meanControl;
    cov += (sample.main - meanMain) * dx;
    variance += dx * dx;
  }
  const slope = variance === 0 ? 0 : cov / variance;
  const intercept = meanMain - slope * meanControl;
  let squareError = 0;
  for (const sample of samples) {
    const residual = sample.main - (intercept + slope * sample.control);
    squareError += residual * residual;
  }
  return {
    intercept,
    slope,
    blankRmse: Math.sqrt(squareError / n),
    discrimination: Math.sqrt(variance / n),
    pairedSamples: n,
  };
}

function groupDefinition(pages: PairedPage[], groupId: string): BlankGroup {
  const group = pages.flatMap(page => page.groups).find(item => item.id === groupId);
  if (!group) {
    throw new Error(`空白组 ${groupId} 缺少定义`);
  }
  return group;
}

function collectSamples(item: NormalizedPage, group: BlankGroup, blocked: Set<number>): Sample[] {
  const samples: Sample[] = [];
  for (const rect of group.rects) {
    for (let y = rect.y0; y < rect.y1; y++) {
      for (let x = rect.x0; x < rect.x1; x++) {
        const index = y * item.page.width + x;
        if (blocked.has(index)) {
          continue;
        }
        const main = item.main[index];
        const control = item.control[index];
        // 背景口径只能用两个通道都有效的观测；缺测不同步时单通道值不入空白分布。
        if (main !== null && control !== null) {
          samples.push({ main, control });
        }
      }
    }
  }
  return samples;
}

/**
 * 用控制块已归一化的拟合页估计每个空白组的纸面响应关系。
 * 同一张纸在不同曝光下的配对扫描通过 physicalSource 关联，但每对像素各自贡献观测；
 * 曝光支持范围按控制块实测区间取并集，不外推到没有控制块支持的曝光。
 * 不能把另一种底纹或另一片曝光的强响应借来推断这里：每个组只收自己 rects 内的点。
 */
export function fitResponses(normalizedPages: NormalizedPage[], policy: {
  maxBlankRmse: number;
  minDiscrimination: number;
}): FitOutcome {
  const usable = normalizedPages.filter(item => item.exposure.status === "ok");
  const groupIds = [...new Set(usable.flatMap(item => item.page.groups.map(group => group.id)))];
  const groups: GroupCalibration[] = [];
  for (const groupId of groupIds) {
    const definition = groupDefinition(usable.map(item => item.page), groupId);
    const samples: Sample[] = [];
    const sourcePages: string[] = [];
    let exposureMin = Number.POSITIVE_INFINITY;
    let exposureMax = Number.NEGATIVE_INFINITY;
    for (const item of usable) {
      const group = item.page.groups.find(candidate => candidate.id === groupId);
      if (!group) {
        continue;
      }
      samples.push(...collectSamples(item, group, blockedPixels(item.page)));
      exposureMin = Math.min(exposureMin, item.exposure.observedMin!);
      exposureMax = Math.max(exposureMax, item.exposure.observedMax!);
      sourcePages.push(item.page.id);
    }
    let status: GroupStatus = "supported";
    let reason: string | null = null;
    let relation: ResponseRelation | null = null;
    if (samples.length < MIN_PAIRED_SAMPLES) {
      status = "insufficient_pairs";
      reason = `成对空白观测仅 ${samples.length} 个，少于下限 ${MIN_PAIRED_SAMPLES}`;
    } else {
      relation = leastSquares(samples);
      if (relation.discrimination < policy.minDiscrimination) {
        status = "discrimination_lacking";
        reason = "对照通道在该空白组没有辨识力";
      } else if (relation.blankRmse > policy.maxBlankRmse) {
        status = "evidence_outside";
        reason = "成对空白纹理还原误差超出校准证据支持";
      }
    }
    groups.push({
      groupId,
      shading: definition.shading,
      questions: definition.questions,
      rects: definition.rects,
      status,
      reason,
      relation,
      exposureMin: status === "supported" ? exposureMin : null,
      exposureMax: status === "supported" ? exposureMax : null,
      sourcePages: [...new Set(sourcePages)],
    });
  }
  return { groups };
}

/** 一次在线曝光是否落在该组校准支持的控制块范围内。 */
export function exposureSupported(group: GroupCalibration, observed: number): boolean {
  return group.status === "supported"
    && group.exposureMin !== null
    && group.exposureMax !== null
    && observed >= group.exposureMin
    && observed <= group.exposureMax;
}

export function predictPaper(relation: ResponseRelation, normalizedControl: number): number {
  return relation.intercept + relation.slope * normalizedControl;
}
