import { digest, id, integer, list, object, real, reject, unique } from "../contract.js";
import { MAX_PIXELS, readRef } from "../operator/layout.js";
import type { LayoutRef, Rect } from "../operator/layout.js";

export type ChannelName = "main" | "control";

export const MAX_BLOCKS = 16;
export const MAX_BLANK_GROUPS = 64;
export const MAX_BLANK_RECTS = 32;
export const MAX_CALIBRATION_PIXELS = 524_288;

/** 扫描端实测的灰阶控制块：同一标称灰阶在主/对照通道各有一个实测值。 */
export interface ControlBlock {
  id: string;
  level: number;
  main: number;
  control: number;
}

/** 同一种底纹下相邻空白区域归成的组；组内共享同一响应关系。 */
export interface BlankGroup {
  id: string;
  shading: string;
  rects: Rect[];
  questions: string[];
}

export type CalibrationLabelKind = "blank" | "marked";

export interface CalibrationLabel {
  question: string;
  kind: CalibrationLabelKind;
  marks: string[];
}

/**
 * 带对照通道的一页。
 * main/control 长度均为 width*height，null 表示该通道在该像素缺测；两通道缺测不一定同步。
 * physicalSource 标识物理页；同一张纸的不同采集（不同曝光配对扫描）共享该标识。
 * captureId 区分同一物理页的不同采集，二者必须联合唯一。
 */
export interface PairedPage {
  id: string;
  width: number;
  height: number;
  dx: number;
  dy: number;
  shading: string;
  physicalSource: string;
  captureId: string;
  main: (number | null)[];
  control: (number | null)[];
  blocks: ControlBlock[];
  groups: BlankGroup[];
  labels: CalibrationLabel[];
}

export interface CalibrationMaterial {
  fit: PairedPage[];
  validation: PairedPage[];
}

/** 发布方可配置的可接受误确认、人工复核与吃标记比例。 */
export interface CalibrationPolicy {
  maxFalseConfirm: number;
  maxReview: number;
  maxMarkLoss: number;
  minIndependentPages: number;
  minMargin: number;
  maxBlankRmse: number;
  minDiscrimination: number;
  minPairCoverage: number;
}

export interface CalibrationRequest {
  id: string;
  layout: LayoutRef;
  shading: string;
  policy: CalibrationPolicy;
  material: CalibrationMaterial;
}

export function channelEvidenceKey(page: PairedPage): string {
  // 两通道原始来源分别留痕，复算须能核对原始张量。
  return digest({
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
    shading: page.shading,
    physicalSource: page.physicalSource,
    captureId: page.captureId,
    main: page.main,
    control: page.control,
    blocks: page.blocks,
  });
}

function readChannel(value: unknown, path: string, size: number): (number | null)[] {
  return list(value, path, size, size).map((sample, index) => (
    sample === null ? null : Math.fround(real(sample, `${path}[${index}]`, -32, 32))
  ));
}

function readBlocks(value: unknown, path: string): ControlBlock[] {
  const blocks = list(value, path, 2, MAX_BLOCKS).map((item, index) => {
    const field = `${path}[${index}]`;
    const row = object(item, field, ["id", "level", "main", "control"]);
    return {
      id: id(row.id, field + ".id"),
      level: integer(row.level, field + ".level", -32, 32),
      main: real(row.main, field + ".main", -32, 32),
      control: real(row.control, field + ".control", -32, 32),
    };
  });
  unique(blocks, block => block.id, path);
  const levels = new Set(blocks.map(block => block.level));
  if (levels.size !== blocks.length) {
    reject(`${path} 的标称灰阶不能重复`);
  }
  return blocks;
}

function readRects(value: unknown, path: string, width: number, height: number): Rect[] {
  return list(value, path, 1, MAX_BLANK_RECTS).map((item, index) => {
    const field = `${path}[${index}]`;
    const row = object(item, field, ["x0", "y0", "x1", "y1"]);
    const x0 = integer(row.x0, field + ".x0", 0, width - 1);
    const y0 = integer(row.y0, field + ".y0", 0, height - 1);
    return {
      x0,
      y0,
      x1: integer(row.x1, field + ".x1", x0 + 1, width),
      y1: integer(row.y1, field + ".y1", y0 + 1, height),
    };
  });
}

function readGroups(value: unknown, path: string, width: number, height: number): BlankGroup[] {
  const groups = list(value, path, 1, MAX_BLANK_GROUPS).map((item, index) => {
    const field = `${path}[${index}]`;
    const row = object(item, field, ["id", "shading", "rects", "questions"]);
    const questions = list(row.questions, field + ".questions", 1, 64)
      .map((question, position) => id(question, `${field}.questions[${position}]`));
    unique(questions, question => question, field + ".questions");
    return {
      id: id(row.id, field + ".id"),
      shading: id(row.shading, field + ".shading"),
      rects: readRects(row.rects, field + ".rects", width, height),
      questions,
    };
  });
  unique(groups, group => group.id, path);
  return groups;
}

function readLabels(value: unknown, path: string): CalibrationLabel[] {
  const labels = list(value, path, 1, 64).map((item, index): CalibrationLabel => {
    const field = `${path}[${index}]`;
    const row = object(item, field, ["question", "kind", "marks"]);
    const kind = row.kind === "blank" || row.kind === "marked" ? row.kind
      : reject(`${field}.kind 应为 blank 或 marked`);
    const marks = list(row.marks, field + ".marks", kind === "marked" ? 1 : 0, kind === "marked" ? 16 : 0)
      .map((mark, position) => id(mark, `${field}.marks[${position}]`));
    unique(marks, mark => mark, field + ".marks");
    return { question: id(row.question, field + ".question"), kind, marks: marks.sort() };
  });
  unique(labels, label => label.question, path);
  labels.sort((a, b) => (a.question < b.question ? -1 : a.question > b.question ? 1 : 0));
  return labels;
}

export function readPairedPage(value: unknown, path: string, requireLabels: boolean): PairedPage {
  const row = object(value, path, [
    "id", "width", "height", "dx", "dy", "shading", "physicalSource", "captureId",
    "main", "control", "blocks", "groups", "labels",
  ]);
  const width = integer(row.width, path + ".width", 1, 1024);
  const height = integer(row.height, path + ".height", 1, 1024);
  const size = width * height;
  if (size > MAX_PIXELS) {
    reject(`${path} 像素数超过上限`);
  }
  const main = readChannel(row.main, path + ".main", size);
  const control = readChannel(row.control, path + ".control", size);
  const labels = row.labels === undefined || (Array.isArray(row.labels) && row.labels.length === 0)
    ? (requireLabels ? reject(`${path}.labels 为必填人工标注`) : [])
    : readLabels(row.labels, path + ".labels");
  return {
    id: id(row.id, path + ".id"),
    width,
    height,
    dx: integer(row.dx, path + ".dx", -32, 32),
    dy: integer(row.dy, path + ".dy", -32, 32),
    shading: id(row.shading, path + ".shading"),
    physicalSource: id(row.physicalSource, path + ".physicalSource"),
    captureId: id(row.captureId, path + ".captureId"),
    main,
    control,
    blocks: readBlocks(row.blocks, path + ".blocks"),
    groups: readGroups(row.groups, path + ".groups", width, height),
    labels,
  };
}

export function readPolicy(value: unknown): CalibrationPolicy {
  const row = object(value, "policy", [
    "maxFalseConfirm", "maxReview", "maxMarkLoss", "minIndependentPages",
    "minMargin", "maxBlankRmse", "minDiscrimination", "minPairCoverage",
  ]);
  const policy = {
    maxFalseConfirm: real(row.maxFalseConfirm, "policy.maxFalseConfirm", 0, 1),
    maxReview: real(row.maxReview, "policy.maxReview", 0, 1),
    maxMarkLoss: real(row.maxMarkLoss, "policy.maxMarkLoss", 0, 1),
    minIndependentPages: integer(row.minIndependentPages, "policy.minIndependentPages", 1, 32),
    minMargin: real(row.minMargin, "policy.minMargin", 0, 1),
    maxBlankRmse: real(row.maxBlankRmse, "policy.maxBlankRmse", 0, 32),
    minDiscrimination: real(row.minDiscrimination, "policy.minDiscrimination", 0, 1),
    minPairCoverage: real(row.minPairCoverage, "policy.minPairCoverage", 0.05, 1),
  };
  // 即使误确认很少，也不能把所有浅笔迹都送人工：复核率上限必须是真约束。
  if (policy.maxReview >= 1) {
    reject("policy.maxReview 必须小于 1，不能把全部题目送人工复核");
  }
  return policy;
}

export function readCalibrationRequest(value: unknown): CalibrationRequest {
  const row = object(value, "calibration", ["id", "layout", "shading", "policy", "material"]);
  let pixels = 0;
  const readSet = (raw: unknown, path: string, requireLabels: boolean): PairedPage[] => {
    const pages = list(raw, path, 1, 32).map((item, index) => {
      const page = readPairedPage(item, `${path}[${index}]`, requireLabels);
      pixels += page.width * page.height;
      if (pixels > MAX_CALIBRATION_PIXELS) {
        reject("标定资料张量总量超过上限");
      }
      return page;
    });
    unique(pages, page => page.id, path);
    unique(pages, page => channelEvidenceKey(page), `${path} 的采集证据`);
    return pages;
  };
  const materialRow = object(row.material, "calibration.material", ["fit", "validation"]);
  const fit = readSet(materialRow.fit, "material.fit", true);
  const validation = readSet(materialRow.validation, "material.validation", true);
  const shading = id(row.shading, "calibration.shading");
  for (const page of [...fit, ...validation]) {
    if (page.shading !== shading) {
      reject(`标定页 ${page.id} 的底纹与校准目标 ${shading} 不一致`);
    }
  }
  // 用于拟合的纸面来源或同一张纸的另一采集不得当成独立验证。
  const fitSources = new Set(fit.map(page => page.physicalSource));
  for (const page of validation) {
    if (fitSources.has(page.physicalSource)) {
      reject(`验证页 ${page.id} 与拟合资料共享物理页 ${page.physicalSource}，不是独立验证`);
    }
  }
  const validationSources = new Set(validation.map(page => page.physicalSource));
  if (validationSources.size !== validation.length) {
    reject("验证资料内同一物理页的多次采集不能算作独立物理页");
  }
  return {
    id: id(row.id, "calibration.id"),
    layout: readRef(row.layout),
    shading,
    policy: readPolicy(row.policy),
    material: { fit, validation },
  };
}
