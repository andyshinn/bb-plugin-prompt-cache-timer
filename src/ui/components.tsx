// Surface components for the composer chip, context item, Info row and
// sidebar badge (SPEC §4.2). Each reads through the shared data layer.
import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_showErrorToast,
  useComposer,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadInfoProps,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { sidebarBadgeVisible } from "../cache-state.ts";
import type { ThreadCacheRow } from "../contract.ts";
import { TTL_OVERRIDES, type CacheState, type TtlOverride } from "../types.ts";
import {
  useCacheState,
  useLiveCacheState,
  useSetOverride,
  useSkewOffset,
  type ThreadCacheRows,
  type TimerConfig,
} from "./data.ts";
import {
  detailLines,
  isRunningStatus,
  isShown,
  labelsFor,
  OVERRIDE_LABELS,
  tooltipText,
  ttlSummary,
  type CacheTone,
} from "./present.ts";

const TONE_CLASSES: Record<CacheTone, string> = {
  active: "text-foreground",
  neutral: "text-muted-foreground",
  warning: "text-warning-text",
  expired: "text-destructive-text opacity-80",
  muted: "text-muted-foreground opacity-70",
};

function ClockGlyph({ tone, className }: { tone: CacheTone; className?: string }) {
  return (
    <Icon
      name="Clock"
      aria-hidden
      className={cn("size-3.5 shrink-0", tone === "active" && "animate-pulse", className)}
    />
  );
}

// ---------------------------------------------------------------------------
// Override picker (chip popover)

export function OverridePicker({
  threadId,
  current,
  onPicked,
}: {
  threadId: string;
  current: TtlOverride;
  onPicked?(): void;
}) {
  const setOverride = useSetOverride();
  const [pending, setPending] = useState<TtlOverride | null>(null);
  const selected = pending ?? current;
  return (
    <div role="radiogroup" aria-label="Prompt cache TTL for this thread" className="flex flex-wrap gap-1">
      {TTL_OVERRIDES.map((value) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={selected === value}
          className={cn(
            "rounded-md border border-border px-2 py-0.5 text-xs transition-colors hover:bg-state-hover",
            selected === value ? "bg-state-active text-foreground" : "text-muted-foreground",
          )}
          onClick={() => {
            if (value === current) return;
            setPending(value);
            setOverride(threadId, value)
              .then(() => onPicked?.())
              .catch((error: unknown) =>
                experimental_showErrorToast({ error, fallbackMessage: "Couldn't change the prompt cache TTL" }),
              )
              .finally(() => setPending(null));
          }}
        >
          {OVERRIDE_LABELS[value]}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Composer action chip

function CacheDetails({ state, row }: { state: CacheState; row: ThreadCacheRow | undefined }) {
  const offset = useSkewOffset();
  const lines = detailLines(state, row?.snapshot ?? null, offset);
  if (lines.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      {lines.map((line) => (
        <div key={line.label} className="contents">
          <dt className="text-muted-foreground">{line.label}</dt>
          <dd className="text-foreground tabular-nums">{line.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CacheChipForThread({ threadId }: { threadId: string }) {
  const { state, row, config } = useCacheState(threadId);
  const [open, setOpen] = useState(false);
  const labels = labelsFor(state);
  if (!config.settings.showComposerChip || !labels) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={labels.aria}
          data-cache-state={state.kind}
          className={cn("h-8 gap-1 rounded-full px-2 text-xs tabular-nums", TONE_CLASSES[labels.tone])}
        >
          <ClockGlyph tone={labels.tone} />
          <span>{labels.short}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-3 p-3">
        <div className="space-y-0.5">
          <div className={cn("flex items-center gap-1.5 text-sm font-medium", TONE_CLASSES[labels.tone])}>
            <ClockGlyph tone={labels.tone} />
            <span>Prompt cache: {labels.long}</span>
          </div>
          {state.ttl?.estimated ? (
            <p className="text-xs text-muted-foreground">
              Estimated{state.ttl.note ? ` (${state.ttl.note})` : ""}: this provider doesn't report its TTL.
            </p>
          ) : null}
        </div>
        <CacheDetails state={state} row={row} />
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">TTL for this thread</div>
          <OverridePicker threadId={threadId} current={row?.override ?? "auto"} />
        </div>
        <p className="text-[11px] text-muted-foreground">
          The TTL is an upper bound; the provider may evict the cache sooner.
        </p>
      </PopoverContent>
    </Popover>
  );
}

/** Composer action: only in thread composers, where a cache can exist. */
export function CacheChip() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <CacheChipForThread threadId={composer.scope.threadId} />;
}

// ---------------------------------------------------------------------------
// Thread context item

export function useContextItemVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const { state, config } = useCacheState(threadId, { granularity: "kind" });
  return config.settings.showContextItem && isShown(state);
}

export function ContextSummary({ threadId }: ExperimentalThreadContextSegmentProps) {
  const { state, row, config } = useCacheState(threadId);
  const offset = useSkewOffset();
  const labels = labelsFor(state);
  if (!config.settings.showContextItem || !labels) return null;
  return (
    <span
      className={cn("inline-flex items-center gap-1 text-xs tabular-nums", TONE_CLASSES[labels.tone])}
      title={tooltipText(state, row?.snapshot ?? null, offset)}
      aria-label={labels.aria}
      data-cache-state={state.kind}
    >
      <ClockGlyph tone={labels.tone} className="size-3" />
      <span>{labels.short}</span>
    </span>
  );
}

export function ContextCardRow({ threadId }: ExperimentalThreadContextCardProps) {
  const { state, row, config } = useCacheState(threadId);
  const offset = useSkewOffset();
  const labels = labelsFor(state);
  if (!config.settings.showContextItem || !labels) return null;
  return (
    <ThreadContextCardRow
      icon="Clock"
      label="Prompt cache"
      title={tooltipText(state, row?.snapshot ?? null, offset)}
      trailing={
        <span className={cn("tabular-nums", TONE_CLASSES[labels.tone])} aria-label={labels.aria} data-cache-state={state.kind}>
          {labels.short}
        </span>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Thread Info tab row

export function InfoRow({ threadId }: ExperimentalThreadInfoProps) {
  const { state, row, config } = useCacheState(threadId);
  const offset = useSkewOffset();
  const labels = labelsFor(state);
  if (!config.settings.showInfoRow || !labels) return null;
  const text = [labels.long, ttlSummary(state)].filter(Boolean).join(" · ");
  return (
    <DetailRow label="Prompt cache" icon="Clock">
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              className={cn("tabular-nums", TONE_CLASSES[labels.tone])}
              aria-label={labels.aria}
              data-cache-state={state.kind}
            >
              {text}
            </span>
          </TooltipTrigger>
          <TooltipContent className="whitespace-pre-line">
            {tooltipText(state, row?.snapshot ?? null, offset)}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </DetailRow>
  );
}

// ---------------------------------------------------------------------------
// Sidebar row badge

export interface SidebarBadgeData {
  rows: ThreadCacheRows;
  config: TimerConfig;
}

export function SidebarBadge({ thread, data }: ExperimentalThreadRowMetadataProps<SidebarBadgeData>) {
  const row = data.rows[thread.id];
  const state = useLiveCacheState({ row, isRunning: isRunningStatus(thread.status), config: data.config });
  const offset = useSkewOffset();
  const { sidebarBadge, recentExpiredMinutes } = data.config.settings;
  const labels = labelsFor(state);
  if (!labels || !sidebarBadgeVisible(state, sidebarBadge, recentExpiredMinutes)) return null;
  return (
    <span
      className={cn("inline-flex items-center gap-0.5 text-[11px] tabular-nums", TONE_CLASSES[labels.tone])}
      title={tooltipText(state, row?.snapshot ?? null, offset)}
      aria-label={labels.aria}
      data-cache-state={state.kind}
    >
      <ClockGlyph tone={labels.tone} className="size-3" />
      <span>{labels.short}</span>
    </span>
  );
}
