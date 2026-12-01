import { conflict, digest, missing, object, integer, reject } from "../contract.js";
import type { Budget, KernelRequest } from "../operator/execute.js";
import { layoutKey, readRef } from "../operator/layout.js";
import type { Layout, LayoutRef } from "../operator/layout.js";
import { OPERATOR_VERSION, QUALIFICATION_VERSION } from "./verify.js";
import type { Qualification } from "./verify.js";

export interface Release {
  layout: LayoutRef;
  generation: number;
  certificate: string;
  kernel: KernelRequest;
  operatorVersion: string;
  budget: Budget;
}

export interface Activation {
  layout: LayoutRef;
  generation: number;
  certificate: string;
}

export function readCertificate(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    reject("certificate 应为 64 位十六进制摘要");
  }
  return value;
}

export function readActivation(value: unknown): Activation {
  const row = object(value, "activation", ["layout", "generation", "certificate"]);
  return {
    layout: readRef(row.layout),
    generation: integer(row.generation, "generation", 0, Number.MAX_SAFE_INTEGER - 1),
    certificate: readCertificate(row.certificate),
  };
}

export function getLayout(layouts: ReadonlyMap<string, Layout>, ref: LayoutRef): Layout {
  const result = layouts.get(layoutKey(ref));
  if (!result) {
    missing("未登记该版式修订");
  }
  return result;
}

export function activate(
  current: Release | undefined,
  input: Activation,
  report: Qualification | undefined,
  budget: Readonly<Budget>,
): Release {
  if ((current?.generation ?? 0) !== input.generation) {
    conflict("当前发布代已变化，请重新查询再提交");
  }
  if (!report || !report.passed || report.certificate !== input.certificate
      || layoutKey(report.layout) !== layoutKey(input.layout)) {
    conflict("该版式修订缺少匹配的通过证明");
  }
  if (report.operatorVersion !== OPERATOR_VERSION || report.ruleVersion !== QUALIFICATION_VERSION
      || digest(report.budget) !== digest(budget)) {
    conflict("执行环境或准入规则变化，需要重新校验");
  }
  return {
    layout: input.layout,
    generation: input.generation + 1,
    certificate: input.certificate,
    kernel: report.kernel,
    operatorVersion: report.operatorVersion,
    budget: { ...budget },
  };
}

export function releaseUsable(release: Release, budget: Readonly<Budget>): void {
  if (release.operatorVersion !== OPERATOR_VERSION || digest(release.budget) !== digest(budget)) {
    conflict("已发布版本的执行条件与当前服务不一致");
  }
}
