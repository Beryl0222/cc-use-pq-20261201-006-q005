import { ContractError, integer, list, object, reject } from "../contract.js";
import { MAX_BATCH_PIXELS, MAX_PIXELS } from "../operator/layout.js";

const MAGIC = Buffer.from("MHP1", "ascii");
const PREFIX_BYTES = 8;
const HEADER_LIMIT = 32 * 1024;
const MASK_BITS = 0x7fc00000;

export const PACKED_CONTENT_TYPE = "application/vnd.mark-heatmap.batch";

export function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new ContractError("invalid_json", "请求须为有效的 UTF-8 JSON", 400);
  }
}

interface Descriptor {
  id: unknown;
  width: number;
  height: number;
  dx: unknown;
  dy: unknown;
}

interface Envelope {
  id: unknown;
  layout: unknown;
  mode: unknown;
  generation: unknown;
  kernel: unknown;
  pages: Descriptor[];
}

function envelope(header: Uint8Array): Envelope {
  const row = object(decodeJson(header), "packed header", [
    "id", "layout", "mode", "generation", "kernel", "pages",
  ]);
  let pixels = 0;
  const pages = list(row.pages, "pages", 1, 32).map((entry, index) => {
    const path = `pages[${index}]`;
    const page = object(entry, path, ["id", "width", "height", "dx", "dy"]);
    const width = integer(page.width, path + ".width", 1, 1024);
    const height = integer(page.height, path + ".height", 1, 1024);
    const area = width * height;
    pixels += area;
    if (area > MAX_PIXELS || pixels > MAX_BATCH_PIXELS) {
      reject("二进制批次张量超过像素上限");
    }
    return { id: page.id, width, height, dx: page.dx, dy: page.dy };
  });
  return {
    id: row.id,
    layout: row.layout,
    mode: row.mode,
    generation: row.generation,
    kernel: row.kernel,
    pages,
  };
}

function malformed(message: string): never {
  throw new ContractError("invalid_packet", message, 400);
}

export function decodePacked(bytes: Buffer): unknown {
  if (bytes.length < PREFIX_BYTES || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    malformed("二进制批次缺少 MHP1 标识");
  }
  const headerLength = bytes.readUInt32LE(4);
  const start = PREFIX_BYTES + headerLength;
  if (!headerLength || headerLength > HEADER_LIMIT || start > bytes.length) {
    malformed("二进制批次头长度无效");
  }
  const { pages, ...batch } = envelope(bytes.subarray(PREFIX_BYTES, start));
  const expectedLength = pages.reduce((sum, page) => sum + page.width * page.height * 4, start);
  if (expectedLength !== bytes.length) {
    malformed("二进制批次的张量长度与头部不符");
  }

  let position = start;
  return {
    ...batch,
    pages: pages.map(page => {
      const logits: (number | null)[] = [];
      for (let pixel = 0; pixel < page.width * page.height; pixel++, position += 4) {
        if (bytes.readUInt32LE(position) === MASK_BITS) {
          logits.push(null);
        } else {
          const logit = bytes.readFloatLE(position);
          if (!Number.isFinite(logit) || Math.abs(logit) > 32) {
            reject("二进制张量只接受有限 logit 或约定的掩码");
          }
          logits.push(logit);
        }
      }
      return { ...page, logits };
    }),
  };
}
