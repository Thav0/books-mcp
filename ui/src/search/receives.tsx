// What the AI tool gets for this search: the call, the text blocks, their size and the time of each step.
import type { SearchResponse } from "../../../src/app/contract.ts";
import { Code } from "../kit/index.tsx";
import { formatNumber, plural } from "../lib/format.ts";

const milliseconds = (value: number) => (value < 10 ? value.toFixed(1) : formatNumber(Math.round(value)));

export function Receives({ found }: { found: SearchResponse }) {
  const { toolCall, blocks, tokenEstimate, timings, mode } = found;
  const [first, ...rest] = blocks;
  const steps = [
    ["Start", timings.startMs],
    ["Embed", timings.embedMs],
    ["Vector", timings.vectorMs],
    ["Text", timings.textMs],
    ["All", timings.totalMs],
  ] as const;
  return (
    <aside className="card search-receives" aria-label="What the AI tool receives">
      <div className="card-head">
        <h2>What the AI tool receives</h2>
      </div>
      <div className="card-body col gap-16">
        <p className="strong">
          {plural(blocks.length, "passage")}, about {formatNumber(tokenEstimate)} tokens
        </p>
        {toolCall ? (
          <Code label="Tool call" text={JSON.stringify(toolCall, null, 2)} />
        ) : (
          <p>Pick a shelf to see the call of its search tool.</p>
        )}
        <div className="col">
          <h3 className="label">Text blocks that the tool returns</h3>
          {first ? <Code label="Block 1" text={first} wrap /> : null}
          {rest.length ? (
            <details>
              <summary>Show {rest.length === 1 ? "the other block" : `the other ${rest.length} blocks`}</summary>
              <div className="col">
                {rest.map((block, i) => (
                  <Code key={i} label={`Block ${i + 2}`} text={block} wrap />
                ))}
              </div>
            </details>
          ) : null}
        </div>
        <div className="col">
          <h3 className="label">Time of each step, in milliseconds</h3>
          <table className="search-times" aria-label="Time of each step in milliseconds">
            <tbody>
              {steps.map(([name, value]) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td className="search-ms">{milliseconds(value)}</td>
                  <td className="search-share" aria-hidden="true">
                    <span style={{ width: `${timings.totalMs ? Math.min(100, (value / timings.totalMs) * 100) : 0}%` }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {mode === "text" ? <p className="help">A text search embeds nothing, so it needs no model and no start.</p> : null}
        </div>
      </div>
    </aside>
  );
}
