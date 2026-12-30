// The backups of the library: the list, one button that makes one and a restore that asks first.
import { useMutation } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import type { BackupMade, BackupView, RestoreResult, SettingsView } from "../../../src/app/contract.ts";
import { Button, Card, Code, Failed, Icon, Query, Time, toast } from "../kit/index.tsx";
import { formatBytes } from "../lib/format.ts";
import { api, refresh, useApi } from "../state.ts";

const KIND_WORDS: Record<BackupView["kind"], string> = { automatic: "Automatic", migrate: "Before a migrate" };

export function BackupsSection() {
  const settings = useApi<SettingsView>("/api/settings");
  const backups = useApi<BackupView[]>("/api/backups");
  const [asking, setAsking] = useState<string | null>(null);

  const make = useMutation({
    mutationFn: () => api.post<BackupMade>("/api/backups"),
    onSuccess: async (made) => {
      toast(made.reused ? "The newest backup already holds this state." : "A backup was made.", "ok");
      await Promise.all([refresh("/api/backups"), refresh("/api/activity")]);
    },
    onError: (error) => toast(error.message, "crit"),
  });
  const restore = useMutation({
    mutationFn: (name: string) => api.post<RestoreResult>(`/api/backups/${encodeURIComponent(name)}/restore`),
    onSuccess: async () => {
      setAsking(null);
      toast("The library was put back to this backup.", "ok");
      await refresh();
    },
    onError: (error) => toast(error.message, "crit"),
  });

  return (
    <>
      <Card
        flush
        title="Backups"
        actions={
          <Button variant="primary" icon="plus" busy={make.isPending} onClick={() => make.mutate()}>
            Make a backup
          </Button>
        }
      >
        <p className="settings-note">
          {settings.data ? `The newest ${settings.data.facts.backupsKept} automatic backups are kept.` : "A backup is a copy of the index of the library."}
        </p>
        <Query query={backups}>
          {(data) =>
            data.length === 0 ? (
              <p className="settings-note muted">No backup exists yet. Use the button to make one.</p>
            ) : (
              <div className="table-scroll">
                <table className="table" aria-label="Backups, the newest first">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Kind</th>
                      <th className="num">Size</th>
                      <th>When</th>
                      <th>
                        <span className="settings-sr">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.map((backup) => (
                      <Fragment key={backup.name}>
                        <tr>
                          <td className="mono">{backup.name}</td>
                          <td>{KIND_WORDS[backup.kind]}</td>
                          <td className="num settings-nowrap">{formatBytes(backup.bytes)}</td>
                          <td className="settings-nowrap">{backup.at ? <Time iso={backup.at} /> : "Not known"}</td>
                          <td className="num">
                            <Button
                              small
                              icon="undo"
                              aria-label={`Restore ${backup.name}`}
                              disabled={restore.isPending}
                              onClick={() => {
                                restore.reset();
                                setAsking(backup.name);
                              }}
                            >
                              Restore
                            </Button>
                          </td>
                        </tr>
                        {asking === backup.name ? (
                          <tr>
                            <td colSpan={5}>
                              <div className="banner" data-tone="crit">
                                <Icon name="warn" />
                                <div className="col grow">
                                  <div>
                                    This puts the library back to this backup. Sources added after it leave the library. A backup of the present
                                    state is made first.
                                  </div>
                                  <div className="row">
                                    <Button small variant="danger" busy={restore.isPending} onClick={() => restore.mutate(backup.name)}>
                                      Restore this backup
                                    </Button>
                                    <Button small autoFocus disabled={restore.isPending} onClick={() => setAsking(null)}>
                                      Keep the library as it is
                                    </Button>
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Query>
      </Card>
      {restore.isError ? <Failed error={restore.error} /> : null}
      {restore.data ? (
        <Card title={`Restored ${restore.data.restored}`}>
          <Code label="What the restore did" text={restore.data.lines.join("\n")} wrap />
        </Card>
      ) : null}
    </>
  );
}
