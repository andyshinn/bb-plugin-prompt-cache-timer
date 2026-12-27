// Settings descriptors (SPEC §6) and a parser for the app's `useSettings().values`.
import { z } from "zod";
import { parseTtlTable } from "./ttl-table.ts";
import { DEFAULT_SETTINGS, type SidebarBadgeMode, type TimerSettings } from "./types.ts";

const SIDEBAR_MODES = ["off", "warm", "warmAndRecent", "always"] as const satisfies readonly SidebarBadgeMode[];

export const settingsDescriptors = {
  showComposerChip: {
    type: "boolean",
    label: "Show the timer in the composer",
    default: DEFAULT_SETTINGS.showComposerChip,
  },
  showContextItem: {
    type: "boolean",
    label: "Show the timer in the thread context row and card",
    default: DEFAULT_SETTINGS.showContextItem,
  },
  showInfoRow: {
    type: "boolean",
    label: "Show the timer in the thread Info tab",
    default: DEFAULT_SETTINGS.showInfoRow,
  },
  sidebarBadge: {
    type: "select",
    label: "Sidebar badge (needs Organize → Rows → Metadata)",
    options: [...SIDEBAR_MODES] as string[],
    experimental_optionLabels: {
      off: "Off",
      warm: "Only while warm",
      warmAndRecent: "While warm and recently expired",
      always: "Always",
    },
    default: DEFAULT_SETTINGS.sidebarBadge,
  },
  recentExpiredMinutes: {
    type: "number",
    label: "Keep showing expired badges for (minutes)",
    experimental_schema: z.number().int().min(1).max(1440),
    default: DEFAULT_SETTINGS.recentExpiredMinutes,
  },
  warnPercent: {
    type: "number",
    label: "Warn when this share of the TTL is left (%)",
    experimental_schema: z.number().min(0).max(100),
    default: DEFAULT_SETTINGS.warnPercent,
  },
  warnMinSeconds: {
    type: "number",
    label: "Warn at least this many seconds before expiry",
    experimental_schema: z.number().int().min(0).max(3600),
    default: DEFAULT_SETTINGS.warnMinSeconds,
  },
  showEstimates: {
    type: "boolean",
    label: "Show estimated timers for providers that don't report a TTL (Codex, ACP)",
    default: DEFAULT_SETTINGS.showEstimates,
  },
  ttlTable: {
    type: "string",
    label: 'TTL table: JSON array of {"provider","model"?,"ttl"}, checked before built-in defaults',
    experimental_multiline: true,
    experimental_schema: z.string().max(20_000).refine(
      (value) => parseTtlTable(value).ok,
      { message: "Invalid TTL table. Example: [{\"provider\":\"codex\",\"model\":\"gpt-6*\",\"ttl\":\"30m\"}]" },
    ),
    default: DEFAULT_SETTINGS.ttlTable,
  },
  keepWarmLogDir: {
    type: "string",
    label: "Folder with <session id>.jsonl logs of requests that kept a Claude Code cache warm outside bb (empty: off)",
    default: "",
  },
} as const;

/** Read settings values from untrusted input (the app's `useSettings().values`), falling back to defaults. */
export function readSettings(values: Record<string, unknown> | undefined): TimerSettings {
  const v = values ?? {};
  const bool = (key: keyof TimerSettings) =>
    typeof v[key] === "boolean" ? (v[key] as boolean) : (DEFAULT_SETTINGS[key] as boolean);
  const num = (key: keyof TimerSettings, min: number, max: number) => {
    const n = v[key];
    return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max
      ? n
      : (DEFAULT_SETTINGS[key] as number);
  };
  const mode = v.sidebarBadge;
  return {
    showComposerChip: bool("showComposerChip"),
    showContextItem: bool("showContextItem"),
    showInfoRow: bool("showInfoRow"),
    sidebarBadge: SIDEBAR_MODES.includes(mode as SidebarBadgeMode)
      ? (mode as SidebarBadgeMode)
      : DEFAULT_SETTINGS.sidebarBadge,
    recentExpiredMinutes: num("recentExpiredMinutes", 1, 1440),
    warnPercent: num("warnPercent", 0, 100),
    warnMinSeconds: num("warnMinSeconds", 0, 3600),
    showEstimates: bool("showEstimates"),
    ttlTable: typeof v.ttlTable === "string" ? v.ttlTable : DEFAULT_SETTINGS.ttlTable,
  };
}
