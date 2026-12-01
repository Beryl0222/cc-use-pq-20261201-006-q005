import type { Page, Rect } from "./layout.js";
import type { Window } from "./geometry.js";

export interface Pool {
  count: number;
  sum: number;
}

export interface WindowPool {
  core: Pool;
  ring: Pool;
}

export const PROBABILITY_SCALE = 1_000_000_000;

export function probabilityUnits(logit: number): number {
  return Math.round(PROBABILITY_SCALE / (1 + Math.exp(-logit)));
}

function accumulate(page: Page, rect: Rect, pool: Pool): void {
  for (let y = rect.y0; y < rect.y1; y++) {
    const end = y * page.width + rect.x1;
    for (let index = y * page.width + rect.x0; index < end; index++) {
      const logit = page.logits[index];
      if (logit !== null) {
        pool.count++;
        pool.sum += probabilityUnits(logit);
      }
    }
  }
}

export function sparsePool(page: Page, window: Window): WindowPool {
  const core = { count: 0, sum: 0 };
  const ring = { count: 0, sum: 0 };
  accumulate(page, window.core, core);
  for (const part of window.ring) {
    accumulate(page, part, ring);
  }
  return { core, ring };
}

export interface Tables {
  weights: Float64Array;
  counts: Uint32Array;
  stride: number;
}

export function allocateTable(width: number, rows: number): Tables {
  const stride = width + 1;
  const cells = (rows + 1) * stride;
  return {
    weights: new Float64Array(cells),
    counts: new Uint32Array(cells),
    stride,
  };
}

export function populateTable(tables: Tables, page: Page, y0: number, y1: number): void {
  const { stride, weights, counts } = tables;
  // 首列与首行从未被求和循环写入，可以跨条带保持为零。
  let sampleIndex = y0 * page.width;
  for (let y = 1; y <= y1 - y0; y++) {
    let sum = 0;
    let count = 0;
    for (let x = 1; x <= page.width; x++, sampleIndex++) {
      const logit = page.logits[sampleIndex];
      if (logit !== null) {
        sum += probabilityUnits(logit);
        count++;
      }
      const cell = y * stride + x;
      weights[cell] = weights[cell - stride] + sum;
      counts[cell] = counts[cell - stride] + count;
    }
  }
}

export function tableBox(tables: Tables, rect: Rect): Pool {
  const leftTop = rect.y0 * tables.stride + rect.x0;
  const rightTop = rect.y0 * tables.stride + rect.x1;
  const leftBottom = rect.y1 * tables.stride + rect.x0;
  const rightBottom = rect.y1 * tables.stride + rect.x1;
  const { counts, weights } = tables;
  return {
    count: (counts[rightBottom] - counts[leftBottom]) - (counts[rightTop] - counts[leftTop]),
    sum: (weights[rightBottom] - weights[leftBottom]) - (weights[rightTop] - weights[leftTop]),
  };
}

export function integralPool(page: Page): (window: Window) => WindowPool {
  const tables = allocateTable(page.width, page.height);
  populateTable(tables, page, 0, page.height);
  return (window: Window) => {
    const whole = tableBox(tables, window.outer);
    const core = tableBox(tables, window.core);
    return {
      core,
      ring: {
        count: whole.count - core.count,
        sum: whole.sum - core.sum,
      },
    };
  };
}
