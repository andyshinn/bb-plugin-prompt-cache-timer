// Prompt Cache Timer frontend (SPEC §4.2): composer chip, thread context
// item, Info tab row, sidebar row badge, and the per-thread TTL action.
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS as ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS as ROW_GROUPS,
  type ExperimentalThreadRowMetadataDataInput,
  type PluginThreadActionDataInput,
} from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import { TTL_OVERRIDES, type TtlOverride } from "./src/types.ts";
import {
  CacheChip,
  ContextCardRow,
  ContextSummary,
  InfoRow,
  SidebarBadge,
  useContextItemVisible,
  type SidebarBadgeData,
} from "./src/ui/components.tsx";
import { useSetOverride, useThreadCache, useTimerConfig, type ThreadCacheRows } from "./src/ui/data.ts";
import { OVERRIDE_LABELS } from "./src/ui/present.ts";

const NO_THREADS: readonly string[] = [];

function useSidebarBadgeData({ threads }: ExperimentalThreadRowMetadataDataInput): SidebarBadgeData {
  const config = useTimerConfig();
  const enabled = config.settings.sidebarBadge !== "off";
  const ids = useMemo(() => (enabled ? threads.map((thread) => thread.id) : NO_THREADS), [enabled, threads]);
  const rows = useThreadCache(ids);
  return useMemo(() => ({ rows, config }), [rows, config]);
}

interface TtlActionData {
  rows: ThreadCacheRows;
  setOverride(threadId: string, override: TtlOverride): Promise<void>;
}

function useTtlActionData({ threadIds }: PluginThreadActionDataInput): TtlActionData {
  const rows = useThreadCache(threadIds);
  const setOverride = useSetOverride();
  return useMemo(() => ({ rows, setOverride }), [rows, setOverride]);
}

function isOverride(value: unknown): value is TtlOverride {
  return typeof value === "string" && (TTL_OVERRIDES as readonly string[]).includes(value);
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "prompt-cache-timer",
    scopes: ["thread"],
    actions: [{ id: "cache-chip", component: CacheChip }],
  });

  app.slots.experimental_threadContextItem({
    id: "prompt-cache",
    title: "Prompt cache",
    group: ROW_GROUPS.thread,
    order: 90,
    banner: { summary: ContextSummary, useVisible: useContextItemVisible },
    card: { row: ContextCardRow },
  });

  app.slots.experimental_threadInfoRow({
    id: "prompt-cache",
    group: ROW_GROUPS.thread,
    order: 90,
    component: InfoRow,
  });

  app.slots.experimental_threadRowMetadata<SidebarBadgeData>({
    id: "prompt-cache",
    order: 50,
    useData: useSidebarBadgeData,
    component: SidebarBadge,
  });

  app.slots.experimental_threadAction<TtlActionData>({
    id: "prompt-cache-ttl",
    title: "Prompt cache TTL",
    icon: "Clock",
    group: ACTION_GROUPS.settings,
    useData: useTtlActionData,
    item({ thread, data }) {
      const current = data?.rows[thread.id]?.override ?? "auto";
      return {
        label: "Prompt cache TTL",
        detail: OVERRIDE_LABELS[current],
        icon: "Clock",
        choices: {
          heading: "Prompt cache TTL",
          hint: "Auto uses the TTL the provider reports, or an estimate. Hide removes the timer for this thread.",
          items: TTL_OVERRIDES.map((id) => ({ id, label: OVERRIDE_LABELS[id], selected: id === current })),
        },
        run: async ({ value }) => {
          if (!data || !isOverride(value) || value === current) return;
          await data.setOverride(thread.id, value);
        },
      };
    },
  });
});
