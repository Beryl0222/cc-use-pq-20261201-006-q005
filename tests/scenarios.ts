import { readFileSync } from "node:fs";
import { readLayout } from "../src/operator/layout.js";
import type { Layout, LayoutRef, Page } from "../src/operator/layout.js";
import type { Group, Label, Suite } from "../src/release/suite.js";
import { PACKED_CONTENT_TYPE } from "../src/transport/packed.js";

export function layout(revision = 1): Layout {
  const raw = JSON.parse(readFileSync("fixtures/layout.json", "utf8"));
  return readLayout({ ...raw, revision });
}

export function ref(value: Layout): LayoutRef {
  return { id: value.id, revision: value.revision };
}

interface PageOptions {
  dx?: number;
  dy?: number;
  width?: number;
  height?: number;
  background?: number;
  marks?: string[];
  masks?: string[];
}

export function page(l: Layout, pageId: string, options: PageOptions = {}): Page {
  const { dx = 0, dy = 0, width = l.width, height = l.height, background = -6, marks = [], masks = [] } = options;
  const logits = Array<number | null>(width * height).fill(background);
  for (const question of l.questions) {
    for (const choice of question.choices) {
      for (let y = choice.core.y0 + dy; y < choice.core.y1 + dy; y++) {
        for (let x = choice.core.x0 + dx; x < choice.core.x1 + dx; x++) {
          if (x >= 0 && x < width && y >= 0 && y < height) {
            if (masks.includes(choice.id)) {
              logits[y * width + x] = null;
            } else if (marks.includes(choice.id)) {
              logits[y * width + x] = 6;
            }
          }
        }
      }
    }
  }
  return { id: pageId, width, height, dx, dy, logits };
}

export function sampleSet(l: Layout, suiteId: string): Suite {
  const first = l.questions[0].choices[0].id;
  const second = l.questions[0].choices[1].id;
  const [c, d] = l.questions[1].choices.map(choice => choice.id);
  const input: [Group, Page, Label[]][] = [
    ["clean", page(l, "p-clean", { marks: [first, c, d] }), [
      { question: "q1", kind: "marked", marks: [first] },
      { question: "q2", kind: "marked", marks: [c, d] },
    ]],
    ["offset", page(l, "p-offset", { dx: -1, dy: 1, marks: [d] }), [
      { question: "q1", kind: "blank", marks: [] },
      { question: "q2", kind: "marked", marks: [d] },
    ]],
    ["masked", page(l, "p-masked", { masks: [second] }), [
      { question: "q1", kind: "review", marks: [] },
      { question: "q2", kind: "blank", marks: [] },
    ]],
  ];
  return { id: suiteId, layout: ref(l), samples: input.map(([group, page, labels]) => ({ group, page, labels })) };
}

export function packet(input: Record<string, unknown> & { pages: Page[] }): Buffer {
  const { pages, ...form } = input;
  const header = Buffer.from(JSON.stringify({
    ...form,
    pages: pages.map(({ logits: _logits, ...dimensions }) => dimensions),
  }));
  const bytes = Buffer.alloc(8 + header.length + pages.reduce((sum, page) => sum + page.logits.length * 4, 0));
  bytes.write("MHP1");
  bytes.writeUInt32LE(header.length, 4);
  header.copy(bytes, 8);
  let pos = 8 + header.length;
  for (const page of pages) {
    for (const logit of page.logits) {
      if (logit === null) {
        bytes.writeUInt32LE(0x7fc00000, pos);
      } else {
        bytes.writeFloatLE(logit, pos);
      }
      pos += 4;
    }
  }
  return bytes;
}

export async function request(origin: string, path: string, value?: unknown) {
  const options: RequestInit = {};
  if (value !== undefined) {
    options.method = "POST";
    if (Buffer.isBuffer(value)) {
      options.headers = { "content-type": PACKED_CONTENT_TYPE };
      options.body = Uint8Array.from(value);
    } else {
      options.headers = { "content-type": "application/json" };
      options.body = JSON.stringify(value);
    }
  }
  const res = await fetch(origin + "/v1" + path, { ...options, signal: AbortSignal.timeout(5000) });
  return { status: res.status, value: await res.json() };
}
