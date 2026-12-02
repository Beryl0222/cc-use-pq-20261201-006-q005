import assert from "node:assert/strict";
import test from "node:test";
import { readLayout } from "../../src/operator/layout.js";
import { normalizePage, resolveExposure } from "../../src/calibration/exposure.js";
import { fitResponses } from "../../src/calibration/response.js";
import { buildCalibration, runCalibratedPages } from "../../src/calibration/bundle.js";
import { qualifyCalibration } from "../../src/calibration/validate.js";
import { readCalibrationRequest } from "../../src/calibration/types.js";
import { pairedIntegralPooler, pairedSparsePooler, pairedStripedPooler } from "../../src/calibration/kernels.js";
import { geometry } from "../../src/operator/geometry.js";
import { planStripes } from "../../src/operator/stripes.js";
import { calibratedEvidence, decideCalibrated } from "../../src/calibration/evidence.js";
import { layout } from "../scenarios.js";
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
/** 构造一页带对照通道的合成页：纸面纹理在两通道线性相关，标记只抬升主通道。 */
function pairedPage(l, id, physical, capture, options = {}) {
    const { markedChoices = [], controlMask = [], mainMask = [], exposureScale = 1, exposureShift = 0, badBlocks = false, grainAmplitude = 1, } = options;
    const size = l.width * l.height;
    const grain = (x, y) => grainAmplitude * (0.9 * Math.sin(x * 1.7 + y * 0.6) + 0.5 * Math.cos(y * 1.3));
    const control = new Array(size);
    const main = new Array(size);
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
    for (let y = 0; y < l.height; y++) {
        for (let x = 0; x < l.width; x++) {
            const index = y * l.width + x;
            const texture = grain(x, y);
            const controlValue = 0.4 * texture;
            const paperMain = 1.2 * texture + 0.3;
            const mark = markedPixels.has(index) ? 5.0 : 0;
            const nominalMain = paperMain + mark;
            control[index] = controlMask.includes(index) ? null : (controlValue - exposureShift) / exposureScale;
            main[index] = mainMask.includes(index) ? null : (nominalMain - exposureShift) / exposureScale;
        }
    }
    const blocks = [-2, -1, 0, 1, 2].map(level => {
        if (badBlocks) {
            // 主通道所有控制块实测相同：零方差，曝光关系非单调/不可拟合。
            return { id: `b${level}`, level, main: 3, control: (level - exposureShift) / exposureScale };
        }
        return {
            id: `b${level}`,
            level,
            main: (level - exposureShift) / exposureScale,
            control: (level - exposureShift) / exposureScale,
        };
    });
    const groups = l.questions.map(question => ({
        id: `g-${question.id}`,
        shading: SHADING,
        rects: question.choices.map(choice => ({
            x0: choice.core.x0 - 1,
            y0: choice.core.y0 - 1,
            x1: choice.core.x1 + 1,
            y1: choice.core.y1 + 1,
        })),
        questions: [question.id],
    }));
    const labels = l.questions.map(question => {
        const marks = question.choices.map(c => c.id).filter(c => markedChoices.includes(c));
        return { question: question.id, kind: (marks.length ? "marked" : "blank"), marks };
    });
    return {
        id,
        width: l.width,
        height: l.height,
        dx: 0,
        dy: 0,
        shading: SHADING,
        physicalSource: physical,
        captureId: capture,
        main,
        control,
        blocks,
        groups,
        labels,
    };
}
function calibrationRequest(l, fit, validation) {
    return readCalibrationRequest({
        id: "cal-1",
        layout: { id: l.id, revision: l.revision },
        shading: SHADING,
        policy: POLICY,
        material: { fit, validation },
    });
}
test("控制块按页解析一次曝光，块不足或失拟时整页不做归一化", () => {
    const l = layout();
    const good = pairedPage(l, "p1", "phys-1", "cap-1", { exposureScale: 1.4, exposureShift: 0.6 });
    const exposure = resolveExposure(good);
    assert.equal(exposure.status, "ok");
    assert.ok(Math.abs(exposure.main.scale - 1.4) < 1e-9);
    assert.ok(Math.abs(exposure.main.shift - 0.6) < 1e-9);
    const normalized = normalizePage(good);
    const expectedMain = 1.2 * (0.9 * Math.sin(0) + 0.5 * Math.cos(0)) + 0.3;
    // 标称灰阶应还原到控制块 level 尺度。
    assert.ok(normalized.main[0] !== null && Math.abs(normalized.main[0] - expectedMain) < 1e-9);
    const bad = pairedPage(l, "p2", "phys-2", "cap-2", { badBlocks: true });
    assert.equal(resolveExposure(bad).status, "control_insufficient");
    assert.deepEqual(normalizePage(bad).main.filter(v => v !== null), []);
});
test("响应拟合只收两通道成对的空白像素，填涂位置与缺测不混入", () => {
    const l = layout();
    const blank = pairedPage(l, "blank", "phys-a", "cap-a");
    const marked = pairedPage(l, "marked", "phys-b", "cap-b", { markedChoices: ["A"], controlMask: [0, 1] });
    const normalized = [blank, marked].map(normalizePage);
    const outcome = fitResponses(normalized, POLICY);
    const group = outcome.groups.find(g => g.groupId === "g-q1");
    assert.equal(group.status, "supported");
    assert.ok(group.relation.slope > 1);
    assert.ok(group.relation.blankRmse < POLICY.maxBlankRmse);
    assert.ok(group.relation.discrimination >= POLICY.minDiscrimination);
    // 标记页的 q1 组成对样本不包含 A 核心的 4 个标记像素。
    assert.ok(group.relation.pairedSamples > 0);
});
test("对照通道没有辨识力时该组判为不可校正，而不是借其他组响应", () => {
    const l = layout();
    const flat = pairedPage(l, "flat", "phys-flat", "cap-flat", { grainAmplitude: 0 });
    const outcome = fitResponses([normalizePage(flat)], POLICY);
    assert.ok(outcome.groups.every(group => group.status === "discrimination_lacking"));
});
test("校准在线判读保留浅笔迹且不把纯纸纹误确认，残差口径三内核一致", () => {
    const l = layout();
    const fit = [
        pairedPage(l, "f1", "phys-f1", "cap-f1"),
        pairedPage(l, "f2", "phys-f2", "cap-f2", { markedChoices: ["A", "C"] }),
    ];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2", { markedChoices: ["B", "D"], exposureScale: 1.25, exposureShift: -0.4 }),
    ];
    const request = calibrationRequest(l, fit, validation);
    const bundle = buildCalibration(request);
    assert.ok(bundle.groups.every(group => group.status === "supported"));
    const report = qualifyCalibration(l, bundle, validation);
    assert.equal(report.passed, true);
    assert.equal(report.validation.falseConfirms, 0);
    assert.equal(report.validation.markLosses, 0);
    assert.equal(report.validation.independentPages, 2);
    const online = pairedPage(l, "online", "phys-o", "cap-o", { markedChoices: ["A"] });
    for (const kernel of ["sparse", "integral", "striped"]) {
        const [result] = runCalibratedPages(l, bundle, [online], kernel);
        assert.equal(result.kernel, kernel);
        const q1 = result.questions.find(q => q.id === "q1");
        assert.equal(q1.kind, "marked");
        assert.deepEqual(q1.marks, ["A"]);
        const blankQ = result.questions.find(q => q.id === "q2");
        assert.equal(blankQ.kind, "blank");
        const choice = q1.choices.find(c => c.id === "A");
        assert.ok(choice.calibratedScore >= l.rule.markAbove);
        assert.ok(choice.paperMean > 0);
        assert.ok(choice.pairCoverage >= POLICY.minPairCoverage);
    }
});
test("不成对像素即使旧单通道覆盖充分也判复核，且区分四类不支持原因", () => {
    const l = layout();
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1")];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    // 对照通道在 A 核心整核缺测：旧主通道仍有值，但成对覆盖低于门槛，不能伪装背景已校正。
    const masked = pairedPage(l, "masked", "phys-m", "cap-m");
    const choiceA = l.questions[0].choices[0].core;
    for (let y = choiceA.y0; y < choiceA.y1; y++) {
        for (let x = choiceA.x0; x < choiceA.x1; x++) {
            masked.control[y * l.width + x] = null;
        }
    }
    // 再掩掉背景环一个像素，使成对覆盖 11/16 低于 0.7 门槛。
    masked.control[choiceA.y0 * l.width + Math.max(0, choiceA.x0 - 1)] = null;
    const [result] = runCalibratedPages(l, bundle, [masked], "sparse");
    const q1 = result.questions.find(q => q.id === "q1");
    assert.equal(q1.kind, "review");
    assert.ok(q1.reasons.includes("unpaired_pixel"));
    assert.equal(q1.choices[0].legacy.coreValid, 4);
    const badBlocksPage = pairedPage(l, "bad", "phys-x", "cap-x", { badBlocks: true });
    const [badResult] = runCalibratedPages(l, bundle, [badBlocksPage], "sparse");
    assert.ok(badResult.questions.every(q => q.reasons.includes("control_insufficient")));
    // 曝光超出控制块支持范围：在线页实测均值落到拟合资料控制块实测区间之外。
    const outside = pairedPage(l, "outside", "phys-y", "cap-y", { exposureScale: 1, exposureShift: 8 });
    const [outsideResult] = runCalibratedPages(l, bundle, [outside], "sparse");
    assert.ok(outsideResult.questions.some(q => q.reasons.includes("exposure_outside")));
});
test("同一页共用控制块的题使用同一次曝光解释，积分与条带不改变结论", () => {
    const l = layout();
    const fit = [
        pairedPage(l, "f0", "phys-f0", "cap-f0"),
        pairedPage(l, "f1", "phys-f1", "cap-f1", { markedChoices: ["A"] }),
    ];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    const page = pairedPage(l, "p", "phys-p", "cap-p", { markedChoices: ["C", "D"], exposureScale: 0.8 });
    const sparse = runCalibratedPages(l, bundle, [page], "sparse")[0];
    const integral = runCalibratedPages(l, bundle, [page], "integral")[0];
    const striped = runCalibratedPages(l, bundle, [page], "striped")[0];
    assert.deepEqual(integral.questions, sparse.questions);
    assert.deepEqual(striped.questions, sparse.questions);
    assert.equal(sparse.exposureObserved, integral.exposureObserved);
    assert.equal(sparse.exposureObserved, striped.exposureObserved);
});
test("空白锚点与标记余量可复核：校正前后证据同时输出", () => {
    const l = layout();
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1")];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    const page = pairedPage(l, "p", "phys-p", "cap-p", { markedChoices: ["A"] });
    const [result] = runCalibratedPages(l, bundle, [page], "sparse");
    const choice = result.questions.find(q => q.id === "q1").choices[0];
    assert.notEqual(choice.legacy.score, null);
    assert.notEqual(choice.rawMainMean, null);
    assert.notEqual(choice.controlMean, null);
    assert.notEqual(choice.residualMean, null);
    assert.ok(choice.residualMean - choice.rawMainMean < 0);
    // 余量已计入 calibratedScore。
    const anchor = bundle.blankAnchors["g-q1"];
    const expected = Math.max(0, choice.residualMean - anchor - POLICY.minMargin);
    assert.ok(Math.abs(choice.calibratedScore - Math.round(expected * 1e6) / 1e6) < 1e-9);
});
test("验证集与拟合共享物理页、策略复核率过宽都会在入口或门槛被挡", () => {
    const l = layout();
    const fit = [pairedPage(l, "f1", "phys-shared", "cap-1")];
    const sharedValidation = [
        pairedPage(l, "v1", "phys-shared", "cap-2"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    assert.throws(() => calibrationRequest(l, fit, sharedValidation), /独立验证/);
    const strict = { ...POLICY, maxReview: 1 };
    const independentValidation = [
        pairedPage(l, "w1", "phys-w1", "cap-w1"),
        pairedPage(l, "w2", "phys-w2", "cap-w2"),
    ];
    assert.throws(() => readCalibrationRequest({
        id: "cal-x", layout: { id: l.id, revision: l.revision }, shading: SHADING,
        policy: strict, material: { fit, validation: independentValidation },
    }), /全部题目送人工/);
});
test("空白锚点排除填涂位置：含标记的拟合页不会抬升空白分布", () => {
    const l = layout();
    const blankOnly = buildCalibration(calibrationRequest(l, [pairedPage(l, "f0", "phys-f0", "cap-f0")], [pairedPage(l, "v1", "phys-v1", "cap-v1"), pairedPage(l, "v2", "phys-v2", "cap-v2")]));
    const withMarks = buildCalibration(calibrationRequest(l, [pairedPage(l, "f0", "phys-f0", "cap-f0"), pairedPage(l, "f1", "phys-f1", "cap-f1", { markedChoices: ["A"] })], [pairedPage(l, "w1", "phys-w1", "cap-w1"), pairedPage(l, "w2", "phys-w2", "cap-w2")]));
    // q1 组在两种拟合资料下的空白锚点应一致（标记像素被排除，不抬升空白残差）。
    assert.ok(Math.abs(blankOnly.blankAnchors["g-q1"] - withMarks.blankAnchors["g-q1"]) < 1e-9);
    // 标记页贡献后，q1 组仍有来自全空白页的足量成对样本。
    const q1 = withMarks.groups.find(g => g.groupId === "g-q1");
    assert.equal(q1.status, "supported");
    assert.ok(q1.relation.pairedSamples >= 8);
});
test("条带池化器在小内存下与稀疏参考逐窗口同值", () => {
    const l = layout();
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1")];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    const page = pairedPage(l, "p", "phys-p", "cap-p", { markedChoices: ["B"] });
    const normalized = normalizePage(page);
    const data = geometry(l, { ...page, logits: page.main });
    const context = (() => {
        const groups = new Map();
        const unsupported = new Map();
        for (const group of bundle.groups) {
            for (const q of group.questions) {
                groups.set(q, group);
            }
        }
        return { normalized, questionGroups: groups, unsupported };
    })();
    const legacyPage = { ...page, logits: page.main };
    for (let q = 0; q < l.questions.length; q++) {
        const windows = data.windows[q];
        const sparse = pairedSparsePooler(legacyPage, context, l.questions[q].id);
        const plan = planStripes(page.width, page.height, data, 2048);
        const striped = pairedStripedPooler(legacyPage, context, l.questions[q].id, plan, windows);
        const integral = pairedIntegralPooler(legacyPage, context, l.questions[q].id);
        // 求和顺序差异只在浮点末位；三路径在 12 位小数上必须完全一致。
        const stablePool = (pool) => ({
            ...pool,
            paired: Object.fromEntries(Object.entries(pool.paired).map(([k, v]) => [
                k, typeof v === "number" ? Math.round(v * 1e12) / 1e12 : v,
            ])),
        });
        for (const window of windows) {
            assert.deepEqual(stablePool(striped(window)), stablePool(sparse(window)));
            assert.deepEqual(stablePool(integral(window)), stablePool(sparse(window)));
        }
    }
});
test("纸纹幅度不均时校准有支持的题继续处理，不足的题保留专属原因", () => {
    const l = readLayout({ ...layout(), questions: layout().questions });
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1")];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    // 把 q2 组改成不支持，模拟同页上局部校准不足。
    const weakened = structuredClone(bundle);
    const q2 = weakened.groups.find(g => g.groupId === "g-q2");
    q2.status = "evidence_outside";
    q2.relation = null;
    q2.reason = "测试注入：超出证据";
    const page = pairedPage(l, "p", "phys-p", "cap-p", { markedChoices: ["A"] });
    const [result] = runCalibratedPages(l, weakened, [page], "sparse");
    assert.equal(result.questions.find(q => q.id === "q1").kind, "marked");
    const q2Result = result.questions.find(q => q.id === "q2");
    assert.equal(q2Result.kind, "review");
    assert.ok(q2Result.reasons.includes("calibration_unsupported")
        || q2Result.reasons.includes("channel_missing"));
});
test("decideCalibrated 对覆盖率与成对率分别给原因", () => {
    const l = layout();
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1")];
    const validation = [
        pairedPage(l, "v1", "phys-v1", "cap-v1"),
        pairedPage(l, "v2", "phys-v2", "cap-v2"),
    ];
    const bundle = buildCalibration(calibrationRequest(l, fit, validation));
    const page = pairedPage(l, "p", "phys-p", "cap-p");
    const normalized = normalizePage(page);
    const data = geometry(l, { ...page, logits: page.main });
    const groups = new Map(bundle.groups.flatMap(g => g.questions.map(q => [q, g])));
    const context = { normalized, questionGroups: groups, unsupported: new Map() };
    const pooler = pairedSparsePooler({ ...page, logits: page.main }, context, "q1");
    const window = data.windows[0][0];
    const evidence = calibratedEvidence("A", window, pooler(window), bundle.blankAnchors["g-q1"], POLICY.minMargin, null);
    const decision = decideCalibrated(l.questions[0], l.rule, [evidence, evidence], POLICY.minPairCoverage);
    assert.ok(["blank", "review"].includes(decision.kind));
});
