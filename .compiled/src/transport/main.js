import { resolve } from "node:path";
import { integer } from "../contract.js";
import { DEFAULT_BUDGET } from "../operator/execute.js";
import { Workbench } from "../workbench/workbench.js";
import { createHttpService } from "./http.js";
function setting(name, fallback, min, max) {
    const input = process.env[name];
    return input === undefined ? fallback : integer(/^\d+$/.test(input) ? Number(input) : NaN, name, min, max);
}
const port = setting("MARK_PORT", 4310, 0, 65535);
const directory = resolve(process.env.MARK_LEDGER ?? "mark-ledger");
const budget = {
    scratchBytes: setting("MARK_SCRATCH_BYTES", DEFAULT_BUDGET.scratchBytes, 0, 64 * 1024 * 1024),
    visits: setting("MARK_WORK_UNITS", DEFAULT_BUDGET.visits, 1, 16_000_000),
};
const server = createHttpService(new Workbench(directory, budget));
server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address === "object") {
        console.log(`标记热图服务 http://127.0.0.1:${address.port}`);
    }
});
for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
        server.close(error => {
            if (error) {
                console.error(error);
                process.exitCode = 1;
            }
        });
    });
}
