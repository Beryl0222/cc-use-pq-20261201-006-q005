import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../../src/operator/decision.js";
import { DEFAULT_BUDGET, planPages, runPage } from "../../src/operator/execute.js";
import { readLayout, readPage } from "../../src/operator/layout.js";
import { profile } from "../../src/operator/profile.js";
import { layout, page } from "../scenarios.js";
function evaluate(l, p, kernel = "sparse", bytes = DEFAULT_BUDGET.scratchBytes) {
    const [plan] = planPages(l, [p], kernel, { ...DEFAULT_BUDGET, scratchBytes: bytes });
    return runPage(l, plan);
}
test("版式校验阻止背景环混入其他核心，允许背景环交叠", () => {
    const invalid = layout();
    invalid.questions[0].choices[1].core = { x0: 4, y0: 2, x1: 6, y1: 4 };
    assert.throws(() => readLayout(invalid), /其他选项/);
    invalid.questions[0].choices[1].core = { x0: 5, y0: 2, x1: 7, y1: 4 };
    assert.doesNotThrow(() => readLayout(invalid));
    invalid.questions[0].choices[0].border = 3;
    assert.throws(() => readLayout(invalid), /完整位于画布内/);
});
test("重复题号和选项、非法整数、阈值顺序会被拒绝", () => {
    const l = layout();
    l.questions[1].id = l.questions[0].id;
    assert.throws(() => readLayout(l), /重复标识/);
    l.questions[1].id = "q2";
    l.questions[0].choices[1].id = "A";
    assert.throws(() => readLayout(l), /重复标识/);
    l.questions[0].choices[1].id = "B";
    l.questions[0].choices[1].core.x0 = 5.5;
    assert.throws(() => readLayout(l), /应为整数/);
    l.questions[0].choices[1].core.x0 = 10;
    l.rule.clearBelow = l.rule.markAbove;
    assert.throws(() => readLayout(l), /至少相隔/);
});
test("张量长度、编码数值与偏移有各自的准入边界", () => {
    const l = layout();
    const input = page(l, "p");
    input.logits[0] = 0.1;
    assert.equal(readPage(input, "page").logits[0], Math.fround(0.1));
    input.logits[0] = NaN;
    assert.throws(() => readPage(input, "page"), /有限数字/);
    input.logits[0] = 33;
    assert.throws(() => readPage(input, "page"), /有限数字/);
    input.logits[0] = null;
    input.dx = 4;
    assert.throws(() => planPages(l, [readPage(input, "page")], "auto", DEFAULT_BUDGET), /偏移量/);
    input.logits.pop();
    assert.throws(() => readPage(input, "page"), /长度/);
});
test("裁剪、显式掩码与负类概率分别计数", () => {
    const l = layout();
    const input = page(l, "cropped", { dx: -2, dy: -1, marks: ["A"] });
    input.logits[1 * input.width] = null;
    const result = evaluate(l, input);
    const row = result.questions[0];
    const a = row.choices[0];
    assert.equal(a.coreValid, 3);
    assert.equal(a.coreSize, 4);
    assert.equal(a.ringValid, 8);
    assert.equal(a.ringSize, 12);
    assert.ok(a.score > 0.99);
    assert.deepEqual(row.reasons, ["coverage"]);
    assert.equal(row.kind, "review");
    assert.deepEqual(row.marks, []);
    assert.deepEqual(evaluate(l, input, "integral").questions, result.questions);
    assert.deepEqual(evaluate(l, input, "striped", 408).questions, result.questions);
});
test("同时判断局部背景、空白、多选和单选冲突", () => {
    const l = layout();
    const homogeneous = page(l, "shadow", { background: 6 });
    const blank = evaluate(l, homogeneous);
    assert.deepEqual(blank.questions.map(q => q.kind), ["blank", "blank"]);
    assert.ok(blank.questions[0].choices[0].coreMean > 0.99);
    assert.equal(blank.questions[0].choices[0].score, 0);
    const response = evaluate(l, page(l, "multi", { marks: ["A", "B", "C", "D"] }));
    assert.equal(response.questions[0].kind, "review");
    assert.deepEqual(response.questions[0].reasons, ["too_many_marks"]);
    assert.deepEqual(response.questions[0].marks, []);
    assert.equal(response.questions[1].kind, "marked");
    assert.deepEqual(response.questions[1].marks, ["C", "D"]);
});
function scored(id, score) {
    return { id, score, coreValid: 3, coreSize: 4, ringValid: 9, ringSize: 12, coreMean: score, ringMean: 0 };
}
test("等于判读阈值、相近差距和缺测不会被合并处理", () => {
    const l = layout();
    const q = l.questions[0];
    const pair = (first, second) => [scored("A", first), scored("B", second)];
    assert.equal(decide(q, l.rule, pair(0.2, 0)).kind, "blank");
    assert.deepEqual(decide(q, l.rule, pair(0.55, 0.15)).marks, ["A"]);
    assert.deepEqual(decide(q, l.rule, pair(0.55, 0.150001)).reasons, ["close_single"]);
    assert.deepEqual(decide(q, l.rule, pair(0.200001, 0)).reasons, ["uncertain"]);
    const choices = pair(0.8, 0);
    choices[1].ringValid = 8;
    assert.deepEqual(decide(q, l.rule, choices).reasons, ["coverage"]);
});
function dense() {
    const groups = Array.from({ length: 50 }, (_, index) => ({
        id: `q${index}`,
        maxMarks: 1,
        choices: [index * 2, index * 2 + 1].map(offset => {
            const x0 = 12 + offset % 10 * 10;
            const y0 = 12 + Math.floor(offset / 10) * 10;
            return { id: `c${offset}`, core: { x0, y0, x1: x0 + 1, y1: y0 + 1 }, border: 8 };
        }),
    }));
    return readLayout({ ...layout(), width: 128, height: 128, questions: groups });
}
test("同一密集热图随工作内存选择整页、条带或稀疏归约", () => {
    const l = dense();
    const p = page(l, "dense", { marks: ["c23", "c70"], masks: ["c94"] });
    const direct = evaluate(l, p, "auto", 0);
    const integral = evaluate(l, p);
    const automatic = evaluate(l, p, "auto");
    const striped = evaluate(l, p, "auto", 16 * 129 * 12);
    assert.equal(direct.kernel, "sparse");
    assert.equal(automatic.kernel, "integral");
    assert.equal(striped.kernel, "striped");
    assert.ok(automatic.pixelVisits < direct.pixelVisits);
    assert.ok(striped.pixelVisits < direct.pixelVisits);
    assert.ok(striped.scratchBytes < automatic.scratchBytes);
    assert.deepEqual(automatic.questions, integral.questions);
    assert.deepEqual(striped.questions, direct.questions);
    assert.equal(striped.questions[11].marks[0], "c23");
    assert.equal(striped.questions[47].kind, "review");
});
test("批次工作量为累计预算，自动路径可接纳稀疏路径无法接纳的同一批", () => {
    const l = dense();
    const pages = [page(l, "dense-1"), page(l, "dense-2", { marks: ["c1"] })];
    const budget = { scratchBytes: 4_000_000, visits: 36_000 };
    const planned = planPages(l, pages, "auto", budget);
    assert.deepEqual(planned.map(plan => plan.kernel), ["integral", "integral"]);
    assert.equal(planned.reduce((visits, plan) => visits + plan.reservedVisits, 0), 34368);
    assert.throws(() => planPages(l, pages, "sparse", budget), /dense-2/);
    const comparison = profile(l, pages, budget);
    assert.equal(comparison.referenceAvailable, false);
    assert.equal(comparison.rows[0].available, false);
    assert.equal(comparison.rows.at(-1)?.available, true);
    assert.equal(comparison.rows.at(-1)?.differingPages, null);
    assert.equal(comparison.rows.at(-1)?.totalWorkUnits, 34368);
});
function reference(p, x0, x1, y0, y1, border) {
    const core = [];
    const ring = [];
    for (let y = 0; y < p.height; y++) {
        for (let x = 0; x < p.width; x++) {
            const logit = p.logits[y * p.width + x];
            const lx = x - p.dx;
            const ly = y - p.dy;
            if (logit === null || lx < x0 - border || lx >= x1 + border || ly < y0 - border || ly >= y1 + border) {
                continue;
            }
            const into = lx >= x0 && lx < x1 && ly >= y0 && ly < y1 ? core : ring;
            into.push(Math.round(1e9 / (1 + Math.exp(-logit))));
        }
    }
    const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length / 1e9 : null;
    return { coreValid: core.length, ringValid: ring.length, coreMean: mean(core), ringMean: mean(ring) };
}
test("独立逐像素参考核对条带边界、裁剪到空与不同非整数输入", () => {
    const l = layout();
    for (let index = 0; index < 28; index++) {
        const width = 1 + (index * 7 % 20);
        const height = 1 + (index * 11 % 17);
        const p = readPage({
            id: "generated",
            width,
            height,
            dx: index % 7 - 3,
            dy: index * 3 % 7 - 3,
            logits: Array.from({ length: width * height }, (_, i) => ((i + index) % 7 === 0 ? null : Math.sin(i + index) * (index + 1))),
        }, "generated");
        const direct = evaluate(l, p);
        const plans = ["integral", "striped"];
        for (const kernel of plans) {
            assert.deepEqual(evaluate(l, p, kernel, kernel === "striped" ? (width + 1) * 12 * 4 : 4_000_000).questions, direct.questions);
        }
        for (const [qIndex, question] of direct.questions.entries()) {
            for (const [cIndex, choice] of question.choices.entries()) {
                const geometry = l.questions[qIndex].choices[cIndex];
                const { x0, x1, y0, y1 } = geometry.core;
                const values = reference(p, x0, x1, y0, y1, geometry.border);
                assert.equal(choice.coreValid, values.coreValid);
                assert.equal(choice.ringValid, values.ringValid);
                assert.equal(choice.coreMean, values.coreMean);
                assert.equal(choice.ringMean, values.ringMean);
            }
        }
    }
});
