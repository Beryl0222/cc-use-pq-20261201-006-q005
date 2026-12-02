import { PROBABILITY_SCALE } from "./kernels.js";
function mean(count, sum) {
    if (!count) {
        return null;
    }
    return sum / count / PROBABILITY_SCALE;
}
export function roundScore(value) {
    return Math.round(value * 1_000_000) / 1_000_000;
}
export function evidence(choiceId, window, pool) {
    const coreMean = mean(pool.core.count, pool.core.sum);
    const ringMean = mean(pool.ring.count, pool.ring.sum);
    return {
        id: choiceId,
        coreValid: pool.core.count,
        coreSize: window.coreSize,
        ringValid: pool.ring.count,
        ringSize: window.ringSize,
        coreMean,
        ringMean,
        score: coreMean === null || ringMean === null ? null : roundScore(Math.max(0, coreMean - ringMean)),
    };
}
export function decide(question, rule, choices) {
    const reasons = new Set();
    const marked = [];
    for (const choice of choices) {
        if (choice.score === null || choice.coreValid / choice.coreSize < rule.minCoverage
            || choice.ringValid / choice.ringSize < rule.minCoverage) {
            reasons.add("coverage");
        }
        else if (choice.score >= rule.markAbove) {
            marked.push(choice);
        }
        else if (choice.score > rule.clearBelow) {
            reasons.add("uncertain");
        }
    }
    if (marked.length > question.maxMarks) {
        reasons.add("too_many_marks");
    }
    if (question.maxMarks === 1 && marked.length === 1) {
        const best = marked[0];
        const nearest = Math.max(0, ...choices.filter(choice => choice !== best).map(choice => choice.score ?? 0));
        if (roundScore(best.score - nearest) < rule.singleMargin) {
            reasons.add("close_single");
        }
    }
    if (reasons.size) {
        return { id: question.id, kind: "review", reasons: [...reasons], marks: [], choices };
    }
    return {
        id: question.id,
        kind: marked.length ? "marked" : "blank",
        reasons: [],
        marks: marked.map(choice => choice.id),
        choices,
    };
}
