import { area, expand } from "./layout.js";
import type { Choice, Layout, Page, Rect } from "./layout.js";

export interface Window {
  core: Rect;
  outer: Rect;
  ring: Rect[];
  coreSize: number;
  ringSize: number;
}

export interface PageGeometry {
  windows: Window[][];
  sparseVisits: number;
  integralVisits: number;
  integralBytes: number;
}

function clipped(rect: Rect, page: Page): Rect {
  function bound(value: number, offset: number, limit: number): number {
    return Math.max(0, Math.min(limit, value + offset));
  }
  return {
    x0: bound(rect.x0, page.dx, page.width),
    x1: bound(rect.x1, page.dx, page.width),
    y0: bound(rect.y0, page.dy, page.height),
    y1: bound(rect.y1, page.dy, page.height),
  };
}

function bandParts(core: Rect, outer: Rect): Rect[] {
  return [
    { x0: outer.x0, x1: outer.x1, y0: outer.y0, y1: core.y0 },
    { x0: outer.x0, x1: outer.x1, y0: core.y1, y1: outer.y1 },
    { x0: outer.x0, x1: core.x0, y0: core.y0, y1: core.y1 },
    { x0: core.x1, x1: outer.x1, y0: core.y0, y1: core.y1 },
  ];
}

function windowFor(choice: Choice, page: Page): Window {
  const outer = expand(choice.core, choice.border);
  const coreSize = area(choice.core);
  return {
    core: clipped(choice.core, page),
    outer: clipped(outer, page),
    ring: bandParts(choice.core, outer)
      .map(part => clipped(part, page))
      .filter(part => area(part) > 0),
    coreSize,
    ringSize: area(outer) - coreSize,
  };
}

export function geometry(layout: Layout, page: Page): PageGeometry {
  const windows = layout.questions.map(question => question.choices.map(choice => windowFor(choice, page)));
  const flat = windows.flat();
  return {
    windows,
    sparseVisits: flat.reduce((sum, window) => sum + area(window.outer), 0),
    integralVisits: page.width * page.height + flat.length * 8,
    integralBytes: (page.width + 1) * (page.height + 1) * 12,
  };
}
