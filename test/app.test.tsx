// @vitest-environment jsdom
// Slot tests for every surface (SPEC §8): warm / expiring / expired / unknown,
// estimates, settings off, and the override writes.
import { act, fireEvent, waitFor } from "@testing-library/react";
import type {
  ExperimentalThread,
  ExperimentalThreadState,
  PluginSidebarThread,
  PluginThreadActionItemInput,
  PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, test } from "vitest";
import type { rpcContract, ThreadCacheRow } from "../src/contract.ts";
import { HOUR, MINUTE } from "../src/ttl-table.ts";
import type { CacheSnapshot, TtlOverride } from "../src/types.ts";
import type { SidebarBadgeData } from "../src/ui/components.tsx";

const app = await loadPluginApp(() => import("../app.tsx"));

type Scenario = "warm" | "expiring" | "expired" | "unknown" | "estimate" | "none";

function snapshotFor(scenario: Scenario, threadId: string): CacheSnapshot | null {
  if (scenario === "unknown") return null;
  const now = Date.now();
  const ago = { warm: 5 * MINUTE, expiring: 58 * MINUTE, expired: 75 * MINUTE + 30_000, estimate: 5 * MINUTE, none: 5 * MINUTE }[
    scenario
  ];
  const estimate = scenario === "estimate";
  return {
    threadId,
    providerId: estimate ? "codex" : "claude-code",
    model: estimate ? "gpt-6.3" : "claude-opus-5-5",
    serviceTier: null,
    anchorAt: now - ago,
    anchorIsFallback: false,
    usageAt: now - ago + 1000,
    reportedTtlMs: estimate ? null : HOUR,
    lastUsage:
      scenario === "none"
        ? { inputTokens: 100, cachedInputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10 }
        : { inputTokens: 6, cachedInputTokens: 40_000, cacheReadInputTokens: 39_000, cacheWriteInputTokens: 1_000, outputTokens: 500 },
    resetAt: null,
    lastSeq: 10,
  };
}

function rowFor(scenario: Scenario, threadId: string, override: TtlOverride = "auto"): ThreadCacheRow {
  return { snapshot: snapshotFor(scenario, threadId), override, serverNow: Date.now() };
}

function threadState(id: string, status: ExperimentalThread["status"] = "idle"): ExperimentalThreadState {
  return { status: "ready", thread: { id, status } as unknown as ExperimentalThread };
}

interface Setup {
  scenarios?: Record<string, Scenario>;
  overrides?: Record<string, TtlOverride>;
  settings?: Record<string, string | number | boolean>;
  status?: ExperimentalThread["status"];
}

function options({ scenarios = { thr_1: "warm" }, overrides = {}, settings, status = "idle" }: Setup = {}) {
  const current = { ...overrides };
  const opts: RenderSlotOptions<typeof rpcContract> = {
    context: { projectId: "p1", threadId: "thr_1" },
    settings,
    threads: Object.fromEntries(Object.keys(scenarios).map((id) => [id, threadState(id, status)])),
    rpc: {
      cacheState: () => ({}),
      threadCache: ({ keys }) =>
        Object.fromEntries(keys.map((key) => [key, rowFor(scenarios[key] ?? "unknown", key, current[key] ?? "auto")])),
      setOverride: ({ threadId, override }) => {
        current[threadId] = override;
        return { override };
      },
    },
  };
  return opts;
}

/** Let the keyed read resolve so "renders nothing" assertions are meaningful. */
async function settle(slot: { inspection: { rpcCalls: { method: string }[] } }) {
  await waitFor(() => expect(slot.inspection.rpcCalls.some((call) => call.method === "threadCache")).toBe(true));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

let unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts) unmount();
  unmounts = [];
});
function track<T extends { lifecycle: { unmount(): void } }>(slot: T): T {
  unmounts.push(() => slot.lifecycle.unmount());
  return slot;
}

// ---------------------------------------------------------------------------

describe("registrations", () => {
  test("register every surface", () => {
    expect(app.composerCustomizations.map((c) => [c.id, c.scopes])).toEqual([["prompt-cache-timer", ["thread"]]]);
    expect(app.threadContextItems.map((item) => item.id)).toEqual(["prompt-cache"]);
    expect(app.threadInfoRows.map((row) => row.id)).toEqual(["prompt-cache"]);
    expect(app.threadRowMetadata.map((row) => row.id)).toEqual(["prompt-cache"]);
    expect(app.threadActions.map((action) => action.id)).toEqual(["prompt-cache-ttl"]);
  });
});

describe("composer chip", () => {
  const chip = () => app.composerCustomizations[0]!.actions![0]!;

  test("warm shows the remaining minutes with an accessible label", async () => {
    const slot = track(renderSlot(chip(), {}, options()));
    const button = await slot.findByRole("button", { name: /Prompt cache: 55 minutes left/ });
    expect(button.textContent).toBe("55m");
    expect(button.dataset.cacheState).toBe("warm");
  });

  test("expiring switches to m:ss", async () => {
    const slot = track(renderSlot(chip(), {}, options({ scenarios: { thr_1: "expiring" } })));
    const button = await slot.findByRole("button", { name: /Prompt cache:/ });
    expect(button.dataset.cacheState).toBe("expiring");
    expect(button.textContent).toMatch(/^[12]:\d\d$/);
  });

  test("expired", async () => {
    const slot = track(renderSlot(chip(), {}, options({ scenarios: { thr_1: "expired" } })));
    const button = await slot.findByRole("button", { name: /expired 15m ago/ });
    expect(button.textContent).toBe("Expired");
  });

  test("estimates get a ~ prefix", async () => {
    const slot = track(renderSlot(chip(), {}, options({ scenarios: { thr_1: "estimate" } })));
    const button = await slot.findByRole("button", { name: /about 25 minutes left/ });
    expect(button.textContent).toBe("~25m");
  });

  test("a running thread shows active", async () => {
    const slot = track(renderSlot(chip(), {}, options({ status: "active" })));
    const button = await slot.findByRole("button", { name: /active/ });
    expect(button.textContent).toBe("Active");
  });

  test("unknown renders nothing", async () => {
    const slot = track(renderSlot(chip(), {}, options({ scenarios: { thr_1: "unknown" } })));
    await settle(slot);
    expect(slot.queryByRole("button")).toBeNull();
  });

  test("the hide override renders nothing", async () => {
    const slot = track(renderSlot(chip(), {}, options({ overrides: { thr_1: "hide" } })));
    await settle(slot);
    expect(slot.queryByRole("button")).toBeNull();
  });

  test("setting off renders nothing", async () => {
    const slot = track(renderSlot(chip(), {}, options({ settings: { showComposerChip: false } })));
    await settle(slot);
    expect(slot.queryByRole("button")).toBeNull();
  });

  test("hidden in the new-thread composer", async () => {
    const opts = options();
    opts.context = { projectId: "p1", threadId: null };
    const slot = track(renderSlot(chip(), {}, opts));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(slot.queryByRole("button")).toBeNull();
    expect(slot.inspection.rpcCalls).toEqual([]);
  });

  test("the popover shows details and writes the override", async () => {
    const slot = track(renderSlot(chip(), {}, options()));
    fireEvent.click(await slot.findByRole("button", { name: /Prompt cache:/ }));
    await slot.findByText("TTL for this thread");
    expect(slot.getByText("Reported by provider")).toBeTruthy();
    expect(slot.getByText("39,000 tokens")).toBeTruthy();
    expect(slot.getByText("1,000 tokens")).toBeTruthy();
    expect(slot.getByRole("radio", { name: "Auto" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(slot.getByRole("radio", { name: "30 min" }));
    await waitFor(() =>
      expect(slot.inspection.rpcCalls).toContainEqual({
        method: "setOverride",
        input: { threadId: "thr_1", override: "30m" },
      }),
    );
  });
});

describe("thread context item", () => {
  const item = () => app.threadContextItems[0]!;
  const segmentProps = {
    threadId: "thr_1",
    projectId: "p1",
    environment: null,
    segments: [],
    isExpanded: false,
    onToggle() {},
    toggleRef() {},
    collapseRef() {},
  };

  function VisibleProbe() {
    return <span data-testid="visible">{String(item().banner!.useVisible!({ threadId: "thr_1", projectId: "p1", environment: null }))}</span>;
  }

  test.each([
    ["warm", "true"],
    ["expiring", "true"],
    ["expired", "true"],
    ["unknown", "false"],
  ] as const)("useVisible for %s is %s", async (scenario, expected) => {
    const slot = track(renderSlot({ component: VisibleProbe }, {}, options({ scenarios: { thr_1: scenario } })));
    await settle(slot);
    expect(slot.getByTestId("visible").textContent).toBe(expected);
  });

  test("useVisible is false with the setting off", async () => {
    const slot = track(renderSlot({ component: VisibleProbe }, {}, options({ settings: { showContextItem: false } })));
    await settle(slot);
    expect(slot.getByTestId("visible").textContent).toBe("false");
  });

  test("banner summary shows the short label", async () => {
    const slot = track(renderSlot({ component: item().banner!.summary }, segmentProps, options()));
    expect((await slot.findByLabelText(/55 minutes left/)).textContent).toBe("55m");
  });

  test.each([
    ["warm", "55m"],
    ["estimate", "~25m"],
    ["expired", "Expired"],
  ] as const)("card row for %s", async (scenario, trailing) => {
    const card = item().card!;
    expect(card.kind).toBe("row");
    const slot = track(
      renderSlot({ component: card.component }, { threadId: "thr_1", projectId: "p1", environment: null }, options({ scenarios: { thr_1: scenario } })),
    );
    await slot.findByText(trailing);
    expect(slot.getByText("Prompt cache")).toBeTruthy();
  });

  test("card row renders nothing for unknown or with the setting off", async () => {
    const card = item().card!;
    const props = { threadId: "thr_1", projectId: "p1", environment: null };
    const unknown = track(renderSlot({ component: card.component }, props, options({ scenarios: { thr_1: "unknown" } })));
    await settle(unknown);
    expect(unknown.queryByText("Prompt cache")).toBeNull();
    const off = track(renderSlot({ component: card.component }, props, options({ settings: { showContextItem: false } })));
    await settle(off);
    expect(off.queryByText("Prompt cache")).toBeNull();
  });
});

describe("Info tab row", () => {
  const row = () => app.threadInfoRows[0]!;
  const props = { threadId: "thr_1", projectId: "p1", environment: null };

  test.each([
    ["warm", "55m left · 1h TTL (reported)"],
    ["estimate", "~25m left · ~30m TTL (estimate)"],
    ["expired", "Expired 15m ago · 1h TTL (reported)"],
    ["none", "No cache · 1h TTL (reported)"],
  ] as const)("%s", async (scenario, text) => {
    const slot = track(renderSlot(row(), props, options({ scenarios: { thr_1: scenario } })));
    expect(await slot.findByText(text)).toBeTruthy();
  });

  test("expiring", async () => {
    const slot = track(renderSlot(row(), props, options({ scenarios: { thr_1: "expiring" } })));
    const value = await slot.findByText(/left · 1h TTL/);
    expect(value.dataset.cacheState).toBe("expiring");
  });

  test("unknown and setting off render nothing", async () => {
    const unknown = track(renderSlot(row(), props, options({ scenarios: { thr_1: "unknown" } })));
    await settle(unknown);
    expect(unknown.queryByText("Prompt cache")).toBeNull();
    const off = track(renderSlot(row(), props, options({ settings: { showInfoRow: false } })));
    await settle(off);
    expect(off.queryByText("Prompt cache")).toBeNull();
  });
});

describe("sidebar badge", () => {
  const reg = () => app.threadRowMetadata[0]! as unknown as {
    useData(input: { threads: readonly PluginSidebarThread[] }): SidebarBadgeData;
    component: (props: { thread: PluginSidebarThread; data: SidebarBadgeData }) => React.ReactNode;
  };
  const threads = ["thr_warm", "thr_expiring", "thr_expired", "thr_old", "thr_unknown", "thr_running"].map(
    (id) => ({ id, status: id === "thr_running" ? "active" : "idle" }) as unknown as PluginSidebarThread,
  );
  const scenarios: Record<string, Scenario> = {
    thr_warm: "warm",
    thr_expiring: "expiring",
    thr_expired: "expired",
    thr_old: "expired",
    thr_unknown: "unknown",
    thr_running: "warm",
  };

  function Harness() {
    const { useData, component: Badge } = reg();
    const data = useData({ threads });
    return (
      <ul>
        {threads.map((thread) => (
          <li key={thread.id} data-testid={thread.id}>
            <Badge thread={thread} data={data} />
          </li>
        ))}
      </ul>
    );
  }

  function render(settings?: Record<string, string | number | boolean>) {
    const slot = track(renderSlot({ component: Harness }, {}, options({ scenarios, settings })));
    return slot;
  }

  test("warmAndRecent (default) shows warm, expiring and recently expired", async () => {
    const slot = render({ recentExpiredMinutes: 30 });
    await waitFor(() => expect(slot.getByTestId("thr_warm").textContent).toBe("55m"));
    expect(slot.getByTestId("thr_expiring").textContent).toMatch(/^[12]:\d\d$/);
    expect(slot.getByTestId("thr_expired").textContent).toBe("Expired");
    expect(slot.getByTestId("thr_unknown").textContent).toBe("");
    expect(slot.getByTestId("thr_running").textContent).toBe("");
    // One keyed read for every thread.
    const reads = slot.inspection.rpcCalls.filter((call) => call.method === "threadCache");
    expect(reads).toHaveLength(1);
    expect((reads[0]!.input as { keys: string[] }).keys).toHaveLength(threads.length);
  });

  test("warmAndRecent drops expired badges past the window", async () => {
    const slot = render({ recentExpiredMinutes: 10 });
    await waitFor(() => expect(slot.getByTestId("thr_warm").textContent).toBe("55m"));
    expect(slot.getByTestId("thr_expired").textContent).toBe("");
  });

  test("warm hides expired", async () => {
    const slot = render({ sidebarBadge: "warm" });
    await waitFor(() => expect(slot.getByTestId("thr_warm").textContent).toBe("55m"));
    expect(slot.getByTestId("thr_expired").textContent).toBe("");
  });

  test("always also shows active", async () => {
    const slot = render({ sidebarBadge: "always" });
    await waitFor(() => expect(slot.getByTestId("thr_running").textContent).toBe("Active"));
    expect(slot.getByTestId("thr_unknown").textContent).toBe("");
  });

  test("off shows nothing and reads nothing", async () => {
    const slot = render({ sidebarBadge: "off" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(slot.inspection.rpcCalls).toEqual([]);
    for (const thread of threads) expect(slot.getByTestId(thread.id).textContent).toBe("");
  });
});

describe("thread action", () => {
  const reg = () => app.threadActions[0]! as PluginThreadActionRegistration<unknown>;

  function Harness({ pick }: { pick: string }) {
    const registration = reg();
    const data = registration.useData!({ threadIds: ["thr_1"], experimental_threads: [] });
    const action = registration.item({
      thread: { id: "thr_1" },
      data,
    } as unknown as PluginThreadActionItemInput<unknown>);
    return (
      <div>
        <span data-testid="detail">{action?.detail}</span>
        <span data-testid="selected">{action?.choices?.items.find((choice) => choice.selected)?.id}</span>
        <span data-testid="choices">{action?.choices?.items.map((choice) => choice.id).join(",")}</span>
        <button type="button" onClick={() => void action?.run({ value: pick, requestRename() {} })}>
          pick
        </button>
      </div>
    );
  }

  test("shows the current override and writes a new one", async () => {
    const slot = track(renderSlot({ component: Harness }, { pick: "1h" }, options({ overrides: { thr_1: "30m" } })));
    await waitFor(() => expect(slot.getByTestId("detail").textContent).toBe("30 min"));
    expect(slot.getByTestId("selected").textContent).toBe("30m");
    expect(slot.getByTestId("choices").textContent).toBe("auto,5m,30m,1h,12h,24h,hide");
    fireEvent.click(slot.getByText("pick"));
    await waitFor(() =>
      expect(slot.inspection.rpcCalls).toContainEqual({ method: "setOverride", input: { threadId: "thr_1", override: "1h" } }),
    );
  });

  test("defaults to Auto and ignores unknown values", async () => {
    const slot = track(renderSlot({ component: Harness }, { pick: "forever" }, options()));
    await settle(slot);
    expect(slot.getByTestId("detail").textContent).toBe("Auto");
    fireEvent.click(slot.getByText("pick"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(slot.inspection.rpcCalls.some((call) => call.method === "setOverride")).toBe(false);
  });
});
