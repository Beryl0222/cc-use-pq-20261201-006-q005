import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_BUDGET } from "../../src/operator/execute.js";
import { Journal, GENESIS } from "../../src/workbench/journal.js";
import { Workbench } from "../../src/workbench/workbench.js";
import { layout, page, ref, sampleSet } from "../scenarios.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
function prepared(w, l, name, kernel = "auto") {
    w.registerLayout(l);
    w.registerSuite(sampleSet(l, name));
    return w.verify({ suite: name, kernel }).data;
}
test("校验报告只能从已提交的真值计算，错误选项和掩码组阻止发布", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    const suite = sampleSet(l, "wrong");
    suite.samples[0].labels[0].marks = ["B"];
    suite.samples[2].labels[0] = { question: "q1", kind: "blank", marks: [] };
    const summary = w.registerSuite(suite).data;
    assert.deepEqual(summary.counts, { clean: 1, offset: 1, masked: 1 });
    const report = w.verify({ suite: "wrong", kernel: "auto" }).data;
    assert.equal(report.passed, false);
    assert.deepEqual(report.checkedKernels, ["sparse", "auto", "integral", "striped"]);
    assert.equal(report.groups.clean.wrongMarks, 1);
    assert.equal(report.groups.clean.unsafeAcceptances, 1);
    assert.equal(report.groups.masked.confusion.blank.review, 1);
    assert.equal(report.groups.masked.reviewReasons.coverage, 1);
    assert.ok(report.blockers.includes("missing_label:review"));
    assert.ok(report.blockers.includes("label_mismatch:clean"));
    assert.ok(report.blockers.includes("label_mismatch:masked"));
    assert.ok(report.examples.some(example => example.reason === "label" && example.expected === "marked:B"));
    assert.throws(() => w.publish({ layout: ref(l), generation: 0, certificate: report.certificate }), /缺少匹配/);
    assert.deepEqual(w.releaseHistory(l.id, 1, null), []);
    assert.equal(w.verify({ suite: "wrong", kernel: "auto" }).replay, true);
    assert.deepEqual(w.qualification(report.certificate), report);
});
test("归组与选项资格由版式和张量决定，重复样本改名仍被识别", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    const suite = sampleSet(l, "sample");
    const duplicate = structuredClone(suite.samples[0]);
    duplicate.page.id = "renamed";
    suite.samples.push(duplicate);
    assert.throws(() => w.registerSuite(suite), /校验证据.*重复/);
    suite.samples.pop();
    suite.samples[0].group = "offset";
    assert.throws(() => w.registerSuite(suite), /分组.*声明不符/);
    suite.samples[0].group = "clean";
    suite.samples[0].labels[0].marks = ["D"];
    assert.throws(() => w.registerSuite(suite), /真值不符合版式/);
    suite.samples[0].labels[0].marks = ["A"];
    const first = w.registerSuite(suite);
    assert.equal(first.replay, false);
    suite.samples[0].labels.reverse();
    suite.samples[0].labels[0].marks.reverse();
    assert.equal(w.registerSuite(suite).replay, true);
    suite.samples[0].page.logits[0] = -5;
    assert.throws(() => w.registerSuite(suite), /已经指向其他内容/);
    assert.equal(w.suite("sample").fingerprint, first.data.fingerprint);
});
test("两个实例竞争发布代，旧批次固定引用，换版本后重试和复算仍返回原证据", t => {
    const dir = directory(t);
    const first = new Workbench(dir);
    const older = layout();
    const next = layout(2);
    next.questions[0].choices[0].id = "AA";
    const proof1 = prepared(first, older, "baseline", "integral");
    const other = new Workbench(dir);
    const proof2 = prepared(other, next, "next", "striped");
    assert.equal(proof1.groups.clean.kernelMismatches + proof2.groups.offset.kernelMismatches, 0);
    const activation = { layout: ref(older), generation: 0, certificate: proof1.certificate };
    const release1 = first.publish(activation);
    assert.equal(release1.data.generation, 1);
    assert.throws(() => other.publish({
        layout: ref(next), generation: 0, certificate: proof2.certificate,
    }), /发布代已变化/);
    const source = { id: "sequence", mode: "live", layout: older.id, pages: [page(older, "p", { marks: ["A"] })] };
    const submitted = other.submit(source);
    assert.equal(submitted.data.generation, 1);
    assert.equal(submitted.data.kernel, "integral");
    assert.equal(other.page("sequence", "p").questions[0].marks[0], "A");
    const release2 = other.publish({ layout: ref(next), generation: 1, certificate: proof2.certificate });
    assert.equal(release2.data.generation, 2);
    assert.deepEqual(first.releaseHistory(next.id, 1, null), [release2.data]);
    assert.deepEqual(first.releaseHistory(next.id, 1, 2), [release1.data]);
    assert.deepEqual(first.publish(activation), { data: release1.data, replay: true });
    const restored = new Workbench(dir);
    assert.deepEqual(restored.submit(source), { data: submitted.data, replay: true });
    assert.equal(restored.replay(source).matches, true);
    assert.equal(restored.replay(source).generation, 1);
    const changed = { ...source, pages: [page(older, "p", { marks: ["B"] })] };
    assert.throws(() => restored.submit(changed), /其他输入/);
    assert.throws(() => restored.replay(changed), /与原批次相同/);
    assert.throws(() => restored.submit({ ...source, id: "stale", generation: 1 }), /已切换/);
    assert.throws(() => restored.run("stale"), /未找到/);
    const newRun = restored.submit({ ...source, id: "sequence2", generation: 2 });
    assert.equal(newRun.data.layout.revision, 2);
    assert.equal(newRun.data.kernel, "striped");
    assert.equal(restored.page("sequence2", "p").questions[0].marks[0], "AA");
});
test("人工确认核对原发布版式，原算子证据和后续有效判读可独立查询", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    const first = prepared(w, l, "v1");
    w.publish({ layout: ref(l), generation: 0, certificate: first.certificate });
    const source = {
        id: "review-run",
        mode: "live",
        layout: l.id,
        pages: [
            page(l, "p1", { masks: ["B", "D"] }),
            page(l, "p2", { marks: ["A"], masks: ["C"] }),
        ],
    };
    w.submit(source);
    const preview = w.queue("review-run", 0, 1, true);
    assert.equal(preview.unresolved, 3);
    assert.equal(preview.nextOffset, 1);
    assert.deepEqual(preview.items.map(item => [item.page, item.question]), [["p1", "q1"]]);
    assert.equal(w.queue("review-run", 1, 2, true).nextOffset, null);
    const modified = layout(2);
    modified.questions[0].choices[1].id = "BB";
    const second = prepared(w, modified, "v2");
    w.publish({ layout: ref(modified), generation: 1, certificate: second.certificate });
    const resolution = {
        run: "review-run",
        page: "p1",
        question: "q1",
        kind: "marked",
        marks: ["B"],
        reviewer: "local-reviewer",
        evidence: preview.items[0].evidence,
    };
    assert.throws(() => w.submitReview({ ...resolution, marks: ["BB"] }), /原批次版式/);
    assert.throws(() => w.submitReview({ ...resolution, evidence: "0".repeat(64) }), /证据/);
    assert.throws(() => w.submitReview({ ...resolution, marks: ["B", "A"] }), /可选数量/);
    const done = w.submitReview(resolution);
    assert.equal(done.replay, false);
    assert.deepEqual(w.run("review-run").outcomes, { marked: 1, blank: 0, review: 3 });
    const restart = new Workbench(dir);
    assert.deepEqual(restart.submitReview(resolution), { ...done, replay: true });
    assert.throws(() => restart.submitReview({ ...resolution, reviewer: "another" }), /已有人工确认/);
    const effective = restart.queue("review-run", 0, 1, false);
    assert.equal(effective.total, 3);
    assert.equal(effective.unresolved, 2);
    assert.deepEqual(effective.outcomes, { marked: 2, blank: 0, review: 2 });
    assert.equal(effective.items[0].resolution?.marks[0], "B");
    assert.equal(restart.queue("review-run", 0, 2, true).items[0].question, "q2");
    assert.equal(restart.page("review-run", "p1").questions[0].kind, "review");
    assert.equal(restart.replay(source).matches, true);
});
test("资源配置变化禁止新在线提交，原批次仍可查询复算", t => {
    const dir = directory(t);
    const initial = new Workbench(dir);
    const l = layout();
    const proof = prepared(initial, l, "suite", "sparse");
    initial.publish({ layout: ref(l), generation: 0, certificate: proof.certificate });
    const payload = { id: "old", mode: "live", layout: l.id, pages: [page(l, "p")] };
    initial.submit(payload);
    const limited = new Workbench(dir, { ...DEFAULT_BUDGET, scratchBytes: 0, visits: 100 });
    assert.throws(() => limited.submit({ ...payload, id: "new" }), /执行条件/);
    assert.equal(limited.replay(payload).matches, true);
    assert.equal(limited.submit(payload).replay, true);
    assert.throws(() => limited.submit({
        id: "too-large", mode: "preview", layout: ref(l), pages: [page(l, "a"), page(l, "b")],
    }), /页面 b/);
    assert.throws(() => limited.run("too-large"), /未找到/);
    assert.equal(limited.submit({
        id: "too-large", mode: "preview", layout: ref(l), pages: [page(l, "a")],
    }).replay, false);
});
test("日志占位竞争不覆盖已有记录，孤立暂存可恢复并拒绝缺失提交", t => {
    const dir = directory(t);
    const journal = new Journal(dir);
    const entry = journal.append(1, GENESIS, { kind: "winner" });
    assert.ok(entry);
    assert.equal(journal.append(1, GENESIS, { kind: "loser" }), undefined);
    assert.deepEqual(journal.read(1, GENESIS)?.event, { kind: "winner" });
    assert.deepEqual(readdirSync(dir), ["000000000001.entry"]);
    writeFileSync(join(dir, ".pending-interrupted"), '{"broken":true');
    assert.equal(journal.lastIndex(), 1);
    assert.equal(journal.read(2, entry.hash), undefined);
    assert.throws(() => journal.read(1, "wrong-previous"), /前序摘要/);
    const recovery = join(dir, "recovery");
    const original = new Workbench(recovery);
    original.registerLayout(layout());
    original.registerLayout(layout(2));
    rmSync(join(recovery, "000000000001.entry"));
    assert.throws(() => new Workbench(recovery), /缺少第 1 项/);
});
test("日志内容损坏后停止启动，历史不会被覆盖或静默丢弃", t => {
    const dir = directory(t);
    new Workbench(dir).registerLayout(layout());
    const entry = join(dir, "000000000001.entry");
    const original = readFileSync(entry, "utf8");
    const changed = original.replace('"maxShift":3', '"maxShift":1');
    assert.notEqual(changed, original);
    writeFileSync(entry, changed);
    assert.throws(() => new Workbench(dir), /内容摘要不一致/);
    assert.equal(readFileSync(entry, "utf8"), changed);
});
