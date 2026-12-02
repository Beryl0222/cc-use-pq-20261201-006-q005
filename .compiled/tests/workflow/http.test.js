import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { layout, packet, page, ref, request, sampleSet } from "../scenarios.js";
import { launch } from "../service.js";
test("公开入口拒绝错误编码，并把二进制和 JSON 输入归到同一批次", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mark-http-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const server = await launch(dir);
    t.after(server.close);
    const { origin } = server;
    const l = layout();
    assert.equal((await request(origin, "/layouts", l)).status, 201);
    assert.equal((await request(origin, "/layouts", l)).status, 200);
    const previewPage = page(l, "p", { masks: ["B"], marks: ["C"] });
    previewPage.logits[0] = -0.251999999;
    const input = { id: "same", mode: "preview", layout: ref(l), kernel: "striped", pages: [previewPage] };
    const badMedia = await fetch(origin + "/v1/runs", { method: "POST", body: "anything" });
    assert.equal(badMedia.status, 415);
    const broken = await fetch(origin + "/v1/runs", {
        method: "POST",
        body: Uint8Array.of(123, 0xc3, 0x28, 125),
        headers: { "content-type": "application/json" },
    });
    assert.equal(broken.status, 400);
    assert.equal((await broken.json()).error, "invalid_json");
    const data = packet(input);
    const truncated = await request(origin, "/runs", data.subarray(0, data.length - 4));
    assert.equal(truncated.status, 400);
    assert.equal(truncated.value.error, "invalid_packet");
    const invalid = Buffer.from(data);
    invalid.writeUInt32LE(0x7fc00001, 8 + data.readUInt32LE(4));
    const wrongNaN = await request(origin, "/runs", invalid);
    assert.equal(wrongNaN.status, 422);
    assert.equal((await request(origin, "/runs/same")).status, 404);
    const packed = await request(origin, "/runs", data);
    const json = await request(origin, "/runs", input);
    assert.equal(packed.status, 201);
    assert.equal(json.status, 200);
    assert.equal(json.value.replay, true);
    assert.deepEqual(packed.value.data, json.value.data);
    const pageResponse = await request(origin, "/runs/same/pages/p");
    assert.equal(pageResponse.value.kernel, "striped");
    assert.equal(pageResponse.value.questions[0].choices[1].coreValid, 0);
    assert.deepEqual(pageResponse.value.questions[1].marks, ["C"]);
    assert.equal((await request(origin, "/runs/same/reviews")).status, 409);
    assert.equal((await request(origin, "/replays", data)).value.matches, true);
    assert.equal((await request(origin, "/runs/not-found")).status, 404);
});
test("两个服务实例对同一发布代串行承诺，查询分页保留相同历史", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mark-concurrent-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const first = await launch(dir);
    const second = await launch(dir);
    t.after(first.close);
    t.after(second.close);
    const l1 = layout(1);
    const l2 = layout(2);
    for (const l of [l1, l2]) {
        assert.equal((await request(first.origin, "/layouts", l)).status, 201);
        const suite = sampleSet(l, `suite-${l.revision}`);
        assert.equal((await request(second.origin, "/suites", suite)).status, 201);
    }
    const candidate = await Promise.all([first, second].map(async (server, index) => {
        const response = await request(server.origin, "/qualifications", { suite: `suite-${index + 1}`, kernel: "auto" });
        assert.equal(response.status, 201);
        assert.ok(response.value.data.passed);
        return response.value.data;
    }));
    const tried = await Promise.all([first, second].map((server, index) => request(server.origin, "/releases", {
        layout: candidate[index].layout,
        certificate: candidate[index].certificate,
        generation: 0,
    })));
    assert.deepEqual(tried.map(item => item.status).sort(), [201, 409]);
    const winner = tried.findIndex(item => item.status === 201);
    const lost = candidate[1 - winner];
    const advanced = await request(first.origin, "/releases", {
        layout: lost.layout, certificate: lost.certificate, generation: 1,
    });
    assert.equal(advanced.status, 201);
    const current = await request(second.origin, "/releases/desk?limit=1");
    assert.equal(current.value.nextBefore, 2);
    assert.equal(current.value.releases[0].certificate, lost.certificate);
    const history = await request(second.origin, "/releases/desk?limit=1&before=2");
    assert.equal(history.value.nextBefore, null);
    assert.equal(history.value.releases[0].certificate, candidate[winner].certificate);
    assert.equal((await request(second.origin, "/releases/desk?limit=1&limit=2")).status, 422);
});
