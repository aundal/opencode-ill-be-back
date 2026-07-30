/** @jsxImportSource @opentui/solid */

import { createMemo, createSignal, For, Show, onCleanup, onMount } from "solid-js";

const PLUGIN_ID = "ill-be-back-sidebar";
const DEFAULT_STATUS = "Status: Idle\nLast Ping: -\nLast Ping Time: -\nLast Ping Proof: -\n\nSession: 0.00 USD (0 pings)\nTotal: 0.00 USD (0 pings)";
const DEFAULT_COUNTDOWN = "-:--";
const DEFAULT_INDICATOR = "●";
const REFRESH_MS = 1000;
const EXPANDED_KV_KEY = "ill_be_back_expanded";
const VISIBLE_KV_KEY = "ill_be_back_visible";
const ACTION_KEY = "__illBeBackAction";
const ACTION_ID_KEY = "__illBeBackActionID";
const ACTION_SESSION_ID_KEY = "__illBeBackActionSessionID";
const SESSION_DATA_PREFIX = "__illBeBackSessionData:";

type SidebarState = {
  status: string;
  visible?: boolean;
  countdown?: string;
  indicator?: string;
};

function currentSessionID(api: any) {
  const route = api.route?.current;
  return route?.name === "session" && typeof route.params?.sessionID === "string" ? route.params.sessionID : undefined;
}

function sessionDataKey(sessionID: string, key: string): string {
  return `${SESSION_DATA_PREFIX}${sessionID}:${key}`;
}

async function readState(api: any, sessionID?: string) {
  try {
    if (typeof Bun === "undefined") return;
    const configDir = api.state?.path?.config;
    if (!configDir) return;
    const file = Bun.file(`${String(configDir).replace(/[\\/]+$/, "")}/ill-be-back-state.json`);
    if (!(await file.exists())) return;
    const data = await file.json();
    const status = sessionID && typeof data?.[sessionDataKey(sessionID, "__sidebarStatus")] === "string" ? data[sessionDataKey(sessionID, "__sidebarStatus")] : data?.__sidebarStatus;
    const countdown = sessionID && typeof data?.[sessionDataKey(sessionID, "__sidebarCountdown")] === "string" ? data[sessionDataKey(sessionID, "__sidebarCountdown")] : data?.__sidebarCountdown;
    const indicator = sessionID && typeof data?.[sessionDataKey(sessionID, "__sidebarIndicator")] === "string" ? data[sessionDataKey(sessionID, "__sidebarIndicator")] : data?.__sidebarIndicator;
    return {
      status: typeof status === "string" ? status : DEFAULT_STATUS,
      visible: data?.__sidebarVisible !== "false",
      countdown: typeof countdown === "string" ? countdown : DEFAULT_COUNTDOWN,
      indicator: typeof indicator === "string" ? indicator : DEFAULT_INDICATOR,
    } satisfies SidebarState;
  } catch {
    return;
  }
}

async function writeAction(api: any, action: string, sessionID?: string) {
  try {
    if ((action === "start" || action.startsWith("start:") || action === "test") && !sessionID) return;
    if (typeof Bun === "undefined") return;
    const configDir = api.state?.path?.config;
    if (!configDir) return;
    const path = `${String(configDir).replace(/[\\/]+$/, "")}/ill-be-back-state.json`;
    const file = Bun.file(path);
    const current = (await file.exists()) ? await file.json() : {};
    const next = {
      ...(current && typeof current === "object" ? current : {}),
      [ACTION_KEY]: action,
      [ACTION_ID_KEY]: `${Date.now()}:${Math.random().toString(36).slice(2)}`,
      [ACTION_SESSION_ID_KEY]: sessionID ?? "",
    };
    await Bun.write(path, JSON.stringify(next, null, 2));
  } catch {}
}

function moneyValue(line: string) {
  const match = /: ([+-]?\d+(?:\.\d+)?) USD/.exec(line);
  return match ? Number(match[1]) : 0;
}

function splitMoneyLine(line: string) {
  const match = /^(Session: |Total: )([+-]?\d+(?:\.\d+)?) USD(.*)$/.exec(line);
  if (!match) return;
  return {
    prefix: match[1],
    amount: `${match[2]} USD`,
    suffix: match[3],
  };
}

function countdownSeconds(value: string | undefined) {
  if (!value || value === DEFAULT_COUNTDOWN) return 0;
  const full = /^(\d+):(\d{2})$/.exec(value);
  if (full) return Number(full[1]) * 60 + Number(full[2]);
  const short = /^(\d+)s$/.exec(value);
  if (short) return Number(short[1]);
  const minutes = /^(\d+)m$/.exec(value);
  if (minutes) return Number(minutes[1]) * 60;
  return 0;
}

function SidebarView(props: { api: any; sessionID?: string }) {
  const [state, setState] = createSignal<SidebarState>({ status: DEFAULT_STATUS, visible: true, countdown: DEFAULT_COUNTDOWN, indicator: DEFAULT_INDICATOR });
  const [expanded, setExpanded] = createSignal(false);

  onMount(() => {
    try {
      setExpanded(props.api.kv?.get?.(EXPANDED_KV_KEY, false) === true);
    } catch {}

    const refresh = async () => {
      const next = await readState(props.api, props.sessionID);
      if (!next) return;
      setState(next);
      try {
        props.api.kv?.set?.(VISIBLE_KV_KEY, next.visible !== false);
      } catch {}
    };

    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, REFRESH_MS);

    onCleanup(() => clearInterval(timer));
  });

  const theme = () => props.api.theme.current;
  const lines = createMemo(() => (state().status || DEFAULT_STATUS).split("\n").filter(Boolean));
  const visible = createMemo(() => state().visible !== false && props.api.kv?.get?.(VISIBLE_KV_KEY, true) !== false);
  const indicatorColor = createMemo(() => {
    const indicator = state().indicator || DEFAULT_INDICATOR;
    const seconds = countdownSeconds(state().countdown);
    if (indicator === DEFAULT_INDICATOR || seconds <= 0) return "black";
    if (seconds <= 60) return "yellow";
    return "green";
  });

  const toggleExpanded = () => {
    const next = !expanded();
    setExpanded(next);
    try {
      props.api.kv?.set?.(EXPANDED_KV_KEY, next);
    } catch {}
  };

  return (
    <Show when={visible()}>
      <box flexDirection="column">
        <box flexDirection="row" gap={1} onMouseDown={toggleExpanded}>
          <text fg={theme().text}>
            <b>{expanded() ? "▼" : "▶"}</b>
          </text>
          <text fg={theme().text}>
            <b>{`I'll Be Back (${state().countdown || DEFAULT_COUNTDOWN}) `}</b>
            <span style={{ fg: indicatorColor() }}><b>{state().indicator || DEFAULT_INDICATOR}</b></span>
          </text>
        </box>
        <Show when={expanded()}>
          <For each={lines()}>
            {(line) => {
              const money = splitMoneyLine(line);
              if (money) {
                return (
                  <text fg={theme().textMuted}>
                    {money.prefix}
                    <span style={{ fg: moneyValue(line) > 0 ? theme().success : theme().error }}>{money.amount}</span>
                    {money.suffix}
                  </text>
                );
              }

              return <text fg={theme().textMuted}>{line}</text>;
            }}
          </For>
        </Show>
      </box>
    </Show>
  );
}

const plugin = {
  id: PLUGIN_ID,
  async tui(api: any) {
    api.keymap.registerLayer({
      commands: [
        {
          name: "illbeback.start",
          title: "Start I'll Be Back",
          desc: "Start keep-alive mode with a ping count",
          category: "Plugin",
          namespace: "palette",
          slashName: "illbeback",
          run: () => {
            api.ui.dialog.replace(() => (
              <api.ui.DialogPrompt
                title="I'll Be Back"
                placeholder="Ping count"
                value="5"
                onConfirm={(value: string) => {
                  const parsed = Number.parseInt(value.trim(), 10)
                  void writeAction(api, Number.isFinite(parsed) && parsed > 0 ? `start:${parsed}` : "start", currentSessionID(api))
                  api.ui.dialog.clear()
                }}
                onCancel={() => api.ui.dialog.clear()}
              />
            ))
            api.ui.dialog.setSize("medium")
          },
        },
        {
          name: "illbeback.toggle",
          title: "Toggle I'll Be Back sidebar",
          desc: "Show or hide the I'll Be Back sidebar",
          category: "Plugin",
          namespace: "palette",
          slashName: "illbeback-toggle",
          run: () => void writeAction(api, "toggle"),
        },
        {
          name: "illbeback.shorttimer",
          title: "Toggle I'll Be Back short timer",
          desc: "Switch title countdown between mm:ss and short format",
          category: "Plugin",
          namespace: "palette",
          slashName: "illbeback-shorttimer",
          run: () => void writeAction(api, "shorttimer"),
        },
        {
          name: "illbeback.test",
          title: "Test I'll Be Back timeout",
          desc: "Measure provider cache timeout and set a safe ping interval",
          category: "Plugin",
          namespace: "palette",
          slashName: "illbeback-test",
          run: () => void writeAction(api, "test", currentSessionID(api)),
        },
      ],
      bindings: [],
    });

    api.slots.register({
      order: 120,
      slots: {
        sidebar_content(props: { session_id?: string }) {
          return <SidebarView api={api} sessionID={props.session_id} />;
        },
      },
    });
  },
};

export default plugin;
