import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { formatCompactTokenCount } from "../composerTelemetry.logic";
import type { TelemetryJumpTarget, TelemetryTurnTrend } from "../composerTelemetryDialog.logic";
import { formatCompactDuration, isJumpTargetActionable, UNAVAILABLE_DASH } from "./telemetryFormat";

interface TelemetryTurnTrendsChartProps {
  readonly turnTrends: readonly TelemetryTurnTrend[];
  readonly onJumpToTarget?: ((target: TelemetryJumpTarget) => void) | undefined;
}

const CHART_W = 620;
const CHART_H = 128;
const PAD_L = 44;
const PAD_R = 36;
const PAD_T = 18;
const PAD_B = 18;

function resolveTurnTokens(turn: TelemetryTurnTrend): number {
  if (turn.totalTurnTokens > 0) return turn.totalTurnTokens;
  const io = (turn.inputTokens ?? 0) + (turn.outputTokens ?? 0);
  if (io > 0) return io;
  return turn.usedTokens ?? 0;
}

export function TelemetryTurnTrendsChart({
  turnTrends,
  onJumpToTarget,
}: TelemetryTurnTrendsChartProps) {
  const gt = useGT();
  const messages = useMessages();
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  if (turnTrends.length < 2) return null;

  const plotW = CHART_W - PAD_L - PAD_R;
  const plotH = CHART_H - PAD_T - PAD_B;
  const maxTokens = Math.max(1, ...turnTrends.map(resolveTurnTokens));
  const colW = plotW / turnTrends.length;
  const barW = Math.max(4, Math.min(20, colW * 0.55));

  const points = turnTrends.map((turn, idx) => {
    const x = PAD_L + (idx + 0.5) * colW;
    const tokens = resolveTurnTokens(turn);
    const barH = Math.max(0, (tokens / maxTokens) * plotH);
    const cachePct =
      turn.cacheHitPercent !== null ? Math.min(100, Math.max(0, turn.cacheHitPercent)) : null;
    return {
      turn,
      x,
      tokens,
      barH,
      barY: PAD_T + plotH - barH,
      cacheY: cachePct !== null ? PAD_T + plotH * (1 - cachePct / 100) : null,
    };
  });

  const lineSegments: string[] = [];
  let currentPath: string[] = [];
  for (const pt of points) {
    if (pt.cacheY !== null) {
      currentPath.push(`${pt.x.toFixed(1)},${pt.cacheY.toFixed(1)}`);
    } else if (currentPath.length > 0) {
      if (currentPath.length >= 2) lineSegments.push(currentPath.join(" "));
      currentPath = [];
    }
  }
  if (currentPath.length >= 2) lineSegments.push(currentPath.join(" "));

  const activePoint =
    (hoveredId !== null ? points.find((pt) => pt.turn.turnId === hoveredId) : null) ??
    points.at(-1)!;
  const yTicks = [0, 0.5, 1] as const;

  return (
    <section data-slot="telemetry-turn-trends" className="space-y-2 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <h3 className="font-medium text-text-primary">{gt("Turn trends")}</h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs tabular-nums text-text-muted">
          <span className="font-medium text-text-primary">
            {gt("Turn {turn}", { turn: activePoint.turn.turnOrdinal })}
          </span>
          <span>
            {activePoint.tokens > 0
              ? formatCompactTokenCount(activePoint.tokens)
              : UNAVAILABLE_DASH}
          </span>
          <span>
            {activePoint.turn.cacheHitPercent !== null
              ? gt("Cache {rate}%", { rate: Math.round(activePoint.turn.cacheHitPercent) })
              : gt("Cache {rate}", { rate: UNAVAILABLE_DASH })}
          </span>
          {activePoint.turn.cacheDropPoints !== null && activePoint.turn.cacheDropPoints > 0 ? (
            <span className="text-warning">
              {gt("-{drop}pt drop", { drop: Math.round(activePoint.turn.cacheDropPoints) })}
            </span>
          ) : null}
          {activePoint.turn.durationMs !== null && activePoint.turn.durationMs > 0 ? (
            <span>{formatCompactDuration(activePoint.turn.durationMs, messages)}</span>
          ) : null}
          {activePoint.turn.compacted ? (
            <span className="text-warning">{gt("Compact")}</span>
          ) : null}
        </div>
      </div>

      <svg
        role="img"
        aria-label={gt("Turn token usage and cache hit rate")}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        className="h-32 w-full select-none overflow-visible"
        onMouseLeave={() => setHoveredId(null)}
      >
        {yTicks.map((ratio) => {
          const y = PAD_T + plotH * (1 - ratio);
          return (
            <g key={ratio}>
              <line
                x1={PAD_L}
                y1={y}
                x2={PAD_L + plotW}
                y2={y}
                stroke="var(--border-hairline)"
                strokeWidth={1}
              />
              <text x={PAD_L - 6} y={y + 3} textAnchor="end" fill="var(--text-muted)" fontSize={9}>
                {ratio === 0 ? "0" : formatCompactTokenCount(Math.round(maxTokens * ratio))}
              </text>
              <text
                x={PAD_L + plotW + 6}
                y={y + 3}
                textAnchor="start"
                fill="var(--text-muted)"
                fontSize={9}
              >
                {`${Math.round(ratio * 100)}%`}
              </text>
            </g>
          );
        })}

        {points.map((pt) => {
          const isHovered = activePoint.turn.turnId === pt.turn.turnId;
          const canJump =
            onJumpToTarget !== undefined && isJumpTargetActionable(pt.turn.jumpTarget);
          return (
            <g key={pt.turn.turnId}>
              <rect
                x={pt.x - barW / 2}
                y={pt.barY}
                width={barW}
                height={pt.barH}
                rx={2}
                fill="var(--text-muted)"
                fillOpacity={isHovered ? 0.55 : 0.28}
              />
              {pt.turn.compacted ? (
                <g>
                  <line
                    x1={pt.x}
                    y1={PAD_T}
                    x2={pt.x}
                    y2={PAD_T + plotH}
                    stroke="var(--warning)"
                    strokeWidth={1.2}
                    strokeDasharray="3 2"
                  />
                  <text
                    x={pt.x}
                    y={PAD_T - 4}
                    textAnchor="middle"
                    fill="var(--warning)"
                    fontSize={9}
                  >
                    {gt("Compact")}
                  </text>
                </g>
              ) : null}
              <rect
                x={pt.x - colW / 2 + 1}
                y={PAD_T + 1}
                width={Math.max(1, colW - 2)}
                height={Math.max(1, plotH - 2)}
                rx={3}
                fill="transparent"
                role={canJump ? "button" : undefined}
                tabIndex={canJump ? 0 : undefined}
                aria-label={gt("Turn {turn}", { turn: pt.turn.turnOrdinal })}
                className={
                  canJump
                    ? "cursor-pointer outline-none focus-visible:fill-text-muted/10 focus-visible:stroke-ring focus-visible:stroke-2"
                    : undefined
                }
                onMouseEnter={() => setHoveredId(pt.turn.turnId)}
                onFocus={() => setHoveredId(pt.turn.turnId)}
                onBlur={() => setHoveredId((prev) => (prev === pt.turn.turnId ? null : prev))}
                onClick={canJump ? () => onJumpToTarget(pt.turn.jumpTarget) : undefined}
                onKeyDown={
                  canJump
                    ? (event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onJumpToTarget(pt.turn.jumpTarget);
                        }
                      }
                    : undefined
                }
              />
            </g>
          );
        })}

        {lineSegments.map((pts) => (
          <polyline
            key={pts}
            points={pts}
            fill="none"
            stroke="var(--text-primary)"
            strokeOpacity={0.75}
            strokeWidth={1.5}
            strokeLinejoin="round"
            strokeLinecap="round"
            pointerEvents="none"
          />
        ))}

        {points.map((pt) => {
          if (pt.cacheY === null && !pt.turn.warning) return null;
          const cy = pt.cacheY ?? PAD_T + plotH * 0.5;
          if (pt.turn.warning) {
            return (
              <circle
                key={`warn-${pt.turn.turnId}`}
                cx={pt.x}
                cy={cy}
                r={3.5}
                fill="var(--warning)"
                pointerEvents="none"
              />
            );
          }
          if (activePoint.turn.turnId === pt.turn.turnId) {
            return (
              <circle
                key={`dot-${pt.turn.turnId}`}
                cx={pt.x}
                cy={cy}
                r={2.5}
                fill="var(--text-primary)"
                pointerEvents="none"
              />
            );
          }
          return null;
        })}
      </svg>
    </section>
  );
}
