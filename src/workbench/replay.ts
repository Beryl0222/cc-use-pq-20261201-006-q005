import { ContractError, conflict, digest } from "../contract.js";
import { executeBatch } from "./batch.js";
import type { Run, RunRequest } from "./batch.js";
import type { Budget } from "../operator/execute.js";
import type { Layout } from "../operator/layout.js";
import { OPERATOR_VERSION } from "../release/verify.js";

export interface PageComparison {
  page: string;
  changedQuestions: string[];
  changedExecution: boolean;
  recordedDigest: string | null;
  replayedDigest: string | null;
}

export interface ReplayReport {
  run: string;
  inputDigest: string;
  generation: number | null;
  operatorVersion: string;
  matches: boolean;
  pages: PageComparison[];
}

export function replayRun(
  prior: Run,
  request: RunRequest,
  layout: Layout,
  budget: Readonly<Budget>,
): ReplayReport {
  if (digest(request) !== prior.inputDigest) {
    conflict("复算须提供与原批次相同的规范化输入");
  }
  if (prior.operatorVersion !== OPERATOR_VERSION || digest(layout) !== prior.layoutDigest) {
    conflict("原算子版本或版式指纹不适用于当前复算");
  }
  if (prior.visits > budget.visits || prior.scratchPeakBytes > budget.scratchBytes) {
    throw new ContractError("operator_budget", "原批次的复算成本超过当前服务预算");
  }
  const pins = prior.generation === null ? null : {
    generation: prior.generation,
    certificate: prior.certificate!,
  };
  const rebuilt = executeBatch(request, layout, prior.kernel, pins, prior.budget);
  const recorded = new Map(prior.pages.map(item => [item.id, item]));
  const replayed = new Map(rebuilt.pages.map(item => [item.id, item]));
  const pages = Array.from(new Set([...recorded.keys(), ...replayed.keys()]), page => {
    const old = recorded.get(page);
    const current = replayed.get(page);
    const formerQuestions = new Map(old?.questions.map(item => [item.id, digest(item)]));
    const currentQuestions = new Map(current?.questions.map(item => [item.id, digest(item)]));
    const changedQuestions = [...new Set([...formerQuestions.keys(), ...currentQuestions.keys()])]
      .filter(question => formerQuestions.get(question) !== currentQuestions.get(question));
    return {
      page,
      changedQuestions,
      changedExecution: old?.kernel !== current?.kernel || old?.scratchBytes !== current?.scratchBytes
        || old?.pixelVisits !== current?.pixelVisits,
      recordedDigest: old ? digest(old) : null,
      replayedDigest: current ? digest(current) : null,
    };
  });
  return {
    run: prior.id,
    inputDigest: prior.inputDigest,
    generation: prior.generation,
    operatorVersion: prior.operatorVersion,
    matches: digest(prior) === digest(rebuilt),
    pages,
  };
}
