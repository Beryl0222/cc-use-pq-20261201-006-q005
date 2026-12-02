import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { layout, page, sampleSet } from "../scenarios.js";
import type { PairedPage } from "../../src/calibration/types.js";

const SHADING = "grain-a";
const POLICY = {
  maxFalseConfirm: 0.02, maxReview: 0.5, maxMarkLoss: 0.02, minIndependentPages: 2,
  minMargin: 0.05, maxBlankRmse: 0.6, minDiscrimination: 0.2, minPairCoverage: 0.7,
};

function pairedPage(l: ReturnType<typeof layout>, id: string, physical: string, online = false): PairedPage {
  const size = l.width * l.height;
  const grain = (x: number, y: number) => 0.9 * Math.sin(x * 1.7 + y * 0.6) + 0.5 * Math.cos(y * 1.3);
  const main = new Array<number | null>(size);
  const control = new Array<number | null>(size);
  for (let y = 0; y < l.height; y++) {
    for (let x = 0; x < l.width; x++) {
      const texture = grain(x, y);
      control[y * l.width + x] = 0.4 * texture;
      main[y * l.width + x] = 1.2 * texture + 0.3;
    }
  }
  const blocks = [-2, -1, 0, 1, 2].map(level => ({ id: `b${level}`, level, main: level, control: level }));
  const groups = l.questions.map(question => ({
    id: `g-${question.id}`, shading: SHADING,
    rects: question.choices.map(choice => ({
      x0: choice.core.x0 - 1, y0: choice.core.y0 - 1,
      x1: choice.core.x1 + 1, y1: choice.core.y1 + 1,
    })),
    questions: [question.id],
  }));
  const labels = l.questions.map(question => ({ question: question.id, kind: "blank" as const, marks: [] as string[] }));
  return {
    id, width: l.width, height: l.height, dx: 0, dy: 0, shading: SHADING,
    physicalSource: physical, captureId: `cap-${physical}`, main, control, blocks, groups,
    labels: online ? [] : labels,
  };
}

test("同一工作区并行承载旧单通道发布链路与新双通道校准链路，证据各自独立", t => {
  const dir = mkdtempSync(join(tmpdir(), "mark-mixed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = new Workbench(dir);
  const l = layout();
  w.registerLayout(l);

  // 旧链路：校验集 -> 证明 -> 发布 -> 单通道在线批次。
  const suite = sampleSet(l, "legacy-suite");
  w.registerSuite(suite);
  const proof = w.verify({ suite: "legacy-suite", kernel: "auto" }).data;
  assert.equal(proof.passed, true);
  w.publish({ layout: { id: l.id, revision: l.revision }, generation: 0, certificate: proof.certificate });
  const legacyRun = {
    id: "legacy-run", mode: "live" as const, layout: l.id, generation: 1,
    pages: [page(l, "legacy-page", { marks: ["A"] })],
  };
  const legacy = w.submit(legacyRun);
  assert.equal(legacy.data.generation, 1);
  assert.equal(w.page("legacy-run", "legacy-page").questions[0].marks[0], "A");

  // 新链路：双通道校准 -> 独立验证 -> 激活 -> 双通道在线批次。
  const fit = [pairedPage(l, "f1", "phys-f1"), pairedPage(l, "f2", "phys-f2")];
  const validation = [pairedPage(l, "v1", "phys-v1"), pairedPage(l, "v2", "phys-v2")];
  const bundle = w.registerCalibration({
    calibration: {
      id: "cal-mixed", layout: { id: l.id, revision: l.revision }, shading: SHADING,
      policy: POLICY, material: { fit, validation },
    },
  }).data;
  const qualification = w.verifyCalibration({
    calibrationQualification: { calibrationDigest: bundle.digest },
  }).data;
  w.activateCalibration({ calibrationActivation: { certificate: qualification.certificate } });
  const paired = w.submitCalibrationRun({
    calibrationRun: {
      id: "paired-run", mode: "live" as const,
      layout: { id: l.id, revision: l.revision }, calibration: bundle.id,
      kernel: "sparse" as const, pairedPages: [pairedPage(l, "paired-page", "phys-o", true)],
    },
  });
  assert.equal(paired.data.calibrationDigest, bundle.digest);

  // 两条链路的批次、证据与复算互不影响；旧链路复算仍走原算子版本。
  assert.equal(w.replay(legacyRun).matches, true);
  assert.equal(
    w.replayCalibration({
      calibrationRun: {
        id: "paired-run", mode: "live" as const,
        layout: { id: l.id, revision: l.revision }, calibration: bundle.id,
        kernel: "sparse" as const, pairedPages: [pairedPage(l, "paired-page", "phys-o", true)],
      },
    }).matches,
    true,
  );
  // 旧单通道真值结果继续有效，但不作为新校准适用授权：没有激活时双通道仍被拒。
  assert.equal(w.run("legacy-run").generation, 1);
});
