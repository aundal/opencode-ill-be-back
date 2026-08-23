import type { Plugin } from "@opencode-ai/plugin";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE_PATH = join(homedir(), ".config", "opencode", "ill-be-back-state.json");
const DEFAULT_INTERVAL_SECONDS = 240;
const DEFAULT_MAX_PINGS = 5;
const DEFAULT_TEST_DELAY_MINUTES = 5;
const TEST_PRECISION_MINUTES = 10 / 60;
const CACHE_TIMEOUT_SAFETY_FACTOR = 0.9;
const DEBUG = false;
const HIDDEN_AGENTS = new Set(["compaction", "title"]);
const SESSION_WRITE_CLAIM_TTL_MS = 5_000;
const SESSION_PRUNE_TTL_MS = 24 * 60 * 60 * 1000;
const BOOT_ID = randomUUID();

const STATUS_KEY = "__sidebarStatus";
const COUNTDOWN_KEY = "__sidebarCountdown";
const INDICATOR_KEY = "__sidebarIndicator";
const VISIBLE_KEY = "__sidebarVisible";
const SHORT_TIMER_KEY = "__sidebarShortTimer";
const ACTIVE_SESSION_KEY = "__activeSessionID";
const ACTION_KEY = "__illBeBackAction";
const ACTION_ID_KEY = "__illBeBackActionID";
const ACTION_SESSION_ID_KEY = "__illBeBackActionSessionID";
const SESSION_PING_COUNT_KEY = "__illBeBackSessionPingCount";
const TOTAL_PING_COUNT_KEY = "__illBeBackTotalPingCount";
const SESSION_SAVINGS_KEY = "__illBeBackSessionSavingsUsd";
const TOTAL_SAVINGS_KEY = "__illBeBackTotalSavingsUsd";
const SESSION_DATA_PREFIX = "__illBeBackSessionData:";
const LAST_PING_LABEL_KEY = "__illBeBackLastPingLabel";
const LAST_PING_TIME_KEY = "__illBeBackLastPingTime";
const LAST_PING_PROOF_KEY = "__illBeBackLastPingProof";
const BASELINE_CONTEXT_KEY = "__illBeBackBaselineContextTokens";
const LAST_REAL_ASSISTANT_PROMPT_KEY = "__illBeBackLastRealAssistantPromptTokens";
const TEST_RESULT_KEY = "__illBeBackTimeoutTestResult";
const TEST_TIMEOUT_SECONDS_KEY = "__illBeBackMeasuredTimeoutSeconds";
const WRITER_BOOT_KEY = "__writerBootID";
const WRITTEN_AT_KEY = "__writtenAt";
const CATALOG_URL = "https://models.dev/catalog.json";
const PING_MARKER = "[UN1QU3M2G]";
const PING_PREFIX = `I'll Be Back - Ping ${PING_MARKER} `;
const TEST_PREFIX = `I'll Be Back - Timeout Test ${PING_MARKER} `;

type SharedState = Record<string, string>;

type SessionRuntime = {
  activeModel: { providerID: string; modelID: string } | null;
  currentContextSize: number;
  secondsUntilNextPing: number;
  countdownLive: boolean;
  hadCountdown: boolean;
  frozen: boolean;
  awayModeActive: boolean;
  pingCount: number;
  maxPings: number;
  currentStatus: string;
  sessionPingCount: number;
  sessionSavingsUsd: number;
  pendingReturnSavings: boolean;
  lastPingLabel: string;
  lastPingTime: string;
  lastPingProof: string;
  awaitingPingUserEcho: boolean;
  lastPingUserMessageID: string | null;
  lastTimeoutTestUserMessageID: string | null;
  pingInFlight: boolean;
  baselineContextTokens: number;
  lastRealAssistantPromptTokens: number;
  timeoutTestActive: boolean;
  timeoutTestInFlight: boolean;
  timeoutTestDelayMinutes: number;
  timeoutTestStepMinutes: number;
  timeoutTestCountdownSeconds: number;
  timeoutTestLastCached: boolean | null;
  timeoutTestLastDelayMinutes: number;
  timeoutTestFirstMissMinutes: number;
  timeoutTestBestCachedMinutes: number;
  timeoutTestBaselineTokens: number;
  lastEventAt: number;
};

type ModelCost = {
  input: number;
  output: number;
  cache_read: number;
  cache_write?: number;
};

function loadState(): SharedState {
  try {
    if (!existsSync(STATE_PATH)) return {};
    const raw = readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as SharedState : {};
  } catch {
    return {};
  }
}

let lastSavedStateJson = "";

function saveState(state: SharedState): void {
  try {
    const json = JSON.stringify(state, null, 2);
    if (json === lastSavedStateJson) return;
    mkdirSync(join(homedir(), ".config", "opencode"), { recursive: true });
    writeFileSync(STATE_PATH, json);
    lastSavedStateJson = json;
  } catch {}
}

function formatFullCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60).toString().padStart(2, "0");
  const rest = (seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${rest}`;
}

function formatShortCountdown(seconds: number): string {
  if (seconds > 59) return `${Math.ceil(seconds / 60)}m`;
  return `${seconds}s`;
}

function formatClock(value: Date): string {
  const hours = value.getHours().toString().padStart(2, "0");
  const minutes = value.getMinutes().toString().padStart(2, "0");
  const seconds = value.getSeconds().toString().padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

function formatUsd(value: number): string {
  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return value.toFixed(digits);
}

function formatMinutes(value: number): string {
  if (!Number.isFinite(value)) return "-";
  if (value < 1) return `${Math.round(value * 60)}s`;
  return `${value.toFixed(value % 1 === 0 ? 0 : 2)}m`;
}

function getMessageText(message: any): string {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts
    .filter((part: any) => part?.type === "text" && typeof part?.text === "string")
    .map((part: any) => part.text)
    .join("\n")
    .trim();

  if (text) return text;
  if (typeof message?.text === "string") return message.text.trim();
  return "";
}

function getIllBeBackKind(message: any): "ping" | "test" | undefined {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  for (const part of parts) {
    if (part?.type !== "text") continue;
    if (part?.metadata?.illBeBack === "ping" || part?.metadata?.illBeBack === "test") return part.metadata.illBeBack;
  }

  const text = getMessageText(message);
  if (text.startsWith(PING_PREFIX)) return "ping";
  if (text.startsWith(TEST_PREFIX)) return "test";
  return undefined;
}

function sessionDataKey(sessionID: string, key: string): string {
  return `${SESSION_DATA_PREFIX}${sessionID}:${key}`;
}

class IllBeBackController {
  private readonly client: any;
  private readonly state: SharedState;
  private readonly sessionRuntimes = new Map<string, SessionRuntime>();
  private readonly freshDisplays = new Map<string, { status: string; countdown: string; indicator: string }>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeSessionID: string | null;
  private activeModel: { providerID: string; modelID: string } | null = null;
  private currentContextSize = 0;
  private secondsUntilNextPing = DEFAULT_INTERVAL_SECONDS;
  private countdownLive = false;
  private hadCountdown = false;
  private frozen = false;
  private awayModeActive = false;
  private pingCount = 0;
  private maxPings = DEFAULT_MAX_PINGS;
  private lastActionID = "";
  private currentStatus = "Idle";
  private sessionPingCount = 0;
  private totalPingCount = 0;
  private sessionSavingsUsd = 0;
  private totalSavingsUsd = 0;
  private pendingReturnSavings = false;
  private pricingCache: { expiresAt: number; data: any } | null = null;
  private lastPingLabel = "-";
  private lastPingTime = "-";
  private lastPingProof = "-";
  private awaitingPingUserEcho = false;
  private lastPingUserMessageID: string | null = null;
  private lastTimeoutTestUserMessageID: string | null = null;
  private pingInFlight = false;
  private baselineContextTokens = 0;
  private lastRealAssistantPromptTokens = 0;
  private timeoutTestActive = false;
  private timeoutTestInFlight = false;
  private timeoutTestDelayMinutes = DEFAULT_TEST_DELAY_MINUTES;
  private timeoutTestStepMinutes = DEFAULT_TEST_DELAY_MINUTES;
  private timeoutTestCountdownSeconds = 0;
  private timeoutTestLastCached: boolean | null = null;
  private timeoutTestLastDelayMinutes = 0;
  private timeoutTestFirstMissMinutes = 0;
  private timeoutTestBestCachedMinutes = 0;
  private timeoutTestBaselineTokens = 0;
  private measuredTimeoutSeconds = 0;

  constructor(client: any) {
    this.client = client;
    this.state = loadState();
    this.activeSessionID = null;
    this.lastActionID = this.state[ACTION_ID_KEY] ?? "";
    this.totalPingCount = Number.parseInt(this.state[TOTAL_PING_COUNT_KEY] ?? "0", 10) || 0;
    this.totalSavingsUsd = Number.parseFloat(this.state[TOTAL_SAVINGS_KEY] ?? "0") || 0;
    this.lastPingLabel = "-";
    this.lastPingTime = "-";
    this.lastPingProof = "-";
    this.baselineContextTokens = Number.parseInt(this.state[BASELINE_CONTEXT_KEY] ?? "0", 10) || 0;
    this.lastRealAssistantPromptTokens = Number.parseInt(this.state[LAST_REAL_ASSISTANT_PROMPT_KEY] ?? "0", 10) || 0;
    this.measuredTimeoutSeconds = Number.parseInt(this.state[TEST_TIMEOUT_SECONDS_KEY] ?? "0", 10) || 0;
    for (const key of Object.keys(this.state)) {
      if (key.startsWith(SESSION_DATA_PREFIX)) delete this.state[key];
    }
    this.secondsUntilNextPing = this.getIntervalSeconds();
    if (this.activeSessionID) {
      this.loadSessionAccounting(this.activeSessionID, true);
      this.sessionRuntimes.set(this.activeSessionID, this.captureRuntime());
    }
    this.writeState();
  }

  public init(): void {
    this.tickTimer = setInterval(() => {
      void this.onTick();
    }, 1000);
  }

  public destroy(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
  }

  public async handleEvent(event: any): Promise<void> {
    const info = event?.properties?.info;

    if (event?.type === "session.created" || event?.type === "session.updated") {
      const sessionID = this.getEventSessionID(event);
      if (sessionID) {
        this.activateSession(sessionID);
        this.touchSessionRuntime(sessionID);
        this.writeState();
      }
    }

    if (event?.type === "message.updated" && info) {
      const previousActiveSessionID = this.activeSessionID;
      this.captureMessage(info);
      if (info.sessionID) this.touchSessionRuntime(info.sessionID);

      if (info.role === "assistant" && typeof info.tokens?.input === "number" && info.tokens.input > 0 && !HIDDEN_AGENTS.has(String(info.agent ?? ""))) {
        this.currentContextSize = info.tokens.input;
        if (!this.isPingAssistantMessage(info) && !this.isTimeoutTestAssistantMessage(info)) {
          this.lastRealAssistantPromptTokens = this.getPromptFootprintTokens(info.tokens);
        }
        this.secondsUntilNextPing = this.getIntervalSeconds();
        this.countdownLive = true;
        this.hadCountdown = true;
        this.frozen = false;
        if (!this.awayModeActive) this.currentStatus = "Idle";
        if (this.pendingReturnSavings) {
          const savings = await this.calculateReturnSavings(info);
          this.sessionSavingsUsd += savings;
          this.totalSavingsUsd += savings;
          this.pendingReturnSavings = false;
        }
      }

      if (info.role === "user") {
        const messageID = typeof info.id === "string" ? info.id : null;
        const illBeBackKind = getIllBeBackKind(info);
        if (illBeBackKind === "ping") {
          this.lastPingUserMessageID = messageID;
        } else if (illBeBackKind === "test") {
          this.lastTimeoutTestUserMessageID = messageID;
        } else {
          this.frozen = true;
          if (this.awayModeActive && !((messageID && this.lastPingUserMessageID === messageID) || this.awaitingPingUserEcho)) {
            this.awayModeActive = false;
            this.countdownLive = false;
            this.secondsUntilNextPing = this.getIntervalSeconds();
            this.currentStatus = "Idle";
            this.pendingReturnSavings = this.pingCount > 0;
          }
        }
      }

      this.storeCurrentRuntime();
      if (previousActiveSessionID && previousActiveSessionID !== this.activeSessionID) {
        this.writeState();
        this.activeSessionID = previousActiveSessionID;
        const runtime = this.sessionRuntimes.get(previousActiveSessionID);
        if (runtime) this.applyRuntime(runtime);
      }

      this.writeState();
    }

    if (event?.type === "session.deleted" || event?.type === "server.instance.disposed") {
      this.destroy();
    }
  }

  private captureMessage(message: any): void {
    const sessionID = typeof message?.sessionID === "string" ? message.sessionID : undefined;
    if (sessionID) {
      this.activateSession(sessionID);
    }

    if (message?.role === "assistant" && typeof message.providerID === "string" && typeof message.modelID === "string") {
      this.activeModel = { providerID: message.providerID, modelID: message.modelID };
    }

    if (
      message?.role === "user" &&
      typeof message?.model?.providerID === "string" &&
      typeof message?.model?.modelID === "string"
    ) {
      this.activeModel = {
        providerID: message.model.providerID,
        modelID: message.model.modelID,
      };
    }
  }

  private getEventSessionID(event: any): string | undefined {
    const info = event?.properties?.info;
    if (typeof info?.sessionID === "string") return info.sessionID;
    if (typeof info?.id === "string") return info.id;
    if (typeof info?.session?.id === "string") return info.session.id;
    return undefined;
  }

  private touchSessionRuntime(sessionID: string): void {
    const runtime = this.sessionRuntimes.get(sessionID);
    if (runtime) runtime.lastEventAt = Date.now();
  }

  private activateSession(sessionID: string): void {
    if (this.activeSessionID === sessionID) {
      if (!this.sessionRuntimes.has(sessionID)) this.sessionRuntimes.set(sessionID, this.captureRuntime());
      return;
    }

    this.storeCurrentRuntime();
    this.activeSessionID = sessionID;
    this.state[ACTIVE_SESSION_KEY] = sessionID;
    const runtime = this.sessionRuntimes.get(sessionID) ?? this.createRuntime(sessionID);
    this.sessionRuntimes.set(sessionID, runtime);
    this.applyRuntime(runtime);
  }

  private createRuntime(sessionID: string): SessionRuntime {
    const countKey = sessionDataKey(sessionID, SESSION_PING_COUNT_KEY);
    const savingsKey = sessionDataKey(sessionID, SESSION_SAVINGS_KEY);
    const baselineKey = sessionDataKey(sessionID, BASELINE_CONTEXT_KEY);
    const lastPromptKey = sessionDataKey(sessionID, LAST_REAL_ASSISTANT_PROMPT_KEY);

    return {
      activeModel: null,
      currentContextSize: 0,
      secondsUntilNextPing: this.getIntervalSeconds(),
      countdownLive: false,
      hadCountdown: false,
      frozen: false,
      awayModeActive: false,
      pingCount: 0,
      maxPings: DEFAULT_MAX_PINGS,
      currentStatus: "Idle",
      sessionPingCount: Number.parseInt(this.state[countKey] ?? "0", 10) || 0,
      sessionSavingsUsd: Number.parseFloat(this.state[savingsKey] ?? "0") || 0,
      pendingReturnSavings: false,
      lastPingLabel: "-",
      lastPingTime: "-",
      lastPingProof: "-",
      awaitingPingUserEcho: false,
      lastPingUserMessageID: null,
      lastTimeoutTestUserMessageID: null,
      pingInFlight: false,
      baselineContextTokens: Number.parseInt(this.state[baselineKey] ?? "0", 10) || 0,
      lastRealAssistantPromptTokens: Number.parseInt(this.state[lastPromptKey] ?? "0", 10) || 0,
      timeoutTestActive: false,
      timeoutTestInFlight: false,
      timeoutTestDelayMinutes: DEFAULT_TEST_DELAY_MINUTES,
      timeoutTestStepMinutes: DEFAULT_TEST_DELAY_MINUTES,
      timeoutTestCountdownSeconds: 0,
      timeoutTestLastCached: null,
      timeoutTestLastDelayMinutes: 0,
      timeoutTestFirstMissMinutes: 0,
      timeoutTestBestCachedMinutes: 0,
      timeoutTestBaselineTokens: 0,
      lastEventAt: Date.now(),
    };
  }

  private captureRuntime(): SessionRuntime {
    return {
      activeModel: this.activeModel,
      currentContextSize: this.currentContextSize,
      secondsUntilNextPing: this.secondsUntilNextPing,
      countdownLive: this.countdownLive,
      hadCountdown: this.hadCountdown,
      frozen: this.frozen,
      awayModeActive: this.awayModeActive,
      pingCount: this.pingCount,
      maxPings: this.maxPings,
      currentStatus: this.currentStatus,
      sessionPingCount: this.sessionPingCount,
      sessionSavingsUsd: this.sessionSavingsUsd,
      pendingReturnSavings: this.pendingReturnSavings,
      lastPingLabel: this.lastPingLabel,
      lastPingTime: this.lastPingTime,
      lastPingProof: this.lastPingProof,
      awaitingPingUserEcho: this.awaitingPingUserEcho,
      lastPingUserMessageID: this.lastPingUserMessageID,
      lastTimeoutTestUserMessageID: this.lastTimeoutTestUserMessageID,
      pingInFlight: this.pingInFlight,
      baselineContextTokens: this.baselineContextTokens,
      lastRealAssistantPromptTokens: this.lastRealAssistantPromptTokens,
      timeoutTestActive: this.timeoutTestActive,
      timeoutTestInFlight: this.timeoutTestInFlight,
      timeoutTestDelayMinutes: this.timeoutTestDelayMinutes,
      timeoutTestStepMinutes: this.timeoutTestStepMinutes,
      timeoutTestCountdownSeconds: this.timeoutTestCountdownSeconds,
      timeoutTestLastCached: this.timeoutTestLastCached,
      timeoutTestLastDelayMinutes: this.timeoutTestLastDelayMinutes,
      timeoutTestFirstMissMinutes: this.timeoutTestFirstMissMinutes,
      timeoutTestBestCachedMinutes: this.timeoutTestBestCachedMinutes,
      timeoutTestBaselineTokens: this.timeoutTestBaselineTokens,
      lastEventAt: this.sessionRuntimes.get(this.activeSessionID ?? "")?.lastEventAt ?? Date.now(),
    };
  }

  private applyRuntime(runtime: SessionRuntime): void {
    this.activeModel = runtime.activeModel;
    this.currentContextSize = runtime.currentContextSize;
    this.secondsUntilNextPing = runtime.secondsUntilNextPing;
    this.countdownLive = runtime.countdownLive;
    this.hadCountdown = runtime.hadCountdown;
    this.frozen = runtime.frozen;
    this.awayModeActive = runtime.awayModeActive;
    this.pingCount = runtime.pingCount;
    this.maxPings = runtime.maxPings;
    this.currentStatus = runtime.currentStatus;
    this.sessionPingCount = runtime.sessionPingCount;
    this.sessionSavingsUsd = runtime.sessionSavingsUsd;
    this.pendingReturnSavings = runtime.pendingReturnSavings;
    this.lastPingLabel = runtime.lastPingLabel;
    this.lastPingTime = runtime.lastPingTime;
    this.lastPingProof = runtime.lastPingProof;
    this.awaitingPingUserEcho = runtime.awaitingPingUserEcho;
    this.lastPingUserMessageID = runtime.lastPingUserMessageID;
    this.lastTimeoutTestUserMessageID = runtime.lastTimeoutTestUserMessageID;
    this.pingInFlight = runtime.pingInFlight;
    this.baselineContextTokens = runtime.baselineContextTokens;
    this.lastRealAssistantPromptTokens = runtime.lastRealAssistantPromptTokens;
    this.timeoutTestActive = runtime.timeoutTestActive;
    this.timeoutTestInFlight = runtime.timeoutTestInFlight;
    this.timeoutTestDelayMinutes = runtime.timeoutTestDelayMinutes;
    this.timeoutTestStepMinutes = runtime.timeoutTestStepMinutes;
    this.timeoutTestCountdownSeconds = runtime.timeoutTestCountdownSeconds;
    this.timeoutTestLastCached = runtime.timeoutTestLastCached;
    this.timeoutTestLastDelayMinutes = runtime.timeoutTestLastDelayMinutes;
    this.timeoutTestFirstMissMinutes = runtime.timeoutTestFirstMissMinutes;
    this.timeoutTestBestCachedMinutes = runtime.timeoutTestBestCachedMinutes;
    this.timeoutTestBaselineTokens = runtime.timeoutTestBaselineTokens;
  }

  private storeCurrentRuntime(): void {
    if (!this.activeSessionID) return;
    this.saveSessionAccounting();
    this.sessionRuntimes.set(this.activeSessionID, this.captureRuntime());
  }

  private loadSessionAccounting(sessionID: string, allowFlatMigration = false): void {
    const countKey = sessionDataKey(sessionID, SESSION_PING_COUNT_KEY);
    const savingsKey = sessionDataKey(sessionID, SESSION_SAVINGS_KEY);
    const baselineKey = sessionDataKey(sessionID, BASELINE_CONTEXT_KEY);
    const lastPromptKey = sessionDataKey(sessionID, LAST_REAL_ASSISTANT_PROMPT_KEY);
    const useFlatMigration = allowFlatMigration && this.state[ACTIVE_SESSION_KEY] === sessionID && this.state[countKey] === undefined && this.state[savingsKey] === undefined;

    this.sessionPingCount = Number.parseInt((useFlatMigration ? this.state[SESSION_PING_COUNT_KEY] : this.state[countKey]) ?? "0", 10) || 0;
    this.sessionSavingsUsd = Number.parseFloat((useFlatMigration ? this.state[SESSION_SAVINGS_KEY] : this.state[savingsKey]) ?? "0") || 0;
    this.baselineContextTokens = Number.parseInt((useFlatMigration ? this.state[BASELINE_CONTEXT_KEY] : this.state[baselineKey]) ?? "0", 10) || 0;
    this.lastRealAssistantPromptTokens = Number.parseInt((useFlatMigration ? this.state[LAST_REAL_ASSISTANT_PROMPT_KEY] : this.state[lastPromptKey]) ?? "0", 10) || 0;
  }

  private saveSessionAccounting(): void {
    if (!this.activeSessionID) return;
    this.state[sessionDataKey(this.activeSessionID, SESSION_PING_COUNT_KEY)] = String(this.sessionPingCount);
    this.state[sessionDataKey(this.activeSessionID, SESSION_SAVINGS_KEY)] = String(this.sessionSavingsUsd);
    this.state[sessionDataKey(this.activeSessionID, BASELINE_CONTEXT_KEY)] = String(this.baselineContextTokens);
    this.state[sessionDataKey(this.activeSessionID, LAST_REAL_ASSISTANT_PROMPT_KEY)] = String(this.lastRealAssistantPromptTokens);
  }

  private resetAwayCycle(): void {
    this.pingCount = 0;
    this.awayModeActive = false;
    this.countdownLive = false;
    this.hadCountdown = false;
    this.frozen = false;
    this.pendingReturnSavings = false;
    this.awaitingPingUserEcho = false;
    this.lastPingUserMessageID = null;
    this.lastTimeoutTestUserMessageID = null;
    this.pingInFlight = false;
    this.timeoutTestActive = false;
    this.timeoutTestInFlight = false;
    this.timeoutTestCountdownSeconds = 0;
    this.lastPingLabel = "-";
    this.lastPingTime = "-";
    this.lastPingProof = "-";
    this.secondsUntilNextPing = this.getIntervalSeconds();
    this.currentStatus = "Idle";
  }

  private async onTick(): Promise<void> {
    this.processAction();

    const now = Date.now();
    for (const [sessionID, runtime] of this.sessionRuntimes) {
      if (now - runtime.lastEventAt > SESSION_PRUNE_TTL_MS) this.sessionRuntimes.delete(sessionID);
    }

    this.storeCurrentRuntime();
    const sessionIDs = new Set(this.sessionRuntimes.keys());

    for (const sessionID of sessionIDs) {
      const runtime = this.sessionRuntimes.get(sessionID);
      if (!runtime) continue;
      const previousActiveSessionID = this.activeSessionID;
      this.activeSessionID = sessionID;
      this.applyRuntime(runtime);
      await this.onSessionTick();
      this.storeCurrentRuntime();
      this.freshDisplays.set(sessionID, this.computeDisplay());
      this.activeSessionID = previousActiveSessionID;
    }

    const activeRuntime = this.activeSessionID ? this.sessionRuntimes.get(this.activeSessionID) : undefined;
    if (activeRuntime) this.applyRuntime(activeRuntime);
    this.writeState();
  }

  private async onSessionTick(): Promise<void> {

    if (this.timeoutTestActive) {
      await this.onTimeoutTestTick();
      return;
    }

    if (!this.countdownLive) {
      return;
    }

    if (this.frozen) {
      return;
    }

    if (this.secondsUntilNextPing > 0) {
      this.secondsUntilNextPing -= 1;
    }

    if (this.awayModeActive && this.secondsUntilNextPing <= 0) {
      if (this.pingInFlight) {
        return;
      }

      if (this.pingCount >= this.maxPings) {
        this.awayModeActive = false;
        this.countdownLive = false;
        this.currentStatus = "Cache lost!?";
        return;
      }

      await this.sendPing();
      return;
    }

    if (this.awayModeActive) {
      const left = Math.max(0, this.maxPings - this.pingCount);
      this.currentStatus = `${left} ${left === 1 ? "ping" : "pings"} left.`;
    } else {
      if (this.secondsUntilNextPing <= 0) this.countdownLive = false;
      this.currentStatus = "Idle";
    }
  }

  private processAction(): void {
    const next = loadState();
    const actionID = next[ACTION_ID_KEY] ?? "";
    const action = next[ACTION_KEY] ?? "";
    const actionSessionID = next[ACTION_SESSION_ID_KEY] ?? "";
    if (!actionID || !action || actionID === this.lastActionID) return;
    if ((action === "start" || action.startsWith("start:") || action === "test" || action === "reset") && actionSessionID && this.activeSessionID !== actionSessionID) {
      return;
    }

    this.lastActionID = actionID;
    this.state[ACTION_ID_KEY] = actionID;
    this.state[ACTION_KEY] = action;
    this.state[ACTION_SESSION_ID_KEY] = actionSessionID;
    if (action === "toggle") {
      const visible = this.state[VISIBLE_KEY] !== "false";
      this.state[VISIBLE_KEY] = visible ? "false" : "true";
      this.currentStatus = visible ? "Hidden" : this.currentStatus;
      this.writeState();
      return;
    }

    if (action === "shorttimer") {
      const shortTimer = this.state[SHORT_TIMER_KEY] === "true";
      this.state[SHORT_TIMER_KEY] = shortTimer ? "false" : "true";
      this.writeState();
      return;
    }

    if (action === "test") {
      this.startTimeoutTest();
      this.writeState();
      return;
    }

    if (action === "reset") {
      this.resetAwayCycle();
      this.writeState();
      return;
    }

    if (action === "start" || action.startsWith("start:")) {
      const raw = action.split(":")[1];
      const parsed = raw ? Number.parseInt(raw, 10) : NaN;
      const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PINGS;
      this.maxPings = Math.min(requested, 9);
      this.resetAwayCycle();
      this.baselineContextTokens = this.lastRealAssistantPromptTokens || this.currentContextSize;
      this.awayModeActive = true;
      this.countdownLive = true;
      this.hadCountdown = true;
      this.secondsUntilNextPing = this.secondsUntilNextPing > 0 ? this.secondsUntilNextPing : this.getIntervalSeconds();
      this.state[VISIBLE_KEY] = "true";
      this.currentStatus = `${this.maxPings} ${this.maxPings === 1 ? "ping" : "pings"} left.`;
      this.writeState();
    }
  }

  private async sendPing(): Promise<void> {
    if (!this.activeSessionID) {
      this.awayModeActive = false;
      this.countdownLive = false;
      this.currentStatus = "No session.";
      return;
    }

    this.currentStatus = "Pinging...";
    this.awaitingPingUserEcho = true;
    this.pingInFlight = true;
    this.writeState();

    try {
      const pingNumber = this.pingCount + 1;
      const response = await this.client.session.prompt({
        path: { id: this.activeSessionID },
        body: {
          maxOutputTokens: 5,
          parts: [
            {
              type: "text",
              text: ".",
              synthetic: true,
              metadata: {
                illBeBack: "ping",
                label: `${pingNumber}/${this.maxPings}`,
                marker: PING_MARKER,
              },
            },
          ],
        },
      });

      if (response?.error) {
        throw new Error(typeof response.error?.data?.message === "string" ? response.error.data.message : response.error.name || "Ping failed.");
      }

      await this.client.app.log({
        body: {
          service: "ill-be-back",
          level: "info",
          message: "ping session.prompt returned",
          extra: {
            sessionID: this.activeSessionID,
            pingLabel: `${pingNumber}/${this.maxPings}`,
            response,
          },
        },
      });

      const pingInfo = response?.data?.info;
      const requestCost = await this.calculatePromptCost(pingInfo);
      const pingCost = await this.calculatePingCacheCost(pingInfo);
      this.awaitingPingUserEcho = false;
      this.lastPingUserMessageID = this.lastPingUserMessageID ?? (typeof pingInfo?.parentID === "string" ? pingInfo.parentID : null);
      await this.deleteSyntheticUserMessage(this.lastPingUserMessageID);

      this.pingCount += 1;
      this.sessionPingCount += 1;
      this.totalPingCount += 1;
      this.sessionSavingsUsd -= pingCost;
      this.totalSavingsUsd -= pingCost;
      this.lastPingLabel = `${this.pingCount}/${this.maxPings}`;
      this.lastPingTime = formatClock(new Date());
      this.lastPingProof = this.formatPingProof(pingInfo, requestCost, pingCost);
      this.secondsUntilNextPing = this.getIntervalSeconds();
      const left = Math.max(0, this.maxPings - this.pingCount);
      this.currentStatus = `${left} ${left === 1 ? "ping" : "pings"} left.`;
    } catch (error) {
      this.awaitingPingUserEcho = false;
      this.awayModeActive = false;
      this.countdownLive = false;
      this.lastPingProof = error instanceof Error ? `error=${error.message}` : "error=Ping failed.";
      this.currentStatus = error instanceof Error ? error.message.slice(0, 24) : "Ping failed.";
    } finally {
      this.pingInFlight = false;
    }
  }

  private startTimeoutTest(): void {
    if (!this.activeSessionID) {
      this.currentStatus = "No session.";
      return;
    }

    this.resetAwayCycle();
    this.timeoutTestActive = true;
    this.timeoutTestInFlight = false;
    this.timeoutTestDelayMinutes = DEFAULT_TEST_DELAY_MINUTES;
    this.timeoutTestStepMinutes = DEFAULT_TEST_DELAY_MINUTES;
    this.timeoutTestCountdownSeconds = Math.round(this.timeoutTestDelayMinutes * 60);
    this.timeoutTestLastCached = null;
    this.timeoutTestLastDelayMinutes = 0;
    this.timeoutTestFirstMissMinutes = 0;
    this.timeoutTestBestCachedMinutes = 0;
    this.timeoutTestBaselineTokens = this.lastRealAssistantPromptTokens || this.currentContextSize;
    this.currentStatus = `Timeout test waits ${formatMinutes(this.timeoutTestDelayMinutes)}`;
    this.state[VISIBLE_KEY] = "true";
  }

  private async onTimeoutTestTick(): Promise<void> {
    if (this.timeoutTestInFlight) return;
    if (this.timeoutTestCountdownSeconds > 0) {
      this.timeoutTestCountdownSeconds -= 1;
      this.currentStatus = `Timeout test waits ${formatMinutes(this.timeoutTestCountdownSeconds / 60)}`;
      return;
    }

    await this.sendTimeoutTestPrompt();
  }

  private async sendTimeoutTestPrompt(): Promise<void> {
    if (!this.activeSessionID) {
      this.timeoutTestActive = false;
      this.currentStatus = "No session.";
      return;
    }

    this.timeoutTestInFlight = true;
    this.currentStatus = `Testing ${formatMinutes(this.timeoutTestDelayMinutes)}...`;
    this.writeState();

    try {
      const delay = this.timeoutTestDelayMinutes;
      const response = await this.client.session.prompt({
        path: { id: this.activeSessionID },
        body: {
          maxOutputTokens: 5,
          parts: [
            {
              type: "text",
              text: ".",
              synthetic: true,
              metadata: {
                illBeBack: "test",
                delay: formatMinutes(delay),
                marker: PING_MARKER,
              },
            },
          ],
        },
      });

      if (response?.error) {
        throw new Error(typeof response.error?.data?.message === "string" ? response.error.data.message : response.error.name || "Timeout test failed.");
      }

      const info = response?.data?.info;
      this.lastTimeoutTestUserMessageID = this.lastTimeoutTestUserMessageID ?? (typeof info?.parentID === "string" ? info.parentID : null);
      await this.deleteSyntheticUserMessage(this.lastTimeoutTestUserMessageID);
      const cacheRead = typeof info?.tokens?.cache?.read === "number" ? info.tokens.cache.read : 0;
      const cached = this.isMeaningfullyCached(cacheRead);
      this.timeoutTestLastCached = cached;
      this.timeoutTestLastDelayMinutes = delay;
      if (cached) this.timeoutTestBestCachedMinutes = Math.max(this.timeoutTestBestCachedMinutes, delay);
      else this.timeoutTestFirstMissMinutes = this.timeoutTestFirstMissMinutes > 0 ? Math.min(this.timeoutTestFirstMissMinutes, delay) : delay;

      if (this.timeoutTestFirstMissMinutes > 0 && this.timeoutTestBestCachedMinutes > 0 && this.timeoutTestFirstMissMinutes - this.timeoutTestBestCachedMinutes < TEST_PRECISION_MINUTES) {
        const safeMinutes = Math.max(0, this.timeoutTestBestCachedMinutes * CACHE_TIMEOUT_SAFETY_FACTOR);
        this.measuredTimeoutSeconds = Math.round(safeMinutes * 60);
        this.state[TEST_TIMEOUT_SECONDS_KEY] = String(this.measuredTimeoutSeconds);
        this.state[TEST_RESULT_KEY] = `${formatMinutes(safeMinutes)} safe timeout (${formatMinutes(this.timeoutTestBestCachedMinutes)} cached)`;
        this.timeoutTestActive = false;
        this.timeoutTestInFlight = false;
        this.currentStatus = `Timeout set ${formatMinutes(safeMinutes)}`;
        return;
      }

      if (this.timeoutTestFirstMissMinutes <= 0) {
        this.timeoutTestStepMinutes = delay;
        this.timeoutTestDelayMinutes = delay * 2;
      } else {
        const nextDelay = (this.timeoutTestBestCachedMinutes + this.timeoutTestFirstMissMinutes) / 2;
        this.timeoutTestStepMinutes = Math.abs(nextDelay - delay);
        this.timeoutTestDelayMinutes = Math.max(TEST_PRECISION_MINUTES, nextDelay);
      }

      this.timeoutTestCountdownSeconds = Math.round(this.timeoutTestDelayMinutes * 60);
      this.currentStatus = `Test ${cached ? "cached" : "miss"}; next ${formatMinutes(this.timeoutTestDelayMinutes)}`;
    } catch (error) {
      this.timeoutTestActive = false;
      this.currentStatus = error instanceof Error ? error.message.slice(0, 24) : "Timeout test failed.";
    } finally {
      this.timeoutTestInFlight = false;
    }
  }

  private async calculateReturnSavings(info: any): Promise<number> {
    const cost = await this.getActiveModelCost();
    const cacheRead = typeof info?.tokens?.cache?.read === "number" ? info.tokens.cache.read : 0;
    const preservedTokens = Math.min(this.baselineContextTokens, cacheRead);
    if (!cost || preservedTokens <= 0) return 0;
    return preservedTokens * ((cost.input - cost.cache_read) / 1_000_000);
  }

  private async deleteSyntheticUserMessage(messageID: string | null): Promise<void> {
    if (!this.activeSessionID || !messageID) return;

    try {
      await this.client.session.deleteMessage({
        path: { sessionID: this.activeSessionID, messageID },
      });
    } catch {
      try {
        await this.client.session.deleteMessage({
          sessionID: this.activeSessionID,
          messageID,
        });
      } catch {}
    }
  }

  private isPingAssistantMessage(message: any): boolean {
    return typeof message?.parentID === "string" && message.parentID === this.lastPingUserMessageID;
  }

  private isTimeoutTestAssistantMessage(message: any): boolean {
    return typeof message?.parentID === "string" && message.parentID === this.lastTimeoutTestUserMessageID;
  }

  private getIntervalSeconds(): number {
    return this.measuredTimeoutSeconds > 0 ? this.measuredTimeoutSeconds : DEFAULT_INTERVAL_SECONDS;
  }

  private isMeaningfullyCached(cacheRead: number): boolean {
    const baseline = this.timeoutTestBaselineTokens || this.lastRealAssistantPromptTokens || this.currentContextSize;
    if (baseline <= 0) return cacheRead > 0;
    return cacheRead >= Math.max(1024, baseline * 0.5);
  }

  private getPromptFootprintTokens(tokens: any): number {
    const input = typeof tokens?.input === "number" ? tokens.input : 0;
    const cacheRead = typeof tokens?.cache?.read === "number" ? tokens.cache.read : 0;
    const cacheWrite = typeof tokens?.cache?.write === "number" ? tokens.cache.write : 0;
    return input + cacheRead + cacheWrite;
  }

  private async calculatePromptCost(info: any): Promise<number> {
    if (typeof info?.cost === "number" && Number.isFinite(info.cost) && info.cost > 0) {
      return info.cost;
    }

    const cost = await this.getActiveModelCost();
    const tokens = info?.tokens;
    if (!cost || !tokens) return 0;

    const input = typeof tokens.input === "number" ? tokens.input : 0;
    const output = typeof tokens.output === "number" ? tokens.output : 0;
    const cacheRead = typeof tokens.cache?.read === "number" ? tokens.cache.read : 0;
    const cacheWrite = typeof tokens.cache?.write === "number" ? tokens.cache.write : 0;
    const uncachedInput = Math.max(0, input - cacheRead - cacheWrite);

    return (
      uncachedInput * (cost.input / 1_000_000) +
      output * (cost.output / 1_000_000) +
      cacheRead * (cost.cache_read / 1_000_000) +
      cacheWrite * ((cost.cache_write ?? cost.input) / 1_000_000)
    );
  }

  private async calculatePingCacheCost(info: any): Promise<number> {
    const cost = await this.getActiveModelCost();
    const cacheRead = typeof info?.tokens?.cache?.read === "number" ? info.tokens.cache.read : 0;
    if (!cost || cacheRead <= 0) return 0;
    return cacheRead * (cost.cache_read / 1_000_000);
  }

  private formatPingProof(info: any, resolvedCost: number, pingCost: number): string {
    const requestCost = typeof info?.cost === "number" && Number.isFinite(info.cost) ? info.cost : resolvedCost;
    const tokens = info?.tokens;
    const input = typeof tokens?.input === "number" ? tokens.input : 0;
    const output = typeof tokens?.output === "number" ? tokens.output : 0;
    const cacheRead = typeof tokens?.cache?.read === "number" ? tokens.cache.read : 0;
    const cacheWrite = typeof tokens?.cache?.write === "number" ? tokens.cache.write : 0;

    return `request=${formatUsd(requestCost)} ping=${formatUsd(pingCost)} in=${input} out=${output} cr=${cacheRead} cw=${cacheWrite}`;
  }

  private async getActiveModelCost(): Promise<ModelCost | null> {
    if (!this.activeModel) return null;
    const catalog = await this.getCatalog();
    const provider = catalog?.providers?.[this.activeModel.providerID];
    const model = provider?.models?.[this.activeModel.modelID];
    const baseCost = model?.cost;
    if (!baseCost) return null;

    const tier = Array.isArray(baseCost.tiers)
      ? baseCost.tiers
          .filter((entry: any) => entry?.tier?.type === "context" && typeof entry?.tier?.size === "number")
          .sort((a: any, b: any) => b.tier.size - a.tier.size)
          .find((entry: any) => this.currentContextSize >= entry.tier.size)
      : undefined;

    if (tier) {
      return {
        input: Number(tier.input) || 0,
        output: Number(tier.output) || 0,
        cache_read: Number(tier.cache?.read) || 0,
        cache_write: Number(tier.cache?.write) || Number(tier.input) || 0,
      };
    }

    return {
      input: Number(baseCost.input) || 0,
      output: Number(baseCost.output) || 0,
      cache_read: Number(baseCost.cache_read) || 0,
      cache_write: Number(baseCost.cache_write) || Number(baseCost.input) || 0,
    };
  }

  private async getCatalog(): Promise<any> {
    if (this.pricingCache && this.pricingCache.expiresAt > Date.now()) {
      return this.pricingCache.data;
    }

    try {
      const response = await fetch(CATALOG_URL);
      if (!response.ok) return undefined;

      const data = await response.json();
      this.pricingCache = {
        expiresAt: Date.now() + 60 * 60 * 1000,
        data,
      };
      return data;
    } catch {
      return undefined;
    }
  }

  private computeDisplay(): { status: string; countdown: string; indicator: string } {
    const debugLines = DEBUG
      ? [`Status: ${this.currentStatus}`, `Last Ping: ${this.lastPingLabel}`, `Last Ping Time: ${this.lastPingTime}`, `Last Ping Proof: ${this.lastPingProof}`, ""]
      : [];

    const pendingLine = this.pendingReturnSavings ? ["Return: calculating savings..."] : [];
    const testLines = this.timeoutTestActive
      ? [
          `Timeout test: ${this.currentStatus}`,
          `Last: ${this.timeoutTestLastCached === null ? "-" : this.timeoutTestLastCached ? "cached" : "miss"} @ ${formatMinutes(this.timeoutTestLastDelayMinutes)}`,
          `Step: ${formatMinutes(this.timeoutTestStepMinutes)}`,
        ]
      : this.measuredTimeoutSeconds > 0
        ? [`Timeout: ${formatMinutes(this.measuredTimeoutSeconds / 60)} safe`]
        : [];
    const status = [...debugLines, ...pendingLine, ...testLines, `Session: ${formatUsd(this.sessionSavingsUsd)} USD (${this.sessionPingCount} pings)`, `Total: ${formatUsd(this.totalSavingsUsd)} USD (${this.totalPingCount} pings)`].join("\n");
    const countdown = this.timeoutTestActive
      ? (this.state[SHORT_TIMER_KEY] === "true" ? formatShortCountdown(this.timeoutTestCountdownSeconds) : formatFullCountdown(this.timeoutTestCountdownSeconds))
      : this.countdownLive
      ? (this.state[SHORT_TIMER_KEY] === "true" ? formatShortCountdown(this.secondsUntilNextPing) : formatFullCountdown(this.secondsUntilNextPing))
      : this.hadCountdown
      ? "00:00"
      : "-:--";
    const indicator = this.timeoutTestActive ? "● test" : this.awayModeActive ? `● ${Math.max(0, this.maxPings - this.pingCount)}` : "●";
    return { status, countdown, indicator };
  }

  private writeState(): void {
    this.saveSessionAccounting();

    if (!this.state[VISIBLE_KEY]) this.state[VISIBLE_KEY] = "true";
    if (!this.state[SHORT_TIMER_KEY]) this.state[SHORT_TIMER_KEY] = "false";
    if (this.activeSessionID) this.state[ACTIVE_SESSION_KEY] = this.activeSessionID;
    this.state[SESSION_PING_COUNT_KEY] = String(this.sessionPingCount);
    this.state[TOTAL_PING_COUNT_KEY] = String(this.totalPingCount);
    this.state[SESSION_SAVINGS_KEY] = String(this.sessionSavingsUsd);
    this.state[TOTAL_SAVINGS_KEY] = String(this.totalSavingsUsd);
    this.state[LAST_PING_LABEL_KEY] = this.lastPingLabel;
    this.state[LAST_PING_TIME_KEY] = this.lastPingTime;
    this.state[LAST_PING_PROOF_KEY] = this.lastPingProof;
    this.state[BASELINE_CONTEXT_KEY] = String(this.baselineContextTokens);
    this.state[LAST_REAL_ASSISTANT_PROMPT_KEY] = String(this.lastRealAssistantPromptTokens);
    this.state[TEST_TIMEOUT_SECONDS_KEY] = String(this.measuredTimeoutSeconds);

    const now = Date.now();
    const merged: SharedState = loadState();
    for (const [sessionID, fresh] of this.freshDisplays) {
      const writerKey = sessionDataKey(sessionID, WRITER_BOOT_KEY);
      const writtenAtKey = sessionDataKey(sessionID, WRITTEN_AT_KEY);
      const writable = merged[writerKey] === BOOT_ID || now - Number(merged[writtenAtKey] ?? 0) > SESSION_WRITE_CLAIM_TTL_MS;
      if (!writable) continue;
      merged[sessionDataKey(sessionID, STATUS_KEY)] = fresh.status;
      merged[sessionDataKey(sessionID, COUNTDOWN_KEY)] = fresh.countdown;
      merged[sessionDataKey(sessionID, INDICATOR_KEY)] = fresh.indicator;
      merged[writerKey] = BOOT_ID;
      merged[writtenAtKey] = String(now);
    }
    for (const [key, value] of Object.entries(this.state)) {
      if (!key.startsWith(SESSION_DATA_PREFIX)) merged[key] = value;
    }
    const activeFresh = this.activeSessionID ? this.freshDisplays.get(this.activeSessionID) : undefined;
    if (activeFresh) {
      merged[STATUS_KEY] = activeFresh.status;
      merged[COUNTDOWN_KEY] = activeFresh.countdown;
      merged[INDICATOR_KEY] = activeFresh.indicator;
    }
    saveState(merged);
  }
}

const plugin: Plugin = async ({ client }) => {
  const controller = new IllBeBackController(client);
  controller.init();

  return {
    event: async ({ event }) => {
      await controller.handleEvent(event);
    },
    dispose: async () => {
      controller.destroy();
    },
  };
};

export default plugin;
