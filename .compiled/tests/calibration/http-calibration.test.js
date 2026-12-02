import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { layout, request } from "../scenarios.js";
import { launch } from "../service.js";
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
    const blocks = [-2, -1, 0, 1, 2].map(level => ({ id: `b${level}`, level, main: level, control: level }));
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
test("双通道校准经 HTTP 完成登记、验证、激活、在线判读与复算", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mark-http-cal-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const server = await launch(dir);
    t.after(server.close);
    const { origin } = server;
    const l = layout();
    assert.equal((await request(origin, "/layouts", l)).status, 201);
    const fit = [pairedPage(l, "f1", "phys-f1", "cap-f1"), pairedPage(l, "f2", "phys-f2", "cap-f2", ["A"])];
    const validation = [pairedPage(l, "v1", "phys-v1", "cap-v1"), pairedPage(l, "v2", "phys-v2", "cap-v2", ["B", "D"])];
    const calibrationInput = {
        id: "cal-http-1",
        layout: { id: l.id, revision: l.revision },
        shading: SHADING,
        policy: POLICY,
        material: { fit, validation },
    };
    const registered = await request(origin, "/calibrations", { calibration: calibrationInput });
    assert.equal(registered.status, 201);
    const bundle = registered.value.data;
    assert.equal((await request(origin, "/calibrations", { calibration: calibrationInput })).status, 200);
    const qualification = await request(origin, "/calibration-qualifications", {
        calibrationQualification: { calibrationDigest: bundle.digest },
    });
    assert.equal(qualification.status, 201);
    assert.equal(qualification.value.data.passed, true);
    const activation = await request(origin, "/calibration-activations", {
        calibrationActivation: { certificate: qualification.value.data.certificate },
    });
    assert.equal(activation.status, 201);
    const online = pairedPage(l, "online-1", "phys-o1", "cap-o1", ["A"], true);
    const runInput = {
        id: "http-cal-run",
        mode: "live",
        layout: { id: l.id, revision: l.revision },
        calibration: bundle.id,
        kernel: "sparse",
        pairedPages: [online],
    };
    const run = await request(origin, "/calibration-runs", { calibrationRun: runInput });
    assert.equal(run.status, 201);
    assert.equal(run.value.data.markedQuestions, 1);
    assert.equal(run.value.data.calibrationDigest, bundle.digest);
    const page = await request(origin, "/calibration-runs/http-cal-run/pages/online-1");
    assert.equal(page.value.questions.find((q) => q.id === "q1").kind, "marked");
    assert.notEqual(page.value.questions[0].choices[0].legacy.score, null);
    assert.notEqual(page.value.questions[0].choices[0].calibratedScore, null);
    const header = await request(origin, "/calibration-runs/http-cal-run");
    assert.equal(header.value.calibrationVersion, "paired-paper-v1");
    const replay = await request(origin, "/calibration-replays", { calibrationRun: runInput });
    assert.equal(replay.value.matches, true);
    // 重放同一批次应识别为 200。
    assert.equal((await request(origin, "/calibration-runs", { calibrationRun: runInput })).status, 200);
});
