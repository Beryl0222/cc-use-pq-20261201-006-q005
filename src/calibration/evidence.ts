import { roundScore } from "../operator/decision.js";
import type { ChoiceEvidence, QuestionResult, ReviewReason } from "../operator/decision.js";
import type { Question, Rule } from "../operator/layout.js";
import type { Window } from "../operator/geometry.js";
import type { PairedWindowPool, UnsupportedReason } from "./kernels.js";

/** 校准特有的复核原因；与旧四条原因并存。 */
export type CalibrationReviewReason =
  | ReviewReason
  | "unpaired_pixel"
  | "channel_missing"
  | "control_insufficient"
  | "calibration_unsupported"
  | "exposure_outside";

export interface CalibratedChoiceEvidence {
  id: string;
  /** 旧单通道口径证据，继续保留作为旧版式覆盖分母与校正前对照。 */
  legacy: ChoiceEvidence;
  /** 校正前主通道在成对像素上的均值（标称灰阶）。 */
  rawMainMean: number | null;
  /** 对照通道在成对像素上的均值（标称灰阶）。 */
  controlMean: number | null;
  /** 被抵消的纸面贡献均值。 */
  paperMean: number | null;
  /** 残差均值：主通道成对均值减纸面贡献，不经过整环减法。 */
  residualMean: number | null;
  /** 残差相对空白锚点的判读分（保留标记余量后截断到 0）。 */
  calibratedScore: number | null;
  pairedValid: number;
  pairedSize: number;
  missingPair: number;
  pairCoverage: number | null;
  unsupportedReason: UnsupportedReason | null;
}

export interface CalibratedQuestionResult {
  id: string;
  kind: QuestionResult["kind"];
  reasons: CalibrationReviewReason[];
  marks: string[];
  choices: CalibratedChoiceEvidence[];
}

export function calibratedEvidence(
  choiceId: string,
  window: Window,
  pool: PairedWindowPool,
  blankAnchor: number | null,
  margin: number,
  unsupportedReason: UnsupportedReason | null,
): CalibratedChoiceEvidence {
  const legacy: ChoiceEvidence = {
    id: choiceId,
    coreValid: pool.core.count,
    coreSize: window.coreSize,
    ringValid: pool.ring.count,
    ringSize: window.ringSize,
    coreMean: pool.core.count ? pool.core.sum / pool.core.count / 1_000_000_000 : null,
    ringMean: pool.ring.count ? pool.ring.sum / pool.ring.count / 1_000_000_000 : null,
    score: pool.core.count && pool.ring.count
      ? roundScore(Math.max(0, pool.core.sum / pool.core.count / 1_000_000_000
        - pool.ring.sum / pool.ring.count / 1_000_000_000))
      : null,
  };
  const pairedSize = window.coreSize + window.ringSize;
  const paired = pool.paired;
  // 不同 CPU 路径的求和顺序不同，统一在 12 位小数上归约，保证换路径结论与证据一致。
  const stable = (value: number) => Math.round(value * 1e12) / 1e12;
  const rawMainMean = paired.pairedValid ? stable(paired.rawMainSum / paired.pairedValid) : null;
  const controlMean = paired.pairedValid ? stable(paired.rawControlSum / paired.pairedValid) : null;
  const paperMean = paired.pairedValid ? stable(paired.paperSum / paired.pairedValid) : null;
  const residualMean = paired.pairedValid ? stable(paired.residualSum / paired.pairedValid) : null;
  // 空白锚点来自成对空白分布；浅笔迹残差必须高出锚点与保留余量才确认标记。
  const calibratedScore = residualMean !== null && blankAnchor !== null
    ? roundScore(Math.max(0, residualMean - blankAnchor - margin))
    : null;
  return {
    id: choiceId,
    legacy,
    rawMainMean,
    controlMean,
    paperMean,
    residualMean,
    calibratedScore,
    pairedValid: paired.pairedValid,
    pairedSize,
    missingPair: paired.missingPair,
    pairCoverage: pairedSize ? paired.pairedValid / pairedSize : null,
    unsupportedReason,
  };
}

/**
 * 校准判读：
 * - 旧覆盖分母不足仍报 coverage；
 * - 成对覆盖不足报 unpaired_pixel（旧单通道覆盖再充分也不能假装背景已校正）；
 * - 校准不支持的四种纸面条件各自报专属原因；
 * - 残差分落在阈值区间内报 uncertain，沿用旧规则的阈值口径。
 */
export function decideCalibrated(
  question: Question,
  rule: Rule,
  choices: CalibratedChoiceEvidence[],
  minPairCoverage: number,
): CalibratedQuestionResult {
  const reasons = new Set<CalibrationReviewReason>();
  const marked: CalibratedChoiceEvidence[] = [];
  for (const choice of choices) {
    if (choice.unsupportedReason) {
      reasons.add(choice.unsupportedReason);
      continue;
    }
    if (choice.legacy.coreValid / choice.legacy.coreSize < rule.minCoverage
        || choice.legacy.ringValid / choice.legacy.ringSize < rule.minCoverage) {
      reasons.add("coverage");
      continue;
    }
    if (choice.pairCoverage === null || choice.pairCoverage < minPairCoverage) {
      reasons.add("unpaired_pixel");
      continue;
    }
    const score = choice.calibratedScore;
    if (score === null) {
      reasons.add("unpaired_pixel");
    } else if (score >= rule.markAbove) {
      marked.push(choice);
    } else if (score > rule.clearBelow) {
      reasons.add("uncertain");
    }
  }
  if (marked.length > question.maxMarks) {
    reasons.add("too_many_marks");
  }
  if (question.maxMarks === 1 && marked.length === 1) {
    const best = marked[0];
    const nearest = Math.max(0, ...choices.filter(choice => choice !== best).map(choice => choice.calibratedScore ?? 0));
    if (roundScore(best.calibratedScore! - nearest) < rule.singleMargin) {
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
