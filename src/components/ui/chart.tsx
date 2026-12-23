"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

export function LineChartSkeleton() {
  return (
    <div className="h-64 w-full animate-pulse bg-muted/20 rounded-lg flex items-center justify-center">
      <div className="text-muted-foreground/40 text-sm">Loading chart...</div>
    </div>
  );
}

interface ChartDataPoint {
  timestamp: number;
  value: number;
  deposits: number;
}

interface ModernPerformanceChartProps {
  data: ChartDataPoint[];
}

interface Point {
  x: number;
  y: number;
}

/**
 * Generates nice rounded tick values spanning [min, max].
 */
function computeNiceTicks(min: number, max: number, targetCount = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1;
    min -= pad;
    max += pad;
  }

  const rawRange = max - min;
  const roughStep = rawRange / Math.max(1, targetCount - 1);
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const normalized = roughStep / magnitude;

  let niceNormalized: number;
  if (normalized <= 1) niceNormalized = 1;
  else if (normalized <= 2) niceNormalized = 2;
  else if (normalized <= 2.5) niceNormalized = 2.5;
  else if (normalized <= 5) niceNormalized = 5;
  else niceNormalized = 10;

  const step = niceNormalized * magnitude;
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;

  const ticks: number[] = [];
  for (let v = start; v <= end + step * 0.001; v += step) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12)));
  }
  return ticks;
}

/**
 * Fritsch-Carlson monotone cubic spline SVG path (no overshoot).
 */
function buildMonotonePath(points: Point[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0].x} ${points[0].y}`;
  if (n === 2) {
    return `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
  }

  const dx: number[] = new Array(n - 1);
  const dy: number[] = new Array(n - 1);
  const slopes: number[] = new Array(n - 1);

  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1].x - points[i].x;
    dy[i] = points[i + 1].y - points[i].y;
    slopes[i] = dx[i] === 0 ? 0 : dy[i] / dx[i];
  }

  const tangents: number[] = new Array(n);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents[i] = (w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]);
    }
  }

  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const seg = dx[i] / 3;
    const cp1x = points[i].x + seg;
    const cp1y = points[i].y + tangents[i] * seg;
    const cp2x = points[i + 1].x - seg;
    const cp2y = points[i + 1].y - tangents[i + 1] * seg;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`;
  }
  return d;
}

function buildAreaPath(linePath: string, points: Point[], baselineY: number): string {
  if (!linePath || points.length === 0) return "";
  const first = points[0];
  const last = points[points.length - 1];
  return `${linePath} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`;
}

const MARGIN = { top: 10, right: 12, bottom: 26, left: 48 };

export function ModernPerformanceChart({ data }: ModernPerformanceChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const uid = useId();
  const valueGradId = `colorValue-${uid}`;
  const depositsGradId = `colorDeposits-${uid}`;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => {
      const rect = el.getBoundingClientRect();
      setSize((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const usdFmtShort = useMemo(
    () =>
      new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: "USD",
        currencyDisplay: "narrowSymbol",
        maximumFractionDigits: 0,
        notation: "compact",
      }),
    [],
  );

  const usdFmtFull = useMemo(
    () =>
      new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: "USD",
        currencyDisplay: "narrowSymbol",
        maximumFractionDigits: 2,
      }),
    [],
  );

  const dateFmtShort = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "2-digit",
      }),
    [],
  );

  const dateFmtFull = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "2-digit",
        year: "numeric",
      }),
    [],
  );

  const chart = useMemo(() => {
    if (!data || data.length === 0 || size.width <= 0 || size.height <= 0) {
      return null;
    }

    const plotW = Math.max(1, size.width - MARGIN.left - MARGIN.right);
    const plotH = Math.max(1, size.height - MARGIN.top - MARGIN.bottom);

    let minTs = data[0].timestamp;
    let maxTs = data[0].timestamp;
    let minVal = Math.min(data[0].value, data[0].deposits);
    let maxVal = Math.max(data[0].value, data[0].deposits);

    for (const d of data) {
      if (d.timestamp < minTs) minTs = d.timestamp;
      if (d.timestamp > maxTs) maxTs = d.timestamp;
      if (d.value < minVal) minVal = d.value;
      if (d.deposits < minVal) minVal = d.deposits;
      if (d.value > maxVal) maxVal = d.value;
      if (d.deposits > maxVal) maxVal = d.deposits;
    }

    const yTicks = computeNiceTicks(Math.min(0, minVal), maxVal, 5);
    const yMin = yTicks[0];
    const yMax = yTicks[yTicks.length - 1];
    const ySpan = yMax - yMin || 1;
    const tsSpan = maxTs - minTs;

    const xOf = (ts: number) =>
      tsSpan === 0
        ? MARGIN.left + plotW / 2
        : MARGIN.left + ((ts - minTs) / tsSpan) * plotW;

    const yOf = (val: number) =>
      MARGIN.top + plotH - ((val - yMin) / ySpan) * plotH;

    const valuePoints: Point[] = data.map((d) => ({
      x: xOf(d.timestamp),
      y: yOf(d.value),
    }));

    const depositPoints: Point[] = data.map((d) => ({
      x: xOf(d.timestamp),
      y: yOf(d.deposits),
    }));

    const baselineY = MARGIN.top + plotH;
    const valueLine = buildMonotonePath(valuePoints);
    const depositLine = buildMonotonePath(depositPoints);
    const valueArea = buildAreaPath(valueLine, valuePoints, baselineY);
    const depositArea = buildAreaPath(depositLine, depositPoints, baselineY);

    // Choose evenly spaced X ticks with at least ~70px between labels
    const maxXTicks = Math.max(2, Math.floor(plotW / 70));
    const xTicks: Array<{ ts: number; x: number }> = [];
    if (tsSpan === 0) {
      xTicks.push({ ts: minTs, x: xOf(minTs) });
    } else {
      const count = Math.min(maxXTicks, data.length);
      for (let i = 0; i < count; i++) {
        const ts = minTs + (tsSpan * i) / (count - 1);
        xTicks.push({ ts, x: xOf(ts) });
      }
    }

    return {
      plotW,
      plotH,
      baselineY,
      yTicks: yTicks.map((v) => ({ value: v, y: yOf(v) })),
      xTicks,
      valuePoints,
      depositPoints,
      valueLine,
      depositLine,
      valueArea,
      depositArea,
    };
  }, [data, size.width, size.height]);

  if (!data || data.length === 0) {
    return <LineChartSkeleton />;
  }

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!chart || data.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pointerX = e.clientX - rect.left;

    // Find closest data point by X coordinate
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < chart.valuePoints.length; i++) {
      const dist = Math.abs(chart.valuePoints[i].x - pointerX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    setHoverIndex(bestIdx);
  };

  const hovered =
    hoverIndex !== null && chart && data[hoverIndex]
      ? {
          datum: data[hoverIndex],
          valuePt: chart.valuePoints[hoverIndex],
          depositPt: chart.depositPoints[hoverIndex],
        }
      : null;

  return (
    <div className="h-72 w-full pt-4">
      <div ref={containerRef} className="relative h-full w-full select-none">
        {chart && (
        <svg
          width={size.width}
          height={size.height}
          className="block overflow-visible touch-none"
          role="img"
          aria-label="Account performance chart"
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerMove}
          onPointerLeave={() => setHoverIndex(null)}
        >
          <defs>
            <linearGradient id={valueGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="var(--chart-2)" stopOpacity={0.3} />
              <stop offset="95%" stopColor="var(--chart-2)" stopOpacity={0} />
            </linearGradient>
            <linearGradient id={depositsGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.1} />
              <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0} />
            </linearGradient>
          </defs>

          {/* Horizontal gridlines & Y-axis labels */}
          {chart.yTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={MARGIN.left}
                x2={size.width - MARGIN.right}
                y1={tick.y}
                y2={tick.y}
                stroke="var(--border)"
                strokeDasharray="3 3"
                opacity={0.4}
              />
              <text
                x={MARGIN.left - 8}
                y={tick.y}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--muted-foreground)"
                fontSize={10}
              >
                {usdFmtShort.format(tick.value)}
              </text>
            </g>
          ))}

          {/* X-axis labels */}
          {chart.xTicks.map((tick, i) => (
            <text
              key={i}
              x={tick.x}
              y={size.height - 6}
              textAnchor={
                i === 0
                  ? "start"
                  : i === chart.xTicks.length - 1
                    ? "end"
                    : "middle"
              }
              fill="var(--muted-foreground)"
              fontSize={10}
            >
              {dateFmtShort.format(new Date(tick.ts * 1000))}
            </text>
          ))}

          {/* Area fills */}
          <path d={chart.depositArea} fill={`url(#${depositsGradId})`} />
          <path d={chart.valueArea} fill={`url(#${valueGradId})`} />

          {/* Series lines */}
          <path
            d={chart.depositLine}
            fill="none"
            stroke="var(--chart-1)"
            strokeWidth={2}
            strokeDasharray="5 5"
          />
          <path
            d={chart.valueLine}
            fill="none"
            stroke="var(--chart-2)"
            strokeWidth={2.5}
          />

          {/* Hover crosshair & active dots */}
          {hovered && (
            <g pointerEvents="none">
              <line
                x1={hovered.valuePt.x}
                x2={hovered.valuePt.x}
                y1={MARGIN.top}
                y2={chart.baselineY}
                stroke="var(--border)"
                strokeWidth={1}
              />
              <circle
                cx={hovered.depositPt.x}
                cy={hovered.depositPt.y}
                r={4}
                fill="var(--chart-1)"
              />
              <circle
                cx={hovered.valuePt.x}
                cy={hovered.valuePt.y}
                r={6}
                fill="var(--chart-2)"
              />
            </g>
          )}
        </svg>
      )}

      {/* Floating Tooltip */}
      {hovered && (
        <div
          className="pointer-events-none absolute top-4 z-10 rounded-md border border-border bg-card/95 px-3 py-2 text-xs shadow-xl backdrop-blur-sm"
          style={
            hovered.valuePt.x > size.width / 2
              ? { right: Math.max(8, size.width - hovered.valuePt.x + 12) }
              : { left: Math.max(8, hovered.valuePt.x + 12) }
          }
        >
          <div className="mb-1 font-semibold text-foreground">
            {dateFmtFull.format(new Date(hovered.datum.timestamp * 1000))}
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-4">
              <span style={{ color: "var(--chart-2)" }} className="font-medium">
                Account Value:
              </span>
              <span className="font-mono text-foreground/90">
                {usdFmtFull.format(hovered.datum.value)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span style={{ color: "var(--chart-1)" }} className="font-medium">
                Total Deposited:
              </span>
              <span className="font-mono text-foreground/90">
                {usdFmtFull.format(hovered.datum.deposits)}
              </span>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
