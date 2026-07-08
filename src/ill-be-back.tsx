/** @jsxImportSource @opentui/solid */

import { createMemo, createSignal, For, Show, onCleanup, onMount } from "solid-js";

const PLUGIN_ID = "ill-be-back-sidebar";
const DEFAULT_STATUS = "Status: Idle\nLast Ping: -\nLast Ping Time: -\nLast Ping Proof: -\n\nSession: 0.00 USD (0 pings)\nTotal: 0.00 USD (0 pings)";
const DEFAULT_COUNTDOWN = "-:--";
const DEFAULT_INDICATOR = "⚫";
const REFRESH_MS = 1000;
const EXPANDED_KV_KEY = "ill_be_back_expanded";
const VISIBLE_KV_KEY = "ill_be_back_visible";
const ACTION_KEY = "__illBeBackAction";
const ACTION_ID_KEY = "__illBeBackActionID";

type SidebarState = {
  status: string;
  visible?: boolean;
  countdown?: string;
  indicator?: string;
};

async function readState(api: any) {
  try {
    if (typeof Bun === "undefined") return;
    const configDir = api.state?.path?.config;
    if (!configDir) return;
    const file = Bun.file(`${String(configDir).replace(/[\\/]+$/, "")}/ill-be-back-state.json`);
    if (!(await file.exists())) return;
    const data = await file.json();
    return {
      status: typeof data?.__sidebarStatus === "string" ? data.__sidebarStatus : DEFAULT_STATUS,
      visible: data?.__sidebarVisible !== "false",
      countdown: typeof data?.__sidebarCountdown === "string" ? data.__sidebarCountdown : DEFAULT_COUNTDOWN,
      indicator: typeof data?.__sidebarIndicator === "string" ? data.__sidebarIndicator : DEFAULT_INDICATOR,
    } satisfies SidebarState;
  } catch {
    return;
  }
}

async function writeAction(api: any, action: string) {
  try {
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

function SidebarView(props: { api: any }) {
  const [state, setState] = createSignal<SidebarState>({ status: DEFAULT_STATUS, visible: true, countdown: DEFAULT_COUNTDOWN, indicator: DEFAULT_INDICATOR });
  const [expanded, setExpanded] = createSignal(false);

  onMount(() => {
    try {
      setExpanded(props.api.kv?.get?.(EXPANDED_KV_KEY, false) === true);
    } catch {}

    const refresh = async () => {
      const next = await readState(props.api);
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
            <b>{`I'll Be Back (${state().countdown || DEFAULT_COUNTDOWN}) ${state().indicator || DEFAULT_INDICATOR}`}</b>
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
                  void writeAction(api, Number.isFinite(parsed) && parsed > 0 ? `start:${parsed}` : "start")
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
          run: () => void writeAction(api, "test"),
        },
      ],
      bindings: [],
    });

    api.slots.register({
      order: 120,
      slots: {
        sidebar_content() {
          return <SidebarView api={api} />;
        },
      },
    });
  },
};

export default plugin;
