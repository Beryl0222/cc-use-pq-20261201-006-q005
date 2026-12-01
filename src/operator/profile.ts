import { ContractError, digest } from "../contract.js";
import { planPages, runPage } from "./execute.js";
import type { Budget, KernelRequest, PageResult } from "./execute.js";
import type { Layout, Page } from "./layout.js";

interface PageCost {
  page: string;
  selected: PageResult["kernel"];
  workUnits: number;
  scratchBytes: number;
}

interface ProfileRow {
  requested: KernelRequest;
  available: boolean;
  reason: string | null;
  totalWorkUnits: number | null;
  peakScratchBytes: number | null;
  differingPages: string[] | null;
  pages: PageCost[];
}

export interface Profile {
  layout: { id: string; revision: number; fingerprint: string };
  budget: Budget;
  referenceAvailable: boolean;
  rows: ProfileRow[];
}

function experiment(
  layout: Layout,
  pages: Page[],
  kernel: KernelRequest,
  budget: Readonly<Budget>,
): { row: ProfileRow; fingerprints: Map<string, string> } {
  const fingerprints = new Map<string, string>();
  try {
    const plans = planPages(layout, pages, kernel, budget);
    const costs: PageCost[] = [];
    let totalWorkUnits = 0;
    let peakScratchBytes = 0;
    for (const plan of plans) {
      const output = runPage(layout, plan);
      totalWorkUnits += output.pixelVisits;
      peakScratchBytes = Math.max(peakScratchBytes, output.scratchBytes);
      costs.push({
        page: output.id,
        selected: output.kernel,
        workUnits: output.pixelVisits,
        scratchBytes: output.scratchBytes,
      });
      fingerprints.set(output.id, digest(output.questions));
    }
    return {
      row: {
        requested: kernel,
        available: true,
        reason: null,
        totalWorkUnits,
        peakScratchBytes,
        differingPages: null,
        pages: costs,
      },
      fingerprints,
    };
  } catch (error) {
    if (!(error instanceof ContractError) || error.code !== "operator_budget") {
      throw error;
    }
    return {
      row: {
        requested: kernel,
        available: false,
        reason: error.message,
        totalWorkUnits: null,
        peakScratchBytes: null,
        differingPages: null,
        pages: [],
      },
      fingerprints,
    };
  }
}

export function profile(
  layout: Layout,
  pages: Page[],
  budget: Readonly<Budget>,
): Profile {
  const reference = experiment(layout, pages, "sparse", budget);
  const variants = [
    reference,
    experiment(layout, pages, "integral", budget),
    experiment(layout, pages, "striped", budget),
    experiment(layout, pages, "auto", budget),
  ];
  for (const variant of variants) {
    if (variant.row.available && reference.row.available) {
      variant.row.differingPages = [...variant.fingerprints]
        .filter(([page, fingerprint]) => reference.fingerprints.get(page) !== fingerprint)
        .map(([page]) => page);
    }
  }
  return {
    layout: { id: layout.id, revision: layout.revision, fingerprint: digest(layout) },
    budget: { ...budget },
    referenceAvailable: reference.row.available,
    rows: variants.map(variant => variant.row),
  };
}
