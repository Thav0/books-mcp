// What happened to the library: imports, eval runs and backups, one card for each day.
import type { ActivityEntry } from "../../../src/app/contract.ts";
import { Card, Empty, Icon, Page, Query, type IconName } from "../kit/index.tsx";
import { href, useApi, type Route } from "../state.ts";
import { clockTime, detailWords, groupByDay } from "./group.ts";
import "./activity.css";

const KINDS: Record<ActivityEntry["kind"], { icon: IconName; word: string; link: string }> = {
  import: { icon: "imports", word: "Import", link: "Open the import" },
  eval: { icon: "quality", word: "Eval", link: "Open the scoreboard" },
  backup: { icon: "copy", word: "Backup", link: "Open the backups" },
};

function target({ type, id }: ActivityEntry["ref"]): string {
  if (type === "job") return href("imports", [id]);
  if (type === "run") return href("quality", ["scoreboard"]);
  return href("settings", ["backups"]);
}

export default function ActivityView(_: { route: Route }) {
  const activity = useApi<ActivityEntry[]>("/api/activity?limit=100");
  return (
    <Page title="Activity" hint="Imports, eval runs and backups, the newest first.">
      <Query query={activity}>
        {(data) =>
          data.length === 0 ? (
            <Empty title="Nothing has happened yet.">Imports, eval runs and backups show here once they happen.</Empty>
          ) : (
            groupByDay(data, new Date()).map((day) => (
              <Card key={day.key} flush title={day.label}>
                <ul className="activity-list">
                  {day.entries.map((entry) => (
                    <li key={`${entry.ref.type}-${entry.ref.id}`}>
                      <span className="activity-time muted">{clockTime(entry.at)}</span>
                      <span className="activity-kind">
                        <Icon name={KINDS[entry.kind].icon} />
                        <span>{KINDS[entry.kind].word}</span>
                      </span>
                      <span className="activity-what">
                        <span className="strong">{entry.title}</span>
                        {entry.detail === null ? null : <span className="small muted">{detailWords(entry)}</span>}
                      </span>
                      <a className="small" href={target(entry.ref)} aria-label={`${KINDS[entry.kind].link}: ${entry.title}`}>
                        {KINDS[entry.kind].link}
                      </a>
                    </li>
                  ))}
                </ul>
              </Card>
            ))
          )
        }
      </Query>
    </Page>
  );
}
