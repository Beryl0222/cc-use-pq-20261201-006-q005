/** 控制块仿射拟合残差超过该值视为曝光不可信。 */
export const MAX_CONTROL_RMSE = 1;
/** 至少要跨越的标称灰阶范围，否则控制块没有辨识力。 */
export const MIN_LEVEL_SPREAD = 0.5;
function fitAffine(known, observed) {
    const n = known.length;
    const meanKnown = known.reduce((a, b) => a + b, 0) / n;
    const meanObserved = observed.reduce((a, b) => a + b, 0) / n;
    let cov = 0;
    let variance = 0;
    for (let i = 0; i < n; i++) {
        const dx = observed[i] - meanObserved;
        cov += (known[i] - meanKnown) * dx;
        variance += dx * dx;
    }
    const scale = variance === 0 ? 0 : cov / variance;
    const shift = meanKnown - scale * meanObserved;
    let squareError = 0;
    for (let i = 0; i < n; i++) {
        const residual = known[i] - (scale * observed[i] + shift);
        squareError += residual * residual;
    }
    return { scale, shift, rmse: Math.sqrt(squareError / n) };
}
function channelValues(blocks, pick) {
    return blocks.map(pick);
}
/**
 * 用灰阶控制块解析一次扫描曝光。同一页上共用控制块的题必须复用这一次解释，
 * 因此每个 PairedPage 只构造一个 ExposureModel，不允许逐题挑选响应。
 */
export function resolveExposure(page) {
    const blocks = page.blocks;
    const levels = blocks.map(block => block.level);
    const levelMin = Math.min(...levels);
    const levelMax = Math.max(...levels);
    const observedMain = channelValues(blocks, block => block.main);
    const observedControl = channelValues(blocks, block => block.control);
    const observedMin = Math.min(...observedMain);
    const observedMax = Math.max(...observedMain);
    const observed = observedMain.reduce((a, b) => a + b, 0) / observedMain.length;
    const main = fitAffine(levels, observedMain);
    const control = fitAffine(levels, observedControl);
    let status = "ok";
    let reason = null;
    if (new Set(levels).size < 2 || levelMax - levelMin < MIN_LEVEL_SPREAD) {
        status = "control_insufficient";
        reason = "控制块标称灰阶范围不足，无法解释曝光";
    }
    else if (main.scale <= 0 || control.scale <= 0) {
        status = "control_insufficient";
        reason = "控制块响应随灰阶非单调或零方差，曝光解释无效";
    }
    else if (main.rmse > MAX_CONTROL_RMSE || control.rmse > MAX_CONTROL_RMSE) {
        status = "control_insufficient";
        reason = "控制块实测响应与灰阶关系残差过大";
    }
    if (status !== "ok") {
        return {
            status, reason, observed: null, observedMin: null, observedMax: null,
            levelMin: null, levelMax: null, main: null, control: null,
        };
    }
    return {
        status,
        reason,
        observed,
        observedMin,
        observedMax,
        levelMin,
        levelMax,
        main,
        control,
    };
}
export function applyAffine(affine, value) {
    return affine.scale * value + affine.shift;
}
/**
 * 把整页两通道映射到标称灰阶。控制块不足时仍返回结果但保留 status，
 * 由调用方决定整页走人工，而不是静默使用未标定的数值。
 */
export function normalizePage(page) {
    const exposure = resolveExposure(page);
    const size = page.width * page.height;
    const main = new Array(size);
    const control = new Array(size);
    if (exposure.status !== "ok") {
        main.fill(null);
        control.fill(null);
        return { page, exposure, main, control };
    }
    for (let i = 0; i < size; i++) {
        const rawMain = page.main[i];
        const rawControl = page.control[i];
        main[i] = rawMain === null ? null : applyAffine(exposure.main, rawMain);
        control[i] = rawControl === null ? null : applyAffine(exposure.control, rawControl);
    }
    return { page, exposure, main, control };
}
