import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layout, packet, page, ref, request, sampleSet } from "../scenarios.js";
import { launch } from "../service.js";
const directory = await mkdtemp(join(tmpdir(), "mark-accept-"));
let server;
try {
    server = await launch(directory, "dist/transport/main.js");
    let origin = server.origin;
    const l = layout();
    assert.equal((await request(origin, "/layouts", l)).status, 201);
    const examples = sampleSet(l, "operator-release");
    assert.equal((await request(origin, "/suites", examples)).status, 201);
    const evidence = await request(origin, "/qualifications", { suite: examples.id, kernel: "auto" });
    assert.equal(evidence.status, 201);
    assert.equal(evidence.value.data.passed, true);
    assert.equal(Object.values(evidence.value.data.groups).length, 3);
    const released = await request(origin, "/releases", {
        layout: ref(l), certificate: evidence.value.data.certificate, generation: 0,
    });
    assert.equal(released.status, 201);
    const input = {
        id: "acceptance-live",
        mode: "live",
        layout: l.id,
        generation: 1,
        pages: [page(l, "page-1", { marks: ["A"], masks: ["D"] })],
    };
    const submitted = await request(origin, "/runs", packet(input));
    assert.equal(submitted.status, 201);
    assert.equal(submitted.value.data.generation, 1);
    assert.deepEqual(submitted.value.data.outcomes, { marked: 1, blank: 0, review: 1 });
    const queued = await request(origin, "/runs/acceptance-live/reviews?state=pending");
    assert.equal(queued.value.items[0].question, "q2");
    const decided = await request(origin, "/reviews", {
        run: input.id, page: "page-1", question: "q2", reviewer: "local",
        kind: "marked", marks: ["D"], evidence: queued.value.items[0].evidence,
    });
    assert.equal(decided.status, 201);
    await server.close();
    server = await launch(directory, "dist/transport/main.js");
    origin = server.origin;
    const replayed = await request(origin, "/runs", input);
    assert.equal(replayed.status, 200);
    assert.deepEqual(replayed.value.data, submitted.value.data);
    const inspected = await request(origin, "/runs/acceptance-live/pages/page-1");
    assert.equal(inspected.value.questions[1].kind, "review");
    const effective = await request(origin, "/runs/acceptance-live/reviews");
    assert.deepEqual(effective.value.outcomes, { marked: 2, blank: 0, review: 0 });
    const audit = await request(origin, "/replays", input);
    assert.equal(audit.value.matches, true);
    console.log("标记热图服务已验证校验组、发布、二进制批次、人工确认、重启与证据复算");
}
finally {
    try {
        await server?.close();
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
}
