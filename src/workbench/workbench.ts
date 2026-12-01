import { ContractError, conflict, digest, id, missing, object } from "../contract.js";
import { DEFAULT_BUDGET, readKernel } from "../operator/execute.js";
import type { Budget } from "../operator/execute.js";
import { layoutKey, readLayout, readRef } from "../operator/layout.js";
import { profile } from "../operator/profile.js";
import type { Layout } from "../operator/layout.js";
import { activate, getLayout, readActivation, readCertificate, releaseUsable } from "../release/catalog.js";
import type { Release } from "../release/catalog.js";
import { characterize, readSuite } from "../release/suite.js";
import type { Suite, SuiteSummary } from "../release/suite.js";
import { qualify } from "../release/verify.js";
import type { Qualification } from "../release/verify.js";
import { executeBatch, readPages, readRun, runHeader } from "./batch.js";
import type { Run, RunHeader } from "./batch.js";
import { replayRun } from "./replay.js";
import { checkReview, readReview, reviewKey, reviewQueue } from "./review.js";
import type { ReviewInput } from "./review.js";
import { GENESIS, Journal } from "./journal.js";

interface RegisteredSuite {
  suite: Suite;
  summary: SuiteSummary;
}

type Event =
  | { type: "layout"; layout: Layout }
  | { type: "suite"; registered: RegisteredSuite }
  | { type: "qualification"; report: Qualification }
  | { type: "release"; release: Release }
  | { type: "run"; run: Run }
  | { type: "review"; review: ReviewInput };

interface Change<T> {
  result: T;
  event?: Event;
}

type Registration<T> = { data: T; replay: boolean };

export class Workbench {
  private readonly layouts = new Map<string, Layout>();
  private readonly suites = new Map<string, RegisteredSuite>();
  private readonly reports = new Map<string, Qualification>();
  private readonly releases = new Map<string, Release[]>();
  private readonly runs = new Map<string, Run>();
  private readonly reviews = new Map<string, Map<string, ReviewInput>>();
  private readonly journal: Journal<Event>;
  private readonly budget: Readonly<Budget>;
  private index = 0;
  private previous = GENESIS;

  constructor(directory: string, budget: Readonly<Budget> = DEFAULT_BUDGET) {
    this.budget = { ...budget };
    this.journal = new Journal<Event>(directory);
    this.refresh();
  }

  private refresh(): void {
    const last = this.journal.lastIndex();
    if (last < this.index) {
      this.broken("已加载的记录尾部消失");
    }
    if (this.index < last) {
      // 另一进程的硬链接可能刚可见。应在返回读取或重试结果前确保目录已同步。
      this.journal.ensureDurable();
    }
    while (this.index < last) {
      const entry = this.journal.read(this.index + 1, this.previous);
      if (!entry) {
        this.broken(`记录序列缺少第 ${this.index + 1} 项`);
      }
      this.apply(entry.event);
      this.index = entry.index;
      this.previous = entry.hash;
    }
  }

  private broken(message: string): never {
    throw new ContractError("ledger_damaged", message, 503);
  }

  private apply(event: Event): void {
    switch (event.type) {
      case "layout": {
        const key = layoutKey(event.layout);
        if (this.layouts.has(key)) {
          this.broken("版式修订重复入账");
        }
        this.layouts.set(key, event.layout);
        return;
      }
      case "suite": {
        const { registered } = event;
        if (this.suites.has(registered.suite.id) || !this.layouts.has(layoutKey(registered.suite.layout))) {
          this.broken("校验集重复或缺少版式");
        }
        this.suites.set(registered.suite.id, registered);
        return;
      }
      case "qualification": {
        const { report } = event;
        const suite = this.suites.get(report.suite.id);
        if (this.reports.has(report.certificate) || !suite || suite.summary.fingerprint !== report.suite.fingerprint) {
          this.broken("校验证明重复或校验集引用无效");
        }
        this.reports.set(report.certificate, report);
        return;
      }
      case "release": {
        const { release } = event;
        const history = this.releases.get(release.layout.id) ?? [];
        const report = this.reports.get(release.certificate);
        if (release.generation !== history.length + 1 || !report?.passed
            || layoutKey(report.layout) !== layoutKey(release.layout)) {
          this.broken("发布记录缺代或未引用有效证明");
        }
        history.push(release);
        this.releases.set(release.layout.id, history);
        return;
      }
      case "run": {
        const { run } = event;
        if (this.runs.has(run.id) || !this.layouts.has(layoutKey(run.layout))) {
          this.broken("批次重复或引用缺失版式");
        }
        if (run.generation !== null) {
          const source = this.releases.get(run.layout.id)?.[run.generation - 1];
          if (!source || source.certificate !== run.certificate || source.layout.revision !== run.layout.revision) {
            this.broken("批次引用的发布代与证据不一致");
          }
        }
        this.runs.set(run.id, run);
        return;
      }
      case "review": {
        const { review } = event;
        const run = this.runs.get(review.run);
        const entries = this.reviews.get(review.run) ?? new Map<string, ReviewInput>();
        const key = reviewKey(review);
        if (!run || entries.has(key)) {
          this.broken("人工确认重复或缺少在线批次");
        }
        checkReview(run, getLayout(this.layouts, run.layout), review);
        entries.set(key, review);
        this.reviews.set(review.run, entries);
        return;
      }
      default:
        this.broken("无法识别记录类型");
    }
  }

  private transact<T>(decide: () => Change<T>): T {
    for (let attempt = 0; attempt < 8; attempt++) {
      this.refresh();
      const { result, event } = decide();
      if (!event) {
        return structuredClone(result);
      }
      const written = this.journal.append(this.index + 1, this.previous, event);
      if (written) {
        this.apply(written.event);
        this.index = written.index;
        this.previous = written.hash;
        return structuredClone(result);
      }
    }
    throw new ContractError("ledger_busy", "记录争用，请用同一输入重试", 503);
  }

  registerLayout(value: unknown): Registration<Layout> {
    const layout = readLayout(value);
    return this.transact(() => {
      const current = this.layouts.get(layoutKey(layout));
      if (current && digest(current) !== digest(layout)) {
        conflict("已登记版式修订内容不同");
      }
      return {
        result: { data: current ?? layout, replay: Boolean(current) },
        event: current ? undefined : { type: "layout", layout },
      };
    });
  }

  layout(idValue: string, revision: number): Layout {
    this.refresh();
    return structuredClone(getLayout(this.layouts, readRef({ id: idValue, revision })));
  }

  registerSuite(value: unknown): Registration<SuiteSummary> {
    const suite = readSuite(value);
    return this.transact(() => {
      const current = this.suites.get(suite.id);
      const summary = characterize(suite, getLayout(this.layouts, suite.layout));
      if (current && current.summary.fingerprint !== summary.fingerprint) {
        conflict("校验集标识已经指向其他内容");
      }
      return {
        result: { data: current?.summary ?? summary, replay: Boolean(current) },
        event: current ? undefined : { type: "suite", registered: { suite, summary } },
      };
    });
  }

  suite(suiteId: string): SuiteSummary {
    this.refresh();
    const registered = this.suites.get(id(suiteId, "suite"));
    if (!registered) {
      missing("未登记该校验集");
    }
    return structuredClone(registered.summary);
  }

  verify(value: unknown): Registration<Qualification> {
    const row = object(value, "qualification", ["suite", "kernel"]);
    const suiteId = id(row.suite, "suite");
    const kernel = readKernel(row.kernel);
    return this.transact(() => {
      const registered = this.suites.get(suiteId);
      if (!registered) {
        missing("未登记该校验集");
      }
      const layout = getLayout(this.layouts, registered.suite.layout);
      const report = qualify(registered.suite, registered.summary, layout, kernel, this.budget);
      const current = this.reports.get(report.certificate);
      return {
        result: { data: current ?? report, replay: Boolean(current) },
        event: current ? undefined : { type: "qualification", report },
      };
    });
  }

  qualification(certificate: string): Qualification {
    this.refresh();
    const value = this.reports.get(readCertificate(certificate));
    if (!value) {
      missing("未登记该校验证明");
    }
    return structuredClone(value);
  }

  publish(value: unknown): Registration<Release> {
    const input = readActivation(value);
    return this.transact<Registration<Release>>(() => {
      const history = this.releases.get(input.layout.id) ?? [];
      const prior = history[input.generation];
      if (prior && prior.certificate === input.certificate && layoutKey(prior.layout) === layoutKey(input.layout)) {
        return { result: { data: prior, replay: true } };
      }
      getLayout(this.layouts, input.layout);
      const report = this.reports.get(input.certificate);
      const release = activate(history.at(-1), input, report, this.budget);
      return { result: { data: release, replay: false }, event: { type: "release", release } };
    });
  }

  releaseHistory(layoutId: string, limit: number, before: number | null): Release[] {
    this.refresh();
    const entries = this.releases.get(id(layoutId, "layout")) ?? [];
    const end = before === null ? entries.length : Math.min(before - 1, entries.length);
    return structuredClone(entries.slice(Math.max(0, end - limit), end).reverse());
  }

  profile(value: unknown) {
    const request = object(value, "profile", ["layout", "pages"]);
    const layout = readRef(request.layout);
    const pages = readPages(request.pages);
    this.refresh();
    return profile(getLayout(this.layouts, layout), pages, this.budget);
  }

  submit(value: unknown): Registration<RunHeader> {
    const request = readRun(value);
    const fingerprint = digest(request);
    return this.transact<Registration<RunHeader>>(() => {
      const prior = this.runs.get(request.id);
      if (prior) {
        if (prior.inputDigest !== fingerprint) {
          conflict("批次标识已经绑定其他输入");
        }
        return { result: { data: runHeader(prior), replay: true } };
      }
      let kernel = request.kernel;
      let release: Release | null = null;
      let layout: Layout;
      if (typeof request.target === "string") {
        release = this.releases.get(request.target)?.at(-1) ?? null;
        if (!release) {
          missing("该版式没有已发布修订");
        }
        if (request.requestedGeneration !== null && request.requestedGeneration !== release.generation) {
          conflict("在线批次引用的发布代已切换");
        }
        releaseUsable(release, this.budget);
        layout = getLayout(this.layouts, release.layout);
        kernel = release.kernel;
      } else {
        layout = getLayout(this.layouts, request.target);
      }
      const run = executeBatch(request, layout, kernel, release, this.budget);
      return { result: { data: runHeader(run), replay: false }, event: { type: "run", run } };
    });
  }

  replay(value: unknown) {
    const request = readRun(value);
    this.refresh();
    const run = this.requireRun(request.id);
    return replayRun(run, request, getLayout(this.layouts, run.layout), this.budget);
  }

  submitReview(value: unknown): Registration<ReviewInput> {
    const input = readReview(value);
    return this.transact(() => {
      const run = this.requireRun(input.run);
      const prior = this.reviews.get(run.id)?.get(reviewKey(input));
      if (prior && digest(prior) !== digest(input)) {
        conflict("该题已有人工确认");
      }
      if (!prior) {
        checkReview(run, getLayout(this.layouts, run.layout), input);
      }
      return {
        result: { data: prior ?? input, replay: Boolean(prior) },
        event: prior ? undefined : { type: "review", review: input },
      };
    });
  }

  queue(runId: string, offset: number, limit: number, pendingOnly: boolean) {
    this.refresh();
    const run = this.requireRun(runId);
    return structuredClone(reviewQueue(run, this.reviews.get(run.id) ?? new Map(), offset, limit, pendingOnly));
  }

  private requireRun(runId: string): Run {
    const result = this.runs.get(id(runId, "run"));
    if (!result) {
      missing("未找到该批次");
    }
    return result;
  }

  run(runId: string): RunHeader {
    this.refresh();
    return structuredClone(runHeader(this.requireRun(runId)));
  }

  page(runId: string, pageId: string) {
    this.refresh();
    const safePageId = id(pageId, "page");
    const result = this.runs.get(id(runId, "run"))?.pages.find(page => page.id === safePageId);
    if (!result) {
      missing("未找到该批次的页面证据");
    }
    return structuredClone(result);
  }
}
