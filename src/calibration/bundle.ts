import { digest } from "../contract.js";
import { DEFAULT_BUDGET } from "../operator/execute.js";
import type { Budget, Kernel } from "../operator/execute.js";
import { geometry } from "../operator/geometry.js";
import type { PageGeometry, Window } from "../operator/geometry.js";
import { checkAlignment } from "../operator/layout.js";
import type { Layout, Page } from "../operator/layout.js";
import { planStripes } from "../operator/stripes.js";
import type { CalibrationPolicy, CalibrationRequest, PairedPage } from "./types.js";
import { channelEvidenceKey } from "./types.js";
import { normalizePage } from "./exposure.js";
import type { NormalizedPage } from "./exposure.js";
import { blockedPixels, exposureSupported, fitResponses } from "./response.js";
import type { GroupCalibration } from "./response.js";
import {
  pairedIntegralPooler,
  pairedSparsePooler,
  pairedStripedPooler,
} from "./kernels.js";
import type { CalibrationContext, UnsupportedReason } from "./kernels.js";
import { calibratedEvidence, decideCalibrated } from "./evidence.js";
import type { CalibratedQuestionResult } from "./evidence.js";

export const CALIBRATION_VERSION = "paired-paper-v1";

export interface CalibrationBundle {
  id: string;
  version: string;
  layout: { id: string; revision: number };
  shading: string;
  policy: CalibrationPolicy;
  groups: GroupCalibration[];
  /** 每组在成对空白上的残差均值，作为在线页的空白锚点。 */
  blankAnchors: Record<string, number | null>;
  fitPageIds: string[];
  validationPageIds: string[];
  /** 两通道原始来源摘要，复算时逐页核对，防止用别的采集顶替。 */
  sourceDigests: string[];
  physicalSources: string[];
  digest: string;
}

export interface CalibratedPageResult {
  id: string;
  shading: string;
  kernel: Kernel;
  exposureObserved: number | null;
  exposureStatus: NormalizedPage["exposure"]["status"];
  sourceDigest: string;
  calibrationDigest: string;
  questions: CalibratedQuestionResult[];
  pixelVisits: number;
  scratchBytes: number;
}

function questionGroupMap(
  bundle: CalibrationBundle,
  normalized: NormalizedPage,
): { groups: Map<string, GroupCalibration>; unsupported: Map<string, UnsupportedReason> } {
  const groups = new Map<string, GroupCalibration>();
  const unsupported = new Map<string, UnsupportedReason>();
  const observed = normalized.exposure.observed;
  if (normalized.exposure.status !== "ok") {
    for (const group of bundle.groups) {
      for (const questionId of group.questions) {
        unsupported.set(questionId, "control_insufficient");
      }
    }
    return { groups, unsupported };
  }
  for (const group of bundle.groups) {
    for (const questionId of group.questions) {
      if (group.status !== "supported" || group.relation === null) {
        unsupported.set(questionId, group.status === "discrimination_lacking" ? "channel_missing" : "calibration_unsupported");
        continue;
      }
      if (observed === null || !exposureSupported(group, observed)) {
        unsupported.set(questionId, "exposure_outside");
        continue;
      }
      groups.set(questionId, group);
    }
  }
  return { groups, unsupported };
}

function buildContext(bundle: CalibrationBundle, page: PairedPage): CalibrationContext {
  const normalized = normalizePage(page);
  const { groups, unsupported } = questionGroupMap(bundle, normalized);
  return { normalized, questionGroups: groups, unsupported };
}

function toLegacyPage(page: PairedPage): Page {
  // 在线判读的旧口径分母继续用主通道原始 logit。
  return {
    id: page.id,
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
    logits: page.main,
  };
}

function blankAnchorFor(bundle: CalibrationBundle, group: GroupCalibration): number | null {
  return bundle.blankAnchors[group.groupId] ?? null;
}

function chooseKernel(
  requested: Kernel,
  page: PairedPage,
  data: PageGeometry,
  budget: Readonly<Budget>,
): { kernel: Kernel; stripes: ReturnType<typeof planStripes> } {
  const integralBytes = data.integralBytes;
  if (requested === "sparse") {
    return { kernel: "sparse", stripes: null };
  }
  if (requested === "integral") {
    if (integralBytes <= budget.scratchBytes) {
      return { kernel: "integral", stripes: null };
    }
    // 显式要求积分图但预算不足时降级到条带/稀疏，结论口径保持一致。
  }
  if (requested === "striped") {
    const stripes = planStripes(page.width, page.height, data, budget.scratchBytes);
    if (stripes) {
      return { kernel: "striped", stripes };
    }
  }
  // auto 或首选路径受预算约束时，按积分图、条带、稀疏的顺序降级，结论口径保持一致。
  if (integralBytes <= budget.scratchBytes) {
    return { kernel: "integral", stripes: null };
  }
  const stripes = planStripes(page.width, page.height, data, budget.scratchBytes);
  if (stripes) {
    return { kernel: "striped", stripes };
  }
  return { kernel: "sparse", stripes: null };
}

function runCalibratedPage(
  layout: Layout,
  bundle: CalibrationBundle,
  page: PairedPage,
  requested: Kernel,
  budget: Readonly<Budget>,
): CalibratedPageResult {
  checkAlignment(layout, toLegacyPage(page));
  const legacyPage = toLegacyPage(page);
  const data: PageGeometry = geometry(layout, legacyPage);
  const context = buildContext(bundle, page);
  const selected = chooseKernel(requested, page, data, budget);
  const results: CalibratedQuestionResult[] = [];
  let scratchBytes = 0;
  let pixelVisits = 0;

  for (let q = 0; q < layout.questions.length; q++) {
    const question = layout.questions[q];
    const windows = data.windows[q];
    const group = context.questionGroups.get(question.id) ?? null;
    const unsupportedReason = context.unsupported.get(question.id) ?? null;
    const anchor = group ? blankAnchorFor(bundle, group) : null;
    // 每题只构建一次归约器；该题所有选项窗共享同一份校准参数与同一次曝光解释。
    const pooler = selected.kernel === "integral"
      ? pairedIntegralPooler(legacyPage, context, question.id)
      : selected.kernel === "striped"
        ? pairedStripedPooler(legacyPage, context, question.id, selected.stripes!, windows)
        : pairedSparsePooler(legacyPage, context, question.id);
    if (selected.kernel === "integral") {
      scratchBytes = Math.max(scratchBytes, (legacyPage.width + 1) * (legacyPage.height + 1) * 48);
    } else if (selected.kernel === "striped") {
      scratchBytes = Math.max(scratchBytes, (selected.stripes!.rows + 1) * (legacyPage.width + 1) * 48);
    }
    const choices = windows.map((window: Window, position: number) => {
      const pool = pooler(window);
      pixelVisits += window.coreSize + window.ringSize;
      return calibratedEvidence(
        question.choices[position].id,
        window,
        pool,
        anchor,
        bundle.policy.minMargin,
        unsupportedReason,
      );
    });
    results.push(decideCalibrated(question, layout.rule, choices, bundle.policy.minPairCoverage));
  }

  return {
    id: page.id,
    shading: page.shading,
    kernel: selected.kernel,
    exposureObserved: context.normalized.exposure.observed,
    exposureStatus: context.normalized.exposure.status,
    sourceDigest: channelEvidenceKey(page),
    calibrationDigest: bundle.digest,
    questions: results,
    pixelVisits,
    scratchBytes,
  };
}

/** 用拟合资料生成校准包；空白锚点是每组成对空白残差的均值。 */
export function buildCalibration(request: CalibrationRequest): CalibrationBundle {
  const normalizedFit = request.material.fit.map(normalizePage);
  const fit = fitResponses(normalizedFit, request.policy);
  const blankAnchors: Record<string, number | null> = {};
  for (const group of fit.groups) {
    if (group.status !== "supported" || !group.relation) {
      blankAnchors[group.groupId] = null;
      continue;
    }
    let count = 0;
    let residualSum = 0;
    for (const item of normalizedFit) {
      const owner = item.page.groups.find(candidate => candidate.id === group.groupId);
      if (!owner || item.exposure.status !== "ok") {
        continue;
      }
      const blocked = blockedPixels(item.page);
      for (const rect of owner.rects) {
        for (let y = rect.y0; y < rect.y1; y++) {
          for (let x = rect.x0; x < rect.x1; x++) {
            const index = y * item.page.width + x;
            if (blocked.has(index)) {
              continue;
            }
            const main = item.main[index];
            const control = item.control[index];
            if (main === null || control === null) {
              continue;
            }
            const paper = group.relation.intercept + group.relation.slope * control;
            residualSum += main - paper;
            count++;
          }
        }
      }
    }
    blankAnchors[group.groupId] = count ? residualSum / count : null;
  }
  const allPages = [...request.material.fit, ...request.material.validation];
  const partial = {
    id: request.id,
    version: CALIBRATION_VERSION,
    layout: request.layout,
    shading: request.shading,
    policy: request.policy,
    groups: fit.groups,
    blankAnchors,
    fitPageIds: request.material.fit.map(page => page.id),
    validationPageIds: request.material.validation.map(page => page.id),
    sourceDigests: allPages.map(channelEvidenceKey),
    physicalSources: [...new Set(allPages.map(page => page.physicalSource))],
  };
  return { ...partial, digest: digest(partial) };
}

export function runCalibratedPages(
  layout: Layout,
  bundle: CalibrationBundle,
  pages: PairedPage[],
  kernel: Kernel = "sparse",
  budget: Readonly<Budget> = DEFAULT_BUDGET,
): CalibratedPageResult[] {
  return pages.map(page => runCalibratedPage(layout, bundle, page, kernel, budget));
}
