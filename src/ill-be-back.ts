import type { Plugin } from "@opencode-ai/plugin";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE_PATH = join(homedir(), ".config", "opencode", "ill-be-back-state.json");
const DEFAULT_INTERVAL_SECONDS = 240;
const DEFAULT_MAX_PINGS = 5;
const DEFAULT_TEST_DELAY_MINUTES = 5;
const TEST_PRECISION_MINUTES = 10 / 60;
const CACHE_TIMEOUT_SAFETY_FACTOR = 0.9;
const DEBUG = false;

const STATUS_KEY = "__sidebarStatus";
const COUNTDOWN_KEY = "__sidebarCountdown";
const INDICATOR_KEY = "__sidebarIndicator";
const VISIBLE_KEY = "__sidebarVisible";
const SHORT_TIMER_KEY = "__sidebarShortTimer";
const ACTIVE_SESSION_KEY = "__activeSessionID";
const ACTION_KEY = "__illBeBackAction";
const ACTION_ID_KEY = "__illBeBackActionID";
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
const CATALOG_URL = "https://models.dev/catalog.json";
const PING_MARKER = "[UN1QU3M2G]";
const PING_PREFIX = `I'll Be Back - Ping ${PING_MARKER} `;
const TEST_PREFIX = `I'll Be Back - Timeout Test ${PING_MARKER} `;

type SharedState = Record<string, string>;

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

function saveState(state: SharedState): void {
  try {
    mkdirSync(join(homedir(), ".config", "opencode"), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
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

function sessionDataKey(sessionID: string, key: string): string {
  return `${SESSION_DATA_PREFIX}${sessionID}:${key}`;
}

class IllBeBackController {
  private readonly client: any;
  private readonly state: SharedState;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeSessionID: string | null;
  private activeModel: { providerID: string; modelID: string } | null = null;
  private currentContextSize = 0;
  private secondsUntilNextPing = DEFAULT_INTERVAL_SECONDS;
  private countdownLive = false;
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
    this.activeSessionID = this.state[ACTIVE_SESSION_KEY] ?? null;
    this.lastActionID = this.state[ACTION_ID_KEY] ?? "";
    this.totalPingCount = Number.parseInt(this.state[TOTAL_PING_COUNT_KEY] ?? "0", 10) || 0;
    this.totalSavingsUsd = Number.parseFloat(this.state[TOTAL_SAVINGS_KEY] ?? "0") || 0;
    this.lastPingLabel = "-";
    this.lastPingTime = "-";
    this.lastPingProof = "-";
    this.baselineContextTokens = Number.parseInt(this.state[BASELINE_CONTEXT_KEY] ?? "0", 10) || 0;
    this.lastRealAssistantPromptTokens = Number.parseInt(this.state[LAST_REAL_ASSISTANT_PROMPT_KEY] ?? "0", 10) || 0;
    this.measuredTimeoutSeconds = Number.parseInt(this.state[TEST_TIMEOUT_SECONDS_KEY] ?? "0", 10) || 0;
    this.secondsUntilNextPing = this.getIntervalSeconds();
    if (this.activeSessionID) this.loadSessionAccounting(this.activeSessionID, true);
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
        this.writeState();
      }
    }

    if (event?.type === "message.updated" && info) {
      this.captureMessage(info);

      if (info.role === "assistant" && typeof info.tokens?.input === "number" && info.tokens.input > 0) {
        this.currentContextSize = info.tokens.input;
        if (!this.isPingAssistantMessage(info) && !this.isTimeoutTestAssistantMessage(info)) {
          this.lastRealAssistantPromptTokens = this.getPromptFootprintTokens(info.tokens);
        }
        this.secondsUntilNextPing = this.getIntervalSeconds();
        this.countdownLive = true;
        if (!this.awayModeActive) this.currentStatus = "Idle";
        if (this.pendingReturnSavings) {
          const savings = await this.calculateReturnSavings(info);
          this.sessionSavingsUsd += savings;
          this.totalSavingsUsd += savings;
          this.pendingReturnSavings = false;
        }
        this.writeState();
      }

      if (info.role === "user" && this.awayModeActive) {
        if (
          (typeof info.id === "string" && this.lastPingUserMessageID === info.id) ||
          this.awaitingPingUserEcho
        ) {
          return;
        }

        const text = getMessageText(info);
        if (text.startsWith(PING_PREFIX)) {
          return;
        }

        this.awayModeActive = false;
        this.countdownLive = false;
        this.secondsUntilNextPing = this.getIntervalSeconds();
        this.currentStatus = "Idle";
        this.pendingReturnSavings = this.pingCount > 0;
        this.writeState();
      }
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

  private activateSession(sessionID: string): void {
    if (this.activeSessionID === sessionID) return;
    this.saveSessionAccounting();
    this.activeSessionID = sessionID;
    this.state[ACTIVE_SESSION_KEY] = sessionID;
    this.loadSessionAccounting(sessionID);
    this.resetAwayCycle();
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

    if (this.timeoutTestActive) {
      await this.onTimeoutTestTick();
      this.writeState();
      return;
    }

    if (!this.countdownLive) {
      this.writeState();
      return;
    }

    if (this.secondsUntilNextPing > 0) {
      this.secondsUntilNextPing -= 1;
    }

    if (this.awayModeActive && this.secondsUntilNextPing <= 0) {
      if (this.pingInFlight) {
        this.writeState();
        return;
      }

      if (this.pingCount >= this.maxPings) {
        this.awayModeActive = false;
        this.countdownLive = false;
        this.currentStatus = "Cache lost!?";
        this.writeState();
        return;
      }

      await this.sendPing();
      this.writeState();
      return;
    }

    if (this.awayModeActive) {
      const left = Math.max(0, this.maxPings - this.pingCount);
      this.currentStatus = `${left} ${left === 1 ? "ping" : "pings"} left.`;
    } else {
      this.currentStatus = "Idle";
    }

    this.writeState();
  }

  private processAction(): void {
    const next = loadState();
    const actionID = next[ACTION_ID_KEY] ?? "";
    const action = next[ACTION_KEY] ?? "";
    if (!actionID || !action || actionID === this.lastActionID) return;

    this.lastActionID = actionID;
    this.state[ACTION_ID_KEY] = actionID;
    this.state[ACTION_KEY] = action;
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
              text: `${PING_PREFIX}${pingNumber}/${this.maxPings} - REPLY: OK`,
              synthetic: true,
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
      this.lastPingUserMessageID = typeof pingInfo?.parentID === "string" ? pingInfo.parentID : null;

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
              text: `${TEST_PREFIX}${formatMinutes(delay)} - REPLY: OK`,
              synthetic: true,
            },
          ],
        },
      });

      if (response?.error) {
        throw new Error(typeof response.error?.data?.message === "string" ? response.error.data.message : response.error.name || "Timeout test failed.");
      }

      const info = response?.data?.info;
      this.lastTimeoutTestUserMessageID = typeof info?.parentID === "string" ? info.parentID : null;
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

  private writeState(): void {
    this.saveSessionAccounting();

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
    this.state[STATUS_KEY] = [...debugLines, ...pendingLine, ...testLines, `Session: ${formatUsd(this.sessionSavingsUsd)} USD (${this.sessionPingCount} pings)`, `Total: ${formatUsd(this.totalSavingsUsd)} USD (${this.totalPingCount} pings)`].join("\n");
    this.state[COUNTDOWN_KEY] = this.timeoutTestActive
      ? (this.state[SHORT_TIMER_KEY] === "true" ? formatShortCountdown(this.timeoutTestCountdownSeconds) : formatFullCountdown(this.timeoutTestCountdownSeconds))
      : this.countdownLive
      ? (this.state[SHORT_TIMER_KEY] === "true" ? formatShortCountdown(this.secondsUntilNextPing) : formatFullCountdown(this.secondsUntilNextPing))
      : "-:--";
    this.state[INDICATOR_KEY] = this.timeoutTestActive ? "🧪" : this.awayModeActive ? `🟢 ${Math.max(0, this.maxPings - this.pingCount)}` : "⚫";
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
    saveState(this.state);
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
