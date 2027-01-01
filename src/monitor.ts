import type { Delta, Path, ServerAPI, Unsubscribes } from "@signalk/server-api";
import type { PluginConfig } from "./config";
import { type ChartBoxView, withBoxReason } from "./engine/chart-box";
import { buildEnvelope, ENVELOPE_DEADBAND, EnvelopeTracker } from "./engine/envelope";
import type { LookaheadInputs, LookaheadResult, NavState, Sample } from "./engine/lookahead";
import type { Zone } from "./engine/mooring";
import { suppress } from "./engine/mooring";
import { GroundingDetector } from "./engine/grounding-detect";
import { Hysteresis } from "./engine/hysteresis";
import { degraded, escapeFor, evaluateLookahead, freshValue } from "./engine/lookahead";
import { notificationFor, notificationKey, NOTIFY_REFRESH_MS } from "./engine/notify";
import type { LonLat } from "./foundation/geo";
import type { RawSounding } from "./livechart/soundings";
import { PATHS, publishable } from "./foundation/state";
import type { FetchLike } from "./model/fmi";
import type { IntegrityResult } from "./model/integrity";
import { IntegrityMonitor } from "./model/integrity";
import type { AreaLevels } from "./model/level-regimes";
import type { WaterLevel } from "./model/uncertainty";
import type { VesselModel } from "./model/vessel";
import type { ChartIndex } from "./spatial/chart-index";
import { noIndexReason } from "./box-status";
import { licenceNotes } from "./ingest/advisory";
import type { WaterLevelStatus } from "./water-level-service";
import { WaterLevelService } from "./water-level-service";
import { ChangeNotifier, groundingNotification, integrityUpdate } from "./notifications";
import { INPUT_PATHS, NavInputs, sampleTime, soundedDepth, vesselOf } from "./nav-inputs";
import type { Clock } from "./clock";
import { onMonotonic, SYSTEM_CLOCK } from "./clock";
import { ClockCheck, DATETIME_PATH } from "./clock-check";
import { EscapeSearch } from "./escape-search";
import {
  LIVENESS,
  publishUnits,
  StatusReporter,
  StepGuard,
  tickStatus,
  ValuePublisher
} from "./tick-publisher";

/**
 * Signal K wiring for the look-ahead: keeps the latest navigation inputs,
 * runs the engine once a second and publishes its deltas and notification.
 */

type App = Pick<
  ServerAPI,
  | "subscriptionmanager"
  | "handleMessage"
  | "getSelfPath"
  | "setPluginStatus"
  | "setPluginError"
  | "error"
>;

/** A tick whose state was not decided: the escape search stops and drops a queued search. */
const UNDECIDED = { state: "unknown", escapable: false } as const;

export class Monitor {
  private readonly inputs = new NavInputs();
  readonly nav: NavState = this.inputs.nav;
  readonly envelope = new EnvelopeTracker();
  last: LookaheadResult;
  /** Epoch ms when the engine entered its current state. */
  since: number;
  vesselNotes: string[] = [];
  private timer: unknown;
  private readonly unsubscribes: Unsubscribes = [];
  /** The server does not merge overlapping subscriptions: each would deliver a delta again. */
  private readonly subscribed = new Set<string>();
  private readonly steps: StepGuard;
  /** The water level service, read by the planning API for another index's datums. */
  readonly levels: WaterLevelService;
  private readonly integrity = new IntegrityMonitor();
  private readonly clockCheck: ClockCheck;
  integrityResult?: IntegrityResult;
  private readonly notifier: ChangeNotifier;
  /** notifications.grounding is first written when the detector fires, never before. */
  private everGrounded = false;
  /** The last tick that checked the chart, before the mooring zones acted on it. */
  private checked?: LookaheadResult;
  /** The warn or alarm that stands: this tick's, or that of `checked` when this one checked nothing. */
  private warned?: LookaheadResult;
  private readonly grounding?: GroundingDetector;
  zones: Zone[] = [];
  private readonly watchers: {
    paths: Set<string>;
    fn: (path: string, value: unknown, at: number) => void;
  }[] = [];
  private readonly hysteresis: Hysteresis;
  private readonly escape: EscapeSearch;
  /** The inputs of the last evaluation, which the escape search after it reuses. */
  private inputsAt?: { inputs: LookaheadInputs; now: number };
  private readonly values: ValuePublisher;
  private readonly status: StatusReporter;
  /** The chart box around the vessel, named in no-coverage reasons and the plugin status. */
  chartBox?: () => ChartBoxView;
  /**
   * Runs after each tick, on the inputs the integrity check read then: a watcher runs before its
   * delta is recorded, so it reads the previous fix.
   */
  afterTick?: () => void;

  constructor(
    private readonly app: App,
    private readonly pluginId: string,
    private readonly config: PluginConfig,
    private index: ChartIndex | undefined,
    private indexReason: string | undefined,
    private readonly clock: Clock = SYSTEM_CLOCK,
    fetch: FetchLike = globalThis.fetch
  ) {
    this.steps = new StepGuard((m) => app.error(m));
    this.levels = new WaterLevelService(config, index, fetch, () => clock.monotonic());
    this.clockCheck = new ClockCheck(clock);
    this.levels.clockOff = () => this.clockCheck.off();
    this.notifier = new ChangeNotifier(app, pluginId);
    if (config.groundingDetector) {
      this.grounding = new GroundingDetector(config.groundingDetector);
    }
    this.hysteresis = new Hysteresis(config.lookahead);
    this.values = new ValuePublisher(app, pluginId, LIVENESS);
    this.status = new StatusReporter(app);
    this.escape = new EscapeSearch(
      onMonotonic(clock),
      () => this.searchEscape(),
      (heading) =>
        this.values.send(
          [{ path: PATHS.escapeHeading, value: publishable(heading) }],
          clock.monotonic()
        )
    );
    this.last = this.contained(() => this.evaluate());
    this.since = clock.now();
  }

  /** Swaps in a rebuilt index; hysteresis and subscriptions carry over. */
  setIndex(index: ChartIndex): void {
    // The levels first: an index they cannot take is not used.
    this.levels.setIndex(index);
    this.index = index;
    this.indexReason = undefined;
  }

  /** Why there is still no index: being built or read, or failed. The state stays `off`. */
  noIndex(reason: string): void {
    this.indexReason = reason;
  }

  start(): void {
    this.subscribe([
      ...INPUT_PATHS,
      DATETIME_PATH,
      ...this.levels.paths(),
      ...(this.grounding?.paths() ?? []),
      ...this.watchers.flatMap((w) => [...w.paths])
    ]);
    publishUnits(this.app, this.pluginId);
    this.tick();
    this.timer = this.clock.setInterval(() => this.tick(), 1000);
  }

  stop(): void {
    if (this.timer !== undefined) {
      this.clock.clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const u of this.unsubscribes.splice(0)) {
      u();
    }
    this.subscribed.clear();
    this.levels.stop();
    this.escape.stop();
    // A raised integrity or grounding notification must not outlive the plugin.
    this.notifier.clear(PATHS.positionIntegrity, "UKC monitoring stopped");
    this.notifier.clear(PATHS.grounding, "UKC monitoring stopped");
  }

  onDelta(delta: Delta): void {
    const now = this.clock.now();
    for (const update of delta.updates) {
      if (!("values" in update)) {
        continue;
      }
      const at = sampleTime(update.timestamp, now);
      for (const pv of update.values) {
        this.record(pv.path, pv.value, at, update.$source);
      }
    }
  }

  private record(path: string, value: unknown, at: number, source: string | undefined): void {
    // A watcher's or the detector's throw never keeps an input from being recorded.
    this.guarded("grounding detector", () =>
      this.grounding?.record(path, value, at, this.clock.monotonic())
    );
    for (const w of this.watchers) {
      if (w.paths.has(path)) {
        this.guarded(`watcher of ${path}`, () => w.fn(path, value, at));
      }
    }
    if (!this.clockCheck.record(path, value) && !this.levels.record(path, value, at)) {
      this.inputs.record(path, value, at, source);
    }
  }

  /** The vessel as currently resolved from configuration and Signal K. */
  vessel(): VesselModel | undefined {
    const resolved = vesselOf(this.app, this.config.vessel);
    this.vesselNotes = resolved.notes;
    return resolved.vessel;
  }

  /**
   * Mooring zones act on the published state, after hysteresis: they change
   * the state, not P, so hysteresis would otherwise never let a warn go.
   */
  private suppressed(r: LookaheadResult): LookaheadResult {
    return suppress(r, {
      zones: this.zones,
      thresholds: this.config.lookahead.thresholds,
      certainWithin: this.config.lookahead.certainWithin,
      // Said by nothing yet right after a server start, where the boat lies at its berth.
      moored: (this.nav.state?.value ?? "moored") === "moored",
      depth: soundedDepth(this.nav, (s) => this.freshValue(s))
    });
  }

  /**
   * What to publish for `r`. A tick with no footprint checked nothing, as with the position lost,
   * so it ends no warning; the zones go on acting on the one before it.
   */
  private published(r: LookaheadResult): LookaheadResult {
    const checked = r.footprints.length > 0;
    this.checked = checked ? r : this.checked;
    const last = this.checked && this.suppressed(this.checked);
    this.warned = last?.state === "warn" || last?.state === "alarm" ? last : undefined;
    return checked && last ? last : r;
  }

  /** Also subscribes `paths` and hands their values to `fn`, before or after start(). */
  watch(paths: readonly string[], fn: (path: string, value: unknown, at: number) => void): void {
    this.watchers.push({ paths: new Set(paths), fn });
    if (this.timer !== undefined) {
      this.subscribe(paths);
    }
  }

  private subscribe(paths: readonly string[]): void {
    const fresh = [...new Set(paths)].filter((p) => !this.subscribed.has(p));
    if (fresh.length === 0) {
      return;
    }
    fresh.forEach((p) => this.subscribed.add(p));
    this.app.subscriptionmanager.subscribe(
      {
        context: "vessels.self" as never,
        subscribe: fresh.map((path) => ({ path: path as Path, policy: "instant" }))
      },
      this.unsubscribes,
      (err) => this.app.error(`subscription failed: ${String(err)}`),
      (delta) => this.onDelta(delta)
    );
  }

  /** The navigation inputs that are still fresh, for living-chart samples. */
  fresh(): Pick<RawSounding, "position" | "heading" | "hdop" | "methodQuality" | "sog"> {
    const f = <T>(x: Sample<T> | undefined): T | undefined => this.freshValue(x);
    const n = this.nav;
    return {
      position: f(n.position),
      heading: f(n.heading),
      hdop: f(n.hdop),
      methodQuality: f(n.methodQuality),
      sog: f(n.sog)
    };
  }

  /** The measured wave height while fresh; a stale one counts as missing, as in the look-ahead. */
  waveHeight(): number | undefined {
    return this.freshValue(this.nav.waveHeight);
  }

  /** A navigation input's value while fresh now, as the look-ahead takes it (`freshValue`). */
  private freshValue<T>(x: Sample<T> | undefined, now = this.clock.now()): T | undefined {
    return freshValue(x, now, this.config.lookahead.staleAfter * 1000);
  }

  /** Mooring zones to suppress warnings in. */
  setZones(zones: Zone[]): void {
    this.zones = zones;
  }

  /** The water level the engine applies now. */
  waterLevel(): WaterLevel {
    return this.levels.now(this.nav.position?.value, this.clock.now());
  }

  /**
   * The lowest water level over [start, end] (epoch ms) at the positions `at`, for route
   * checks; with `area`, also over the convex ring `at` encloses.
   */
  waterLevelOver(start: number, end: number, at: readonly LonLat[], area = false): WaterLevel {
    return this.levels.over(start, end, at, this.clock.now(), area);
  }

  /** The water level over areas now, for UKC tiles and `POST /query`. */
  levelRegimes(): AreaLevels {
    return this.levels.regimes(this.clock.now());
  }

  waterLevelStatus(): WaterLevelStatus {
    return this.levels.status(this.nav.position?.value, this.clock.now());
  }

  /** Runs the integrity check on the inputs that are still fresh. */
  private checkIntegrity(now: number): IntegrityResult {
    const fresh = <T>(x: Sample<T> | undefined): T | undefined => this.freshValue(x, now);
    const n = this.nav;
    const result = this.integrity.update(
      {
        position: fresh(n.position),
        heading: fresh(n.heading),
        stw: fresh(n.stw),
        cog: fresh(n.cog),
        sog: fresh(n.sog),
        rot: fresh(n.rot),
        hdop: fresh(n.hdop),
        methodQuality: fresh(n.methodQuality)
      },
      n.position?.at ?? now
    );
    this.integrityResult = result;
    return result;
  }

  private evaluate(): LookaheadResult {
    if (!this.index) {
      return degraded("off", noIndexReason(this.indexReason, this.chartBox?.()));
    }
    const now = this.clock.now();
    const integrity = this.checkIntegrity(now);
    const inputs: LookaheadInputs = {
      vessel: this.vessel(),
      dynamics: this.config.dynamics,
      waterLevel: this.waterLevel(),
      positionSigma: integrity.sigmaPos,
      positionReason: integrity.reasons.join("; ") || undefined
    };
    this.inputsAt = { inputs, now };
    return evaluateLookahead(this.nav, inputs, this.index, now, this.config.lookahead);
  }

  private searchEscape(): number | null {
    const at = this.inputsAt;
    return at ? escapeFor(this.nav, at.inputs, this.index, at.now, this.config.lookahead) : null;
  }

  /**
   * One look-ahead tick. A throw while the state is decided publishes `unknown` with the reason
   * "internal error: …" and the notification as the `warn` or `alarm` before it, or as `alert`
   * when none stands; the next tick runs as usual. The state and the notification go out before
   * the envelope, the escape search and the watchers after the tick, each of which runs under its
   * own guard, so none of them can hold an alarm back.
   */
  tick(): void {
    const now = this.clock.now();
    const t0 = this.clock.monotonic();
    let evaluated: { state: LookaheadResult["state"]; escapable: boolean } = UNDECIDED;
    let failed = false;
    const next = this.contained(
      () => {
        this.levels.refresh(this.nav.position?.value, now);
        const raw = this.evaluate();
        const escapable = raw.escapable !== false;
        const held = this.hysteresis.next({
          ...raw,
          escapeHeading: this.escape.headingFor(raw.state, escapable)
        });
        evaluated = { state: raw.state, escapable };
        // Hysteresis publishes this tick's heading, never a held one; headingFor gives null when
        // the tick is not escapable.
        return this.published(withBoxReason(held, this.chartBox?.()));
      },
      () => (failed = true)
    );
    if (failed) {
      // Hysteresis and the escape search take the tick as published: a gap, with no heading.
      evaluated = UNDECIDED;
      this.guarded("hysteresis", () => this.hysteresis.next(next));
      this.guarded("mooring zones", () => this.published(next));
    }
    if (next.state !== this.last.state) {
      this.since = this.clock.now();
    }
    this.last = next;
    const r = next;
    this.guarded("state", () =>
      this.values.send(
        [
          { path: PATHS.state, value: r.state },
          { path: PATHS.clearance, value: publishable(r.clearance) },
          { path: PATHS.clearanceSigma, value: publishable(r.clearanceSigma) },
          { path: PATHS.risk, value: publishable(r.risk) },
          { path: PATHS.timeToShoal, value: publishable(r.timeToShoal) },
          { path: PATHS.escapeHeading, value: publishable(r.escapeHeading) },
          { path: PATHS.waterLevel, value: publishable(this.waterLevel().h) }
        ],
        this.clock.monotonic()
      )
    );
    this.guarded("notification", () => this.notify(r));
    this.guarded("integrity notification", () => {
      if (this.integrityResult) {
        const integrity = integrityUpdate(this.integrityResult, this.clock.monotonic());
        this.notifier.send(PATHS.positionIntegrity, integrity.value, integrity.repeat);
      }
    });
    this.guarded("grounding detector", () => this.checkGrounding(r));
    this.guarded("envelope", () => {
      // A single footprint is the boat below low speed, where only GPS noise moves it.
      const still = r.footprints.length === 1 ? ENVELOPE_DEADBAND : 0;
      this.envelope.update(buildEnvelope(r, this.config.lookahead.thresholds), still);
      this.values.send(
        [{ path: PATHS.envelopeRev, value: this.envelope.rev }],
        this.clock.monotonic()
      );
    });
    this.guarded("escape search", () =>
      this.escape.after(evaluated.state, this.clock.monotonic() - t0, evaluated.escapable)
    );
    this.guarded("status", () => this.report(r));
    this.guarded("after-tick watcher", () => this.afterTick?.());
  }

  /** The result of `decide`, or `unknown` with the reason, after `onThrow`, when it throws. */
  private contained(decide: () => LookaheadResult, onThrow?: () => void): LookaheadResult {
    return this.steps.value("look-ahead", decide, (m) => {
      onThrow?.();
      return degraded("unknown", `internal error: ${m}`);
    });
  }

  /** Runs `step`; a throw is logged once per distinct message and the tick goes on. */
  private guarded(what: string, step: () => void): void {
    this.steps.run(what, step);
  }

  private report(r: LookaheadResult): void {
    const s = tickStatus(r, {
      indexed: this.index !== undefined,
      indexReason: this.indexReason,
      box: this.chartBox?.(),
      skipped: this.escape.skipped,
      licence: licenceNotes(this.config, this.index?.catalogue.cells, r.reason)
    });
    // The reporter spaces out repeats: on the monotonic clock.
    const now = this.clock.monotonic();
    return s.error ? this.status.error(s.text, now) : this.status.status(s.text, now);
  }

  /**
   * Publishes the look-ahead notification at once when its state, reason or
   * hazard changes, and its countdown at most every NOTIFY_REFRESH_MS.
   */
  notify(r: LookaheadResult): void {
    const repeat = {
      key: notificationKey(r, this.warned),
      refreshMs: NOTIFY_REFRESH_MS,
      now: this.clock.monotonic()
    };
    this.notifier.send(PATHS.notification, notificationFor(r, this.warned), repeat);
  }

  /** `notifications.grounding` from the optional detector (safety invariant 7). */
  private checkGrounding(r: LookaheadResult): void {
    if (this.grounding) {
      const draft = this.vessel()?.draft;
      const risk = r.footprints[0]?.risk ?? 0;
      const g = this.grounding.check(this.clock.now(), draft, risk, this.clock.monotonic());
      if (g.grounded || this.everGrounded) {
        this.everGrounded = true;
        this.notifier.send(PATHS.grounding, groundingNotification(g));
      }
    }
  }
}
