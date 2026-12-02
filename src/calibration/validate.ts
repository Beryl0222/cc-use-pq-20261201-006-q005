import { digest } from "../contract.js";
import type { Layout } from "../operator/layout.js";
import type { CalibrationPolicy, PairedPage } from "./types.js";
import type { CalibratedPageResult } from "./bundle.js";
import { CALIBRATION_VERSION, runCalibratedPages, type CalibrationBundle } from "./bundle.js";

export interface CalibrationMetric {
  independentPages: number;
  questions: number;
  falseConfirms: number;
  markLosses: number;
  reviews: number;
  falseConfirmRate: number;
  reviewRate: number;
  markLossRate: number;
}

export interface CalibrationQualification {
  calibration: string;
  calibrationDigest: string;
  version: string;
  layout: { id: string; revision: number };
  shading: string;
  policy: CalibrationPolicy;
  /** 拟合侧质量：成对空白纹理还原误差与标记余量。 */
  fit: {
    groupId: string;
    status: string;
    reason: string | null;
    blankRmse: number | null;
    discrimination: number | null;
    pairedSamples: number | null;
    anchor: number | null;
  }[];
  /** 独立物理页验证：用于判断浅笔迹有没有被吃掉、纯纸纹会不会误确认。 */
  validation: CalibrationMetric;
  passed: boolean;
  blockers: string[];
  pages: CalibratedPageResult[];
  certificate: string;
}

function metric(pages: CalibratedPageResult[], labeled: PairedPage[]): CalibrationMetric {
  const labelByPage = new Map(labeled.map(page => [page.id, new Map(page.labels.map(label => [label.question, label]))]));
  let questions = 0;
  let falseConfirms = 0;
  let markLosses = 0;
  let reviews = 0;
  for (const result of pages) {
    const labels = labelByPage.get(result.id);
    if (!labels) {
      continue;
    }
    for (const question of result.questions) {
      const label = labels.get(question.id);
      if (!label) {
        continue;
      }
      questions++;
      if (question.kind === "review") {
        reviews++;
      }
      const sameMarks = question.kind === "marked"
        && question.marks.length === label.marks.length
        && question.marks.every(mark => label.marks.includes(mark));
      if (label.kind === "blank") {
        // 纯纸纹被自动确认成标记即误确认；送人工不算自动误确认，但计入复核率。
        if (question.kind === "marked") {
          falseConfirms++;
        }
      } else if (!sameMarks) {
        // 浅笔迹被吃掉：真值有标记，结果没给出同一组标记（复核或判空都算损失）。
        markLosses++;
      }
    }
  }
  return {
    independentPages: new Set(labeled.map(page => page.physicalSource)).size,
    questions,
    falseConfirms,
    markLosses,
    reviews,
    falseConfirmRate: questions ? falseConfirms / questions : 0,
    reviewRate: questions ? reviews / questions : 0,
    markLossRate: questions ? markLosses / questions : 0,
  };
}

/**
 * 独立验证 + 发布方策略门槛。
 * 拟合来源与验证物理页已在入口层隔离；这里只统计独立物理页上的真值表现。
 * 若所有浅笔迹都送人工，markLoss/review 会把该方案挡下，不允许上线。
 */
export function qualifyCalibration(
  layout: Layout,
  bundle: CalibrationBundle,
  validationPages: PairedPage[],
): CalibrationQualification {
  const pages = runCalibratedPages(layout, bundle, validationPages, "sparse");
  const validation = metric(pages, validationPages);
  const blockers: string[] = [];
  for (const group of bundle.groups) {
    if (group.status !== "supported") {
      blockers.push(`group_unsupported:${group.groupId}:${group.status}`);
    }
  }
  if (validation.independentPages < bundle.policy.minIndependentPages) {
    blockers.push("not_enough_independent_pages");
  }
  if (validation.falseConfirmRate > bundle.policy.maxFalseConfirm) {
    blockers.push("false_confirm_exceeded");
  }
  if (validation.reviewRate > bundle.policy.maxReview) {
    blockers.push("review_exceeded");
  }
  if (validation.markLossRate > bundle.policy.maxMarkLoss) {
    blockers.push("mark_loss_exceeded");
  }
  const fit = bundle.groups.map(group => ({
    groupId: group.groupId,
    status: group.status,
    reason: group.reason,
    blankRmse: group.relation?.blankRmse ?? null,
    discrimination: group.relation?.discrimination ?? null,
    pairedSamples: group.relation?.pairedSamples ?? null,
    anchor: bundle.blankAnchors[group.groupId] ?? null,
  }));
  const partial = {
    calibration: bundle.id,
    calibrationDigest: bundle.digest,
    version: CALIBRATION_VERSION,
    layout: bundle.layout,
    shading: bundle.shading,
    policy: bundle.policy,
    fit,
    validation,
    passed: blockers.length === 0,
    blockers,
    pages,
  };
  return { ...partial, certificate: digest(partial) };
}
