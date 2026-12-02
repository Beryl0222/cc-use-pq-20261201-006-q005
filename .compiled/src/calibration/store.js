import { conflict, digest, missing } from "../contract.js";
import { CALIBRATION_VERSION } from "./bundle.js";
/**
 * 同一底纹的校准代：换底纹或重做校准都会产生新激活；
 * 历史批次固定引用激活时的校准摘要，不能借当下最合适的校准回写旧结论。
 */
export class CalibrationStore {
    bundles = new Map();
    qualifications = new Map();
    /** 底纹 -> 激活序列（旧激活保留以便审计）。 */
    activations = new Map();
    registerBundle(bundle) {
        if (this.bundles.has(bundle.digest)) {
            return;
        }
        const sameId = [...this.bundles.values()].find(item => item.id === bundle.id);
        if (sameId && sameId.digest !== bundle.digest) {
            conflict("校准标识已经指向其他内容");
        }
        this.bundles.set(bundle.digest, bundle);
    }
    registerQualification(report) {
        if (this.qualifications.has(report.certificate)) {
            return;
        }
        const bundle = this.bundles.get(report.calibrationDigest);
        if (!bundle) {
            missing("校验证明引用的校准包尚未登记");
        }
        this.qualifications.set(report.certificate, report);
    }
    requireBundle(digestValue) {
        const bundle = this.bundles.get(digestValue);
        if (!bundle) {
            missing("未登记该背景校准");
        }
        return bundle;
    }
    activate(certificate, when) {
        const report = this.qualifications.get(certificate);
        if (!report || !report.passed) {
            conflict("该背景校准缺少通过的独立验证证明");
        }
        if (report.version !== CALIBRATION_VERSION) {
            conflict("校准规则版本已变化，需要重新标定");
        }
        const bundle = this.requireBundle(report.calibrationDigest);
        if (digest(bundle.policy) !== digest(report.policy)) {
            conflict("发布策略与验证时不一致，需要重新验证");
        }
        const history = this.activations.get(bundle.shading) ?? [];
        const activation = {
            calibrationId: bundle.id,
            calibrationDigest: bundle.digest,
            shading: bundle.shading,
            certificate,
            activatedAt: when,
        };
        history.push(activation);
        this.activations.set(bundle.shading, history);
        return activation;
    }
    /** 当前在线校准；历史批次应直接保存校准摘要，不依赖“当前”指针。 */
    activeFor(shading) {
        const history = this.activations.get(shading);
        if (!history || !history.length) {
            return null;
        }
        return this.requireBundle(history[history.length - 1].calibrationDigest);
    }
    activationHistory(shading) {
        return this.activations.get(shading) ?? [];
    }
}
