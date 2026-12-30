// The charts. Each one draws SVG from the numbers it is given and can show the same numbers as a table. There is
// one value axis in each, text is in the ink colours, and a reference line is dashed with its name and number.
import { useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Button, Empty } from "./basics.tsx";
import { count } from "./numbers.ts";

const HEIGHT = 220;
const CHAR = 6.5; // about the width of one character of the small labels in a drawing
const NOTHING = "There is nothing to draw yet.";

function niceStep(span: number, parts: number): number {
  const raw = (span || 1) / parts;
  const power = 10 ** Math.floor(Math.log10(raw));
  const n = raw / power;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * power;
}

function ticks(from: number, to: number, step: number): number[] {
  const marks: number[] = [];
  for (let i = 0; from + i * step <= to + step / 1000; i++) marks.push(Number((from + i * step).toFixed(6)));
  return marks;
}

const clamp = (at: number, points: number) => Math.min(points - 1, Math.max(0, at));
const withUnit = (value: number, unit?: string) => (unit ? `${count(value)}${unit === "%" ? "" : " "}${unit}` : count(value));

// The width of the element that holds the drawing, kept right when the window or the column changes.
function useWidth() {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element) return;
    // A hidden drawing measures 0, so the last real width is kept for when it comes back.
    const observer = new ResizeObserver(() => {
      if (element.clientWidth) setWidth(element.clientWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, width] as const;
}

type Drawing = { marks: ReactNode; xOf(at: number): number; indexAt(x: number): number; tip(at: number): ReactNode };

// What every chart shares: its caption, the switch to a table and the tooltip, which follows the pointer and, when
// the drawing has the focus, the arrow keys.
function Frame(props: { label: string; legend?: ReactNode; table: ReactNode; points: number; draw(width: number, active: number | null): Drawing }): ReactNode {
  const [asTable, setAsTable] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [hold, width] = useWidth();
  const at = active !== null && active < props.points ? active : null;
  const drawing = width ? props.draw(width, at) : null;
  const x = drawing && at !== null ? drawing.xOf(at) : 0;

  function onKeyDown(event: KeyboardEvent) {
    const from = at ?? 0;
    const moves: Record<string, number> = { ArrowRight: from + 1, ArrowLeft: from - 1, Home: 0, End: props.points - 1 };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setActive(clamp(next, props.points));
  }

  function onMouseMove(event: MouseEvent<HTMLDivElement>) {
    if (drawing) setActive(drawing.indexAt(event.clientX - event.currentTarget.getBoundingClientRect().left));
  }

  return (
    <figure className="chart" aria-label={props.label}>
      <figcaption className="chart-top">
        <span className="strong">{props.label}</span>
        <Button variant="ghost" small className="end" onClick={() => setAsTable(!asTable)}>
          {asTable ? "Show as chart" : "Show as table"}
        </Button>
      </figcaption>
      {props.legend}
      <div
        className="plot-area"
        ref={hold}
        hidden={asTable}
        tabIndex={0}
        role="group"
        aria-label={`${props.label}. Read each value with the left and right arrow keys.`}
        onFocus={() => setActive((now) => now ?? 0)}
        onBlur={() => setActive(null)}
        onKeyDown={onKeyDown}
        onMouseMove={onMouseMove}
        onMouseLeave={() => setActive(null)}
      >
        {drawing ? (
          <svg className="plot" height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true">
            {drawing.marks}
          </svg>
        ) : null}
        <div aria-live="polite">
          {drawing && at !== null ? (
            <div className="chart-tip" style={x > width / 2 ? { right: width - x + 12 } : { left: x + 12 }}>
              {drawing.tip(at)}
            </div>
          ) : null}
        </div>
      </div>
      {asTable ? (
        <div className="chart-table" tabIndex={0}>
          {props.table}
        </div>
      ) : null}
    </figure>
  );
}

// Labels like "0-500", "under 100" or "2,000+" are places on an axis, so a reference line can stand between them.
function parseRange(label: string): [number, number | null] | null {
  const text = label.replaceAll(",", "").trim();
  const both = /^(\d+)\s*(?:-|to)\s*(\d+)/.exec(text);
  if (both) return [Number(both[1]), Number(both[2])];
  const under = /^(?:<|under )\s*(\d+)/.exec(text);
  if (under) return [0, Number(under[1])];
  const over = /^(?:>|over )\s*(\d+)/.exec(text) ?? /^(\d+)\s*\+/.exec(text);
  return over ? [Number(over[1]), null] : null;
}

// When every bin is a range, a reference line stands at its place along the ranges, else at its height.
export function Bars({ label, bins, refLines = [], unit }: { label: string; bins: { label: string; value: number }[]; refLines?: { value: number; label: string }[]; unit?: string }): ReactNode {
  if (!bins.length) return <Empty title={label}>{NOTHING}</Empty>;
  const ranges = bins.map((bin) => parseRange(bin.label));
  const onX = ranges.every((range) => range !== null);
  const max = Math.max(1, ...bins.map((bin) => bin.value), ...(onX ? [] : refLines.map((ref) => ref.value)));
  const step = niceStep(max * 1.05, 4);
  const top = Math.ceil((max * 1.05) / step) * step;

  const table = (
    <table className="table" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Group</th>
          <th scope="col" className="num">
            {unit ?? "Value"}
          </th>
        </tr>
      </thead>
      <tbody>
        {bins.map((bin, at) => (
          <tr key={at}>
            <td>{bin.label}</td>
            <td className="num">{count(bin.value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  function draw(width: number, active: number | null): Drawing {
    const left = Math.max(40, count(top).length * CHAR + 10);
    const inner = width - left - 12;
    const base = HEIGHT - 24;
    const y = (value: number) => base - (Math.max(0, value) / top) * (base - 22);
    const slot = inner / bins.length;
    const thick = Math.max(1, Math.min(24, slot - 2));
    const middle = (at: number) => left + at * slot + slot / 2;
    const longest = Math.max(1, ...bins.map((bin) => bin.label.length));
    const skip = Math.max(1, Math.ceil((longest * CHAR + 6) / slot));

    const alongX = (value: number) => {
      const at = ranges.findIndex((range) => range !== null && value >= range[0] && (range[1] === null || value <= range[1]));
      if (at < 0) return left + inner;
      const [from, to] = ranges[at]!;
      return left + at * slot + (to === null || to === from ? 0 : ((value - from) / (to - from)) * slot);
    };

    const marks = (
      <>
        {ticks(0, top, step).map((tick) => (
          <g key={tick}>
            <line className={tick ? "grid-line" : "axis-line"} x1={left} x2={left + inner} y1={y(tick)} y2={y(tick)} />
            <text x={left - 6} y={y(tick) + 4} textAnchor="end">
              {count(tick)}
            </text>
          </g>
        ))}
        {bins.map((bin, at) => {
          const x = middle(at) - thick / 2;
          const head = y(bin.value);
          const r = Math.min(4, thick / 2, base - head);
          return (
            <g key={at}>
              <path
                className={active === null || active === at ? "bar" : "bar dim"}
                d={`M${x},${base}V${head + r}Q${x},${head} ${x + r},${head}H${x + thick - r}Q${x + thick},${head} ${x + thick},${head + r}V${base}Z`}
              />
              {at % skip === 0 ? (
                <text x={middle(at)} y={base + 15} textAnchor="middle">
                  {bin.label}
                </text>
              ) : null}
            </g>
          );
        })}
        {refLines.map((ref, at) => {
          const name = ref.label.includes(String(ref.value)) || ref.label.includes(count(ref.value)) ? ref.label : `${ref.label} ${count(ref.value)}`.trim();
          if (!onX) {
            return (
              <g key={at}>
                <line className="ref-line" x1={left} x2={left + inner} y1={y(ref.value)} y2={y(ref.value)} />
                <text x={left + inner} y={y(ref.value) - 4} textAnchor="end">
                  {name}
                </text>
              </g>
            );
          }
          const x = alongX(ref.value);
          const flip = x + name.length * CHAR > left + inner;
          return (
            <g key={at}>
              <line className="ref-line" x1={x} x2={x} y1={8} y2={base} />
              <text x={x + (flip ? -4 : 4)} y={12} textAnchor={flip ? "end" : "start"}>
                {name}
              </text>
            </g>
          );
        })}
        {/* The numbers on the bars come last, so that a reference line never strikes one through. */}
        {bins.length <= 12 && slot >= 26
          ? bins.map((bin, at) => (
              <text key={at} className="value" x={middle(at)} y={y(bin.value) - 4} textAnchor="middle">
                {count(bin.value)}
              </text>
            ))
          : null}
      </>
    );

    return {
      marks,
      xOf: middle,
      indexAt: (x) => clamp(Math.floor((x - left) / slot), bins.length),
      tip: (at) => (
        <>
          <strong>{withUnit(bins[at].value, unit)}</strong> <span className="muted">{bins[at].label}</span>
        </>
      ),
    };
  }

  return <Frame label={label} table={table} points={bins.length} draw={draw} />;
}

const tone = (at: number) => (at % 3) + 1;
const cut = (name: string) => (name.length > 16 ? `${name.slice(0, 15)}…` : name);

// A missing value breaks its line: nothing is drawn for a point that nobody measured.
export function Lines({ label, x, series, yMax, unit }: { label: string; x: string[]; series: { name: string; values: (number | null)[] }[]; yMax?: number; unit?: string }): ReactNode {
  const known = series.flatMap((one) => one.values).filter((value) => typeof value === "number");
  if (!x.length || !known.length) return <Empty title={label}>{NOTHING}</Empty>;
  const high = Math.max(...known);
  const low = Math.min(...known);
  const roof = yMax ?? (Math.ceil(high / niceStep(high, 4)) * niceStep(high, 4) || 1);
  const pad = niceStep(Math.max(roof - low, roof * 0.05), 3);
  // Values that all sit in the upper half get an axis that starts near them, so that a change can be seen.
  const floor = low > roof * 0.5 ? Math.max(0, Math.floor((low - pad / 2) / pad) * pad) : Math.min(0, low);

  const legend =
    series.length > 1 ? (
      <div className="legend">
        {series.map((one, k) => (
          <span key={k} data-series={tone(k)}>
            <i className="swatch" />
            {one.name}
          </span>
        ))}
      </div>
    ) : null;

  const table = (
    <table className="table" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Label</th>
          {series.map((one, k) => (
            <th scope="col" className="num" key={k}>
              {one.name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {x.map((place, at) => (
          <tr key={at}>
            <td>{place}</td>
            {series.map((one, k) => (
              <td className="num" key={k}>
                {one.values[at] == null ? "none" : withUnit(one.values[at], unit)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );

  function draw(width: number, active: number | null): Drawing {
    const ends = series.map((one) => {
      let last = one.values.length - 1;
      while (last >= 0 && one.values[last] == null) last--;
      return last < 0 ? null : { at: last, value: one.values[last]!, text: `${cut(one.name)} ${count(one.values[last]!)}` };
    });
    const right = Math.min(150, Math.max(20, ...ends.map((end) => (end ? end.text.length * CHAR + 14 : 0))));
    const step = niceStep(roof - floor, 4);
    const left = Math.max(40, Math.max(...ticks(floor, roof, step).map((tick) => count(tick).length)) * CHAR + 10);
    const inner = width - left - right;
    const base = HEIGHT - 24;
    const gap = inner / Math.max(1, x.length - 1);
    const px = (at: number) => left + (x.length < 2 ? inner / 2 : at * gap);
    const py = (value: number) => base - ((value - floor) / (roof - floor || 1)) * (base - 10);
    const longest = Math.max(1, ...x.map((place) => place.length));
    const skip = Math.max(1, Math.ceil((longest * CHAR + 10) / gap));

    // The names at the line ends are pushed apart, so that two lines that end together can both be read.
    const names = ends.flatMap((end, k) => (end ? [{ y: py(end.value), text: end.text, k }] : [])).sort((a, b) => a.y - b.y);
    names.forEach((name, at) => {
      if (at && name.y - names[at - 1].y < 14) name.y = names[at - 1].y + 14;
    });

    const marks = (
      <>
        {ticks(floor, roof, step).map((tick, at) => (
          <g key={tick}>
            <line className={at ? "grid-line" : "axis-line"} x1={left} x2={left + inner} y1={py(tick)} y2={py(tick)} />
            <text x={left - 6} y={py(tick) + 4} textAnchor="end">
              {count(tick)}
            </text>
          </g>
        ))}
        {x.map((place, at) =>
          (x.length - 1 - at) % skip === 0 ? (
            <text key={at} x={px(at)} y={base + 16} textAnchor="middle">
              {place}
            </text>
          ) : null,
        )}
        {active === null ? null : <line className="ref-line" x1={px(active)} x2={px(active)} y1={10} y2={base} />}
        {series.map((one, k) => {
          let path = "";
          let down = false;
          one.values.forEach((value, at) => {
            if (value !== null) path += `${down ? "L" : "M"}${px(at)},${py(value)}`;
            down = value !== null;
          });
          const end = ends[k];
          return (
            <g key={k} data-series={tone(k)}>
              <path className="line" d={path} />
              {one.values.map((value, at) =>
                value !== null && one.values[at - 1] == null && one.values[at + 1] == null ? <circle key={at} className="point" r={2.5} cx={px(at)} cy={py(value)} /> : null,
              )}
              {end ? <circle className="end-dot" r={4} cx={px(end.at)} cy={py(end.value)} /> : null}
              {active !== null && one.values[active] != null ? <circle className="end-dot" r={4} cx={px(active)} cy={py(one.values[active])} /> : null}
            </g>
          );
        })}
        {names.map((name) => (
          <text key={name.k} x={left + inner + 9} y={name.y + 4}>
            {name.text}
          </text>
        ))}
      </>
    );

    return {
      marks,
      xOf: px,
      indexAt: (at) => clamp(Math.round((at - left) / gap), x.length),
      tip: (at) => (
        <>
          <div className="muted">{x[at]}</div>
          {series.map((one, k) => (
            <div key={k} data-series={tone(k)}>
              <i className="swatch" /> {one.name} <strong>{one.values[at] == null ? "none" : withUnit(one.values[at], unit)}</strong>
            </div>
          ))}
        </>
      ),
    };
  }

  return <Frame label={label} legend={legend} table={table} points={x.length} draw={draw} />;
}

// A trend the size of a word, for a table cell. Its numbers are its name, and they show on hover and on focus.
export function Spark({ values, label }: { values: number[]; label: string }): ReactNode {
  if (!values.length) {
    return (
      <div className="spark-empty">
        <Empty title={NOTHING} />
      </div>
    );
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const points = values.map((value, at) => [
    5 + (values.length < 2 ? 0 : (at * 78) / (values.length - 1)),
    max === min ? 12 : 19 - ((value - min) / (max - min)) * 14,
  ]);
  const end = points[points.length - 1];
  const text = `${label}: ${values.map(count).join(", ")}`;
  return (
    <span className="spark-wrap" tabIndex={0} role="img" aria-label={text}>
      <svg className="spark" width={88} height={24} viewBox="0 0 88 24" aria-hidden="true">
        <polyline className="line" points={points.map((point) => point.join(",")).join(" ")} />
        <circle className="end-dot" r={4} cx={end[0]} cy={end[1]} />
      </svg>
      <span className="spark-tip" aria-hidden="true">
        {text}
      </span>
    </span>
  );
}
