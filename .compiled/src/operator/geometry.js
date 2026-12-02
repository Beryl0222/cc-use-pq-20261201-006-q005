import { area, expand } from "./layout.js";
function clipped(rect, page) {
    function bound(value, offset, limit) {
        return Math.max(0, Math.min(limit, value + offset));
    }
    return {
        x0: bound(rect.x0, page.dx, page.width),
        x1: bound(rect.x1, page.dx, page.width),
        y0: bound(rect.y0, page.dy, page.height),
        y1: bound(rect.y1, page.dy, page.height),
    };
}
function bandParts(core, outer) {
    return [
        { x0: outer.x0, x1: outer.x1, y0: outer.y0, y1: core.y0 },
        { x0: outer.x0, x1: outer.x1, y0: core.y1, y1: outer.y1 },
        { x0: outer.x0, x1: core.x0, y0: core.y0, y1: core.y1 },
        { x0: core.x1, x1: outer.x1, y0: core.y0, y1: core.y1 },
    ];
}
function windowFor(choice, page) {
    const outer = expand(choice.core, choice.border);
    const coreSize = area(choice.core);
    return {
        core: clipped(choice.core, page),
        outer: clipped(outer, page),
        ring: bandParts(choice.core, outer)
            .map(part => clipped(part, page))
            .filter(part => area(part) > 0),
        coreSize,
        ringSize: area(outer) - coreSize,
    };
}
export function geometry(layout, page) {
    const windows = layout.questions.map(question => question.choices.map(choice => windowFor(choice, page)));
    const flat = windows.flat();
    return {
        windows,
        sparseVisits: flat.reduce((sum, window) => sum + area(window.outer), 0),
        integralVisits: page.width * page.height + flat.length * 8,
        integralBytes: (page.width + 1) * (page.height + 1) * 12,
    };
}
