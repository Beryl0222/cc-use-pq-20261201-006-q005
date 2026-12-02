import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { ContractError, digest } from "../contract.js";
export const GENESIS = "0".repeat(64);
const ENTRY_NAME = /^(\d{12})\.entry$/;
function errno(error, code) {
    return error?.code === code;
}
function damaged(message) {
    throw new ContractError("ledger_damaged", message, 503);
}
export class Journal {
    directory;
    constructor(directory) {
        this.directory = directory;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    file(index) {
        return join(this.directory, String(index).padStart(12, "0") + ".entry");
    }
    ensureDurable() {
        const directory = openSync(this.directory, "r");
        try {
            fsyncSync(directory);
        }
        finally {
            closeSync(directory);
        }
    }
    lastIndex() {
        let last = 0;
        for (const name of readdirSync(this.directory)) {
            const match = ENTRY_NAME.exec(name);
            if (match) {
                const position = Number(match[1]);
                if (position === 0) {
                    damaged("记录目录包含无效序号");
                }
                last = Math.max(last, position);
            }
        }
        return last;
    }
    read(index, previous) {
        let raw;
        try {
            raw = readFileSync(this.file(index), "utf8");
        }
        catch (error) {
            if (errno(error, "ENOENT")) {
                return undefined;
            }
            throw error;
        }
        let record;
        try {
            record = JSON.parse(raw);
            if (!record || record.version !== 1 || record.index !== index || record.previous !== previous
                || !record.event || typeof record.event !== "object" || typeof record.hash !== "string") {
                damaged(`记录第 ${index} 项的格式或前序摘要有误`);
            }
            const { hash, ...body } = record;
            if (digest(body) !== hash) {
                damaged(`记录第 ${index} 项的内容摘要不一致`);
            }
        }
        catch (error) {
            if (error instanceof ContractError) {
                throw error;
            }
            damaged(`记录第 ${index} 项无法解码`);
        }
        return record;
    }
    append(index, previous, event) {
        if (!Number.isSafeInteger(index) || index < 1 || index >= 1_000_000_000_000) {
            throw new ContractError("ledger_capacity", "记录序号超出支持范围", 503);
        }
        const body = { version: 1, index, previous, event };
        const record = { ...body, hash: digest(body) };
        const staged = join(this.directory, `.pending-${randomUUID()}`);
        const fd = openSync(staged, "wx", 0o600);
        try {
            try {
                writeFileSync(fd, JSON.stringify(record) + "\n", "utf8");
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            try {
                // 只能由一个进程占据下一序号，其他提交者须读取获胜记录后重新判断。
                linkSync(staged, this.file(index));
            }
            catch (error) {
                if (errno(error, "EEXIST")) {
                    return undefined;
                }
                throw error;
            }
            this.ensureDurable();
            return record;
        }
        finally {
            try {
                unlinkSync(staged);
            }
            catch (error) {
                if (!errno(error, "ENOENT")) {
                    throw error;
                }
            }
        }
    }
}
