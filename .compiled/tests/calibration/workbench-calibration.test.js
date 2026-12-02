import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { layout } from "../scenarios.js";
import { readCalibrationRequest } from "../../src/calibration/types.js";
const SHADING = "grain-a";
const POLICY = {
    maxFalseConfirm: 0.02,
    maxReview: 0.5,
    maxMarkLoss: 0.02,
    minIndependentPages: 2,
    minMargin: 0.05,
    maxBlankRmse: 0.6,
    minDiscrimination: 0.2,
    minPairCoverage: 0.7,
};
function pairedPage(l, id, physical, capture, markedChoices = [], online = false) {
    const size = l.width * l.height;
    const grain = (x, y) => 0.9 * Math.sin(x * 1.7 + y * 0.6) + 0.5 * Math.cos(y * 1.3);
    const markedPixels = new Set();
    for (const choice of l.questions.flatMap(q => q.choices)) {
        if (markedChoices.includes(choice.id)) {
            for (let y = choice.core.y0; y < choice.core.y1; y++) {
                for (let x = choice.core.x0; x < choice.core.x1; x++) {
                    markedPixels.add(y * l.width + x);
                }
            }
        }
    }
    const main = new Array(size);
    const control = new Array(size);
    for (let y = 0; y < l.height; y++) {
        for (let x = 0; x < l.width; x++) {
            const index = y * l.width + x;
            const texture = grain(x, y);
            control[index] = 0.4 * texture;
            main[index] = 1.2 * texture + 0.3 + (markedPixels.has(index) ? 5.0 : 0);
        }
    }
    const blocks = [-2, -1, 0, 1, 2].map(level => ({
        id: `b${level}`, level, main: level, control: level,
    }));
    const groups = l.questions.map(question => ({
        id: `g-${question.id}`,
        shading: SHADING,
        rects: question.choices.map(choice => ({
            x0: choice.core.x0 - 1, y0: choice.core.y0 - 1,
            x1: choice.core.x1 + 1, y1: choice.core.y1 + 1,
        })),
        questions: [question.id],
    }));
    const labels = l.questions.map(question => {
        const marks = question.choices.map(c => c.id).filter(c => markedChoices.includes(c));
        return { question: question.id, kind: (marks.length ? "marked" : "blank"), marks };
    });
    return {
        id, width: l.width, height: l.height, dx: 0, dy: 0, shading: SHADING,
        physicalSource: physical, captureId: capture, main, control, blocks, groups,
        labels: online ? [] : labels,
    };
}
function material(l) {
    const fit = [
        pairedPage(l, "f1", "phys-f1", "cap-f1"),
        pairedPage(l, "f2", "phys-f2", "cap-f2", ["A"]),
    ];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2", ["B", "D"]),
    ];
    return readCalibrationRequest({
        id: "cal-1",
        layout: { id: l.id, revision: l.revision },
        shading: SHADING,
        policy: POLICY,
        material: { fit, validation },
    });
}
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-cal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
test("校准登记、独立验证、激活、在线批次与复算全链路入账且重启可恢复", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    w.registerLayout(l);
    const request = material(l);
    const registered = w.registerCalibration({ calibration: request });
    assert.equal(registered.replay, false);
    const bundle = registered.data;
    assert.equal(w.registerCalibration({ calibration: request }).replay, true);
    const qualification = w.verifyCalibration({ calibrationQualification: { calibrationDigest: bundle.digest } });
    assert.equal(qualification.replay, false);
    assert.equal(qualification.data.passed, true);
    assert.equal(qualification.data.validation.independentPages, 2);
    assert.equal(w.verifyCalibration({ calibrationQualification: { calibrationDigest: bundle.digest } }).replay, true);
    // 未通过独立验证的校准不能激活。
    assert.throws(() => w.activateCalibration({ calibrationActivation: { certificate: "0".repeat(64) } }), /通过的独立验证/);
    const activation = w.activateCalibration({
        calibrationActivation: { certificate: qualification.data.certificate },
    });
    assert.equal(activation.replay, false);
    assert.equal(activation.data.shading, SHADING);
    const onlinePage = pairedPage(l, "online-1", "phys-o1", "cap-o1", ["A"], true);
    const runRequest = {
        id: "cal-run-1",
        mode: "live",
        layout: { id: l.id, revision: l.revision },
        calibration: bundle.id,
        kernel: "sparse",
        pairedPages: [onlinePage],
    };
    const run = w.submitCalibrationRun({ calibrationRun: runRequest });
    assert.equal(run.replay, false);
    assert.equal(run.data.calibrationDigest, bundle.digest);
    assert.equal(run.data.markedQuestions, 1);
    assert.equal(run.data.blankQuestions, 1);
    assert.equal(run.data.sourceDigests.length, 1);
    const pageEvidence = w.calibrationPage("cal-run-1", "online-1");
    assert.equal(pageEvidence.questions.find(q => q.id === "q1").kind, "marked");
    // 同时保留旧单通道证据与校正后成对证据。
    const choice = pageEvidence.questions.find(q => q.id === "q1").choices[0];
    assert.notEqual(choice.legacy.score, null);
    assert.notEqual(choice.calibratedScore, null);
    // 重放：同输入同校准必须匹配。
    const replay = w.replayCalibration({ calibrationRun: runRequest });
    assert.equal(replay.matches, true);
    assert.equal(replay.sourceDigestMismatch.length, 0);
    // 重启后从日志恢复，重复提交识别为重放，复算仍固定旧校准。
    const restored = new Workbench(dir);
    assert.equal(restored.submitCalibrationRun({ calibrationRun: runRequest }).replay, true);
    assert.equal(restored.replayCalibration({ calibrationRun: runRequest }).matches, true);
    assert.equal(restored.calibration(SHADING)?.digest, bundle.digest);
    assert.equal(restored.calibrationRun("cal-run-1").calibrationDigest, bundle.digest);
});
test("复算禁止用当下最新校准回写旧批次，并核对两通道原始来源", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    w.registerLayout(l);
    const request = material(l);
    const bundle = w.registerCalibration({ calibration: request }).data;
    const qualification = w.verifyCalibration({ calibrationQualification: { calibrationDigest: bundle.digest } }).data;
    w.activateCalibration({ calibrationActivation: { certificate: qualification.certificate } });
    const onlinePage = pairedPage(l, "online-1", "phys-o1", "cap-o1", [], true);
    const runRequest = {
        id: "cal-run-old",
        mode: "live",
        layout: { id: l.id, revision: l.revision },
        calibration: bundle.id,
        kernel: "sparse",
        pairedPages: [onlinePage],
    };
    w.submitCalibrationRun({ calibrationRun: runRequest });
    // 重做校准（同底纹新版本），模拟换过底纹/重做校准后的当下状态。
    const recalibrated = readCalibrationRequest({
        ...request,
        id: "cal-2",
        policy: { ...POLICY, minMargin: 0.1 },
    });
    const bundle2 = w.registerCalibration({ calibration: recalibrated }).data;
    const qualification2 = w.verifyCalibration({
        calibrationQualification: { calibrationDigest: bundle2.digest },
    }).data;
    w.activateCalibration({ calibrationActivation: { certificate: qualification2.certificate } });
    assert.equal(w.calibration(SHADING)?.digest, bundle2.digest);
    // 旧批次复算仍必须引用旧校准；用新校准顶替会被拒绝。
    const replay = w.replayCalibration({ calibrationRun: runRequest });
    assert.equal(replay.matches, true);
    assert.equal(replay.calibrationDigest, bundle.digest);
    // 篡改对照通道来源后，输入摘要变化，复算直接拒绝而不是用新校准重判。
    const tampered = structuredClone(runRequest);
    tampered.pairedPages[0].control[0] = -7.7;
    assert.throws(() => w.replayCalibration({ calibrationRun: tampered }), /相同的规范化输入/);
    // 历史补审仍能解释当时的校正依据：旧批次头固定旧摘要。
    assert.equal(w.calibrationRun("cal-run-old").calibrationDigest, bundle.digest);
});
test("不同底纹不能借用校准，缺激活与不匹配底纹被拒绝", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    w.registerLayout(l);
    const bundle = w.registerCalibration({ calibration: material(l) }).data;
    const qualification = w.verifyCalibration({ calibrationQualification: { calibrationDigest: bundle.digest } }).data;
    w.activateCalibration({ calibrationActivation: { certificate: qualification.certificate } });
    const page = pairedPage(l, "p", "phys-p", "cap-p", [], true);
    // 未激活的底纹。
    const otherShading = structuredClone(page);
    otherShading.shading = "grain-b";
    assert.throws(() => w.submitCalibrationRun({
        calibrationRun: {
            id: "run-other", mode: "live",
            layout: { id: l.id, revision: l.revision }, calibration: bundle.id,
            kernel: "sparse", pairedPages: [otherShading],
        },
    }), /没有匹配的已激活背景校准|底纹不一致/);
    // 没有任何激活时拒绝在线双通道批次。
    const fresh = new Workbench(directory(t));
    fresh.registerLayout(l);
    assert.throws(() => fresh.submitCalibrationRun({
        calibrationRun: {
            id: "run-none", mode: "live",
            layout: { id: l.id, revision: l.revision }, calibration: null,
            kernel: "sparse", pairedPages: [page],
        },
    }), /已激活的背景校准|已激活背景校准/);
});
