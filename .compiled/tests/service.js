import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
const READY = /http:\/\/127\.0\.0\.1:(\d+)\n/;
function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve();
    }
    const closed = once(child, "close");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    return closed.finally(() => clearTimeout(timer));
}
export async function launch(directory, entry = ".compiled/src/transport/main.js") {
    const child = spawn(process.execPath, [resolve(entry)], {
        env: {
            ...process.env,
            MARK_PORT: "0",
            MARK_LEDGER: directory,
            MARK_SCRATCH_BYTES: String(4 * 1024 * 1024),
            MARK_WORK_UNITS: "4000000",
        },
        stdio: "pipe",
    });
    let logs = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { logs += chunk; });
    child.stdout.setEncoding("utf8");
    const origin = await new Promise((resolve, reject) => {
        let text = "";
        const deadline = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("服务启动超时 " + logs));
        }, 5000);
        child.once("error", error => {
            clearTimeout(deadline);
            reject(error);
        });
        child.once("exit", code => {
            clearTimeout(deadline);
            reject(new Error(`服务提前退出 ${code} ${logs}`));
        });
        child.stdout.on("data", (chunk) => {
            text += chunk;
            const match = READY.exec(text);
            if (match) {
                clearTimeout(deadline);
                resolve(`http://127.0.0.1:${match[1]}`);
            }
        });
    });
    return { origin, close: () => stop(child) };
}
