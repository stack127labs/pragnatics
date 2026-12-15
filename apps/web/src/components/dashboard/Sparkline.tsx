// A quiet line of a number over the range: no axis, no numbers (the card
// beside it has them). Steps still going on are drawn on from the last
// finished one, lighter and dotted, as in Quick glance; a step with no known
// step on either side is a dot. With nothing known, a flat line in the
// border colour. Its box is always width × height, so nothing around it moves.

import { type SparkPoint, sparkPaths } from "../../lib/cards.ts";

const STROKE = "hsl(var(--brand-default))";
/** Round dots: a dash of almost nothing with round caps, then a gap. */
export const SPARK_DOTS = "0.1 3.5";

export function Sparkline({
  points,
  width,
  height,
  className,
}: {
  points: readonly SparkPoint[] | null;
  width: number;
  height: number;
  className?: string;
}) {
  const p = points ? sparkPaths(points, width, height) : null;
  const drawn = !!p && (p.settled || p.fresh || p.dots.length);
  const line = {
    fill: "none",
    stroke: STROKE,
    strokeWidth: 1.5,
    strokeLinejoin: "round",
    strokeLinecap: "round",
    vectorEffect: "non-scaling-stroke",
  } as const;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      aria-hidden
      className={className}
    >
      {p && drawn ? (
        <>
          {p.settled && <path d={p.settled} {...line} />}
          {p.fresh && (
            <path d={p.fresh} {...line} strokeOpacity={0.6} strokeDasharray={SPARK_DOTS} />
          )}
          {p.dots.map((d) => (
            <circle
              key={`${d.x}-${d.y}`}
              cx={d.x}
              cy={d.y}
              r={1.75}
              fill={STROKE}
              fillOpacity={d.fresh ? 0.6 : 1}
            />
          ))}
        </>
      ) : (
        <line
          x1={0}
          x2={width}
          y1={height - 1}
          y2={height - 1}
          stroke="hsl(var(--border-default))"
          strokeWidth={1}
        />
      )}
    </svg>
  );
}
