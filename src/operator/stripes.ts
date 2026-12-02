import type { PageGeometry, Window } from "./geometry.js";
import { allocateTable, populateTable, tableBox } from "./kernels.js";
import type { Pool, Tables, WindowPool } from "./kernels.js";
import type { Page, Rect } from "./layout.js";
export interface StripePlan {
  rows: number;
  visits: number;
  bytes: number;
}

const STRIPE_ROW_LIMIT = 64;

function intersectsRows(rect: Rect): boolean {
  return rect.x0 < rect.x1 && rect.y0 < rect.y1;
}

export function planStripes(
  width: number,
  height: number,
  data: PageGeometry,
  scratch: number,
): StripePlan | null {
  const rowBytes = (width + 1) * 12;
  const rows = Math.min(height, STRIPE_ROW_LIMIT, Math.floor(scratch / rowBytes) - 1);
  if (rows < 1) {
    return null;
  }
  // 使用差分计数估计覆盖条带数，不按每个窗口逐条带生成计划。
  const stripeCount = Math.ceil(height / rows);
  const coverage = new Int32Array(stripeCount + 1);
  let visits = 0;
  for (const question of data.windows) {
    for (const { outer } of question) {
      if (!intersectsRows(outer)) {
        continue;
      }
      const start = Math.floor(outer.y0 / rows);
      const end = Math.ceil(outer.y1 / rows);
      coverage[start]++;
      coverage[end]--;
      visits += (end - start) * 8;
    }
  }
  let active = 0;
  let rowsToPopulate = 0;
  for (let stripe = 0; stripe < stripeCount; stripe++) {
    active += coverage[stripe];
    if (active) {
      rowsToPopulate += Math.min(rows, height - stripe * rows);
    }
  }
  return { rows, visits: visits + rowsToPopulate * width, bytes: (rows + 1) * rowBytes };
}

interface Accumulator {
  window: Window;
  core: Pool;
  outer: Pool;
}

function accumulateSlice(
  total: Pool,
  table: Tables,
  rect: Rect,
  y0: number,
  y1: number,
): void {
  const start = Math.max(rect.y0, y0);
  const stop = Math.min(rect.y1, y1);
  if (start >= stop || rect.x0 >= rect.x1) {
    return;
  }
  const partial = tableBox(table, {
    x0: rect.x0,
    x1: rect.x1,
    y0: start - y0,
    y1: stop - y0,
  });
  total.count += partial.count;
  total.sum += partial.sum;
}

export function stripePool(
  page: Page,
  data: PageGeometry,
  plan: StripePlan,
): (window: Window) => WindowPool {
  const accumulators = new Map<Window, Accumulator>();
  const starts: Accumulator[] = [];
  for (const entry of data.windows.flat()) {
    const acc = {
      window: entry,
      core: { count: 0, sum: 0 },
      outer: { count: 0, sum: 0 },
    };
    accumulators.set(entry, acc);
    if (intersectsRows(entry.outer)) {
      starts.push(acc);
    }
  }
  starts.sort((a, b) => a.window.outer.y0 - b.window.outer.y0);
  const active = new Set<Accumulator>();
  const table = allocateTable(page.width, plan.rows);
  let next = 0;
  for (let y0 = 0; y0 < page.height; y0 += plan.rows) {
    const y1 = Math.min(page.height, y0 + plan.rows);
    while (next < starts.length && starts[next].window.outer.y0 < y1) {
      active.add(starts[next++]);
    }
    if (!active.size) {
      continue;
    }
    populateTable(table, page, y0, y1);
    for (const acc of active) {
      accumulateSlice(acc.outer, table, acc.window.outer, y0, y1);
      accumulateSlice(acc.core, table, acc.window.core, y0, y1);
      if (acc.window.outer.y1 <= y1) {
        active.delete(acc);
      }
    }
  }
  return window => {
    const { core, outer } = accumulators.get(window)!;
    return {
      core,
      ring: { count: outer.count - core.count, sum: outer.sum - core.sum },
    };
  };
}
