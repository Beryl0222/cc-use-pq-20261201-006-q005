import { conflict, digest } from "../contract.js";
import type { Layout } from "../operator/layout.js";
import { executeCalibrationBatch } from "./runner.js";
import type { CalibrationRunHeader, CalibrationRunRequest } from "./runner.js";
import type { CalibrationBundle } from "./bundle.js";

export interface CalibrationReplayPage {
  page: string;
  changedQuestions: string[];
  recordedDigest: string | null;
  replayedDigest: string | null;
}

export interface CalibrationReplayReport {
  run: string;
  inputDigest: string;
  matches: boolean;
  calibrationDigest: string | null;
  sourceDigestMismatch: string[];
  pages: CalibrationReplayPage[];
}

/**
 * 复算双通道批次：
 * - 输入规范化摘要必须与原批次一致（两通道原始张量都在摘要内）；
 * - 必须提供原批次固定的同一个校准摘要，不能用当下最新校准回写旧结论；
 * - 逐页核对两通道来源摘要。
 */
export function replayCalibrationRun(
  prior: CalibrationRunHeader,
  request: CalibrationRunRequest,
  layout: Layout,
  bundle: CalibrationBundle | null,
): CalibrationReplayReport {
  if (digest(request) !== prior.inputDigest) {
    conflict("双通道复算须提供与原批次相同的规范化输入");
  }
  if (prior.calibrationDigest === null || !bundle || bundle.digest !== prior.calibrationDigest) {
    conflict("原批次固定的背景校准与当前可用校准不一致，不得用新校准回写旧结论");
  }
  const rebuilt = executeCalibrationBatch(request, layout, bundle, prior.budget);
  const recorded = new Map(prior.pages.map(item => [item.id, item]));
  const replayed = new Map(rebuilt.pages.map(item => [item.id, item]));
  const sourceDigestMismatch: string[] = [];
  const pages: CalibrationReplayPage[] = [];
  for (const pageId of new Set([...recorded.keys(), ...replayed.keys()])) {
    const old = recorded.get(pageId);
    const current = replayed.get(pageId);
    if (old && current && old.sourceDigest !== current.sourceDigest) {
      sourceDigestMismatch.push(pageId);
    }
    const oldQuestions = new Map(old?.questions.map(item => [item.id, digest(item)]));
    const currentQuestions = new Map(current?.questions.map(item => [item.id, digest(item)]));
    const changedQuestions = [...new Set([...oldQuestions.keys(), ...currentQuestions.keys()])]
      .filter(question => oldQuestions.get(question) !== currentQuestions.get(question));
    pages.push({
      page: pageId,
      changedQuestions,
      recordedDigest: old ? digest(old) : null,
      replayedDigest: current ? digest(current) : null,
    });
  }
  return {
    run: prior.id,
    inputDigest: prior.inputDigest,
    matches: digest(prior) === digest(rebuilt) && sourceDigestMismatch.length === 0,
    calibrationDigest: prior.calibrationDigest,
    sourceDigestMismatch,
    pages,
  };
}
