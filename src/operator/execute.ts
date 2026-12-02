import { ContractError, choose } from "../contract.js";
import { decide, evidence } from "./decision.js";
import type { QuestionResult } from "./decision.js";
import { geometry } from "./geometry.js";
import type { PageGeometry, Window } from "./geometry.js";
import { integralPool, sparsePool } from "./kernels.js";
import type { WindowPool } from "./kernels.js";
import { checkAlignment } from "./layout.js";
import type { Layout, Page } from "./layout.js";
import { planStripes, stripePool } from "./stripes.js";
import type { StripePlan } from "./stripes.js";

export const KERNELS = ["auto", "sparse", "integral", "striped"] as const;
export type KernelRequest = typeof KERNELS[number];
export type Kernel = Exclude<KernelRequest, "auto">;

export interface Budget {
  scratchBytes: number;
  visits: number;
}

export const DEFAULT_BUDGET: Readonly<Budget> = { scratchBytes: 4 * 1024 * 1024, visits: 4_000_000 };

interface Candidate {
  kernel: Kernel;
  scratchBytes: number;
  reservedVisits: number;
  stripes?: StripePlan;
}

export interface PagePlan extends Candidate {
  page: Page;
  data: PageGeometry;
}

export interface PageResult {
  id: string;
  kernel: Kernel;
  scratchBytes: number;
  reservedVisits: number;
  pixelVisits: number;
  questions: QuestionResult[];
}

export function readKernel(value: unknown): KernelRequest {
  return choose(value === undefined ? "auto" : value, "kernel", KERNELS);
}

function choosePlan(page: Page, data: PageGeometry, request: KernelRequest, budget: Budget): Candidate {
  const available: Candidate[] = [{
    kernel: "sparse",
    scratchBytes: 0,
    reservedVisits: data.sparseVisits,
  }];
  if (request !== "sparse" && data.integralBytes <= budget.scratchBytes) {
    available.push({ kernel: "integral", scratchBytes: data.integralBytes, reservedVisits: data.integralVisits });
  }
  if (request === "auto" || request === "striped") {
    const stripes = planStripes(page.width, page.height, data, budget.scratchBytes);
    if (stripes) {
      available.push({
        kernel: "striped",
        scratchBytes: stripes.bytes,
        reservedVisits: stripes.visits,
        stripes,
      });
    }
  }
  const candidates = available
    .filter(plan => plan.reservedVisits <= budget.visits && (request === "auto" || plan.kernel === request))
    .sort((a, b) => a.reservedVisits - b.reservedVisits || a.scratchBytes - b.scratchBytes);
  if (!candidates.length) {
    throw new ContractError("operator_budget", `页面 ${page.id} 的 ${request} 归约超过批次预算`);
  }
  return candidates[0];
}

export function planPages(
  layout: Layout,
  pages: readonly Page[],
  kernel: KernelRequest,
  budget: Readonly<Budget>,
): PagePlan[] {
  const plans: PagePlan[] = [];
  let availableVisits = budget.visits;
  for (const page of pages) {
    checkAlignment(layout, page);
    const data = geometry(layout, page);
    const selected = choosePlan(page, data, kernel, { ...budget, visits: availableVisits });
    availableVisits -= selected.reservedVisits;
    plans.push({ page, data, ...selected });
  }
  return plans;
}

function pooler(plan: PagePlan): (window: Window) => WindowPool {
  switch (plan.kernel) {
    case "integral":
      return integralPool(plan.page);
    case "striped":
      return stripePool(plan.page, plan.data, plan.stripes!);
    case "sparse":
      return window => sparsePool(plan.page, window);
  }
}

export function runPage(layout: Layout, plan: PagePlan): PageResult {
  const pool = pooler(plan);
  const questions = layout.questions.map((question, index) => {
    const choices = question.choices.map((choice, position) => {
      const window = plan.data.windows[index][position];
      return evidence(choice.id, window, pool(window));
    });
    return decide(question, layout.rule, choices);
  });
  return {
    id: plan.page.id,
    kernel: plan.kernel,
    scratchBytes: plan.scratchBytes,
    reservedVisits: plan.reservedVisits,
    pixelVisits: plan.reservedVisits,
    questions,
  };
}
