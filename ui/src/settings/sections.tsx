// The sections that show the facts of the app and its three switches.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AppInfo, IndexState, SettingsView } from "../../../src/app/contract.ts";
import { Card, CommandHint, Query, Switch, Time, toast } from "../kit/index.tsx";
import { formatBytes, formatNumber } from "../lib/format.ts";
import { api, refresh, useApi } from "../state.ts";

const INDEX_WORDS: Record<IndexState, string> = {
  empty: "Empty: no source is in the library yet.",
  legacy: "Made by an older version of the app.",
  current: "Current: the app reads it and can change it.",
  newer: "Made by a newer version of the app, so this one only reads it.",
};

const PLATFORM_WORDS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

// One switch saves its own key only. While the request runs it shows the new value, and when the server
// refuses it shows the old one again.
function SettingSwitch({ name, label, help, value }: { name: keyof SettingsView["settings"]; label: string; help: string; value: boolean }) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (next: boolean) => api.put<SettingsView>("/api/settings", { [name]: next }),
    onSuccess: (view, next) => {
      client.setQueryData(["api", "/api/settings"], view);
      toast(`"${label}" is now ${next ? "on" : "off"}.`, "ok");
      // The Connect page says whether calls are recorded.
      void refresh("/api/connect");
    },
    onError: (error) => toast(error.message, "crit"),
  });
  return (
    <div className="settings-switch">
      <div className="row">
        <Switch label={label} checked={save.isPending ? save.variables : value} disabled={save.isPending} onChange={(next) => save.mutate(next)} />
        {save.isPending ? <span className="help">Saving</span> : null}
      </div>
      <div className="help">{help}</div>
    </div>
  );
}

export function LibrarySection() {
  const settings = useApi<SettingsView>("/api/settings");
  const app = useApi<AppInfo>("/api/app");
  return (
    <Card title="Library">
      <Query query={settings}>
        {({ facts }) => (
          <Query query={app}>
            {(info) => (
              <div className="col">
                <dl className="settings-facts">
                  <dt>Folder of the library</dt>
                  <dd className="mono">{facts.libraryPath}</dd>
                  <dt>Address of the app</dt>
                  <dd className="mono">{info.origin}</dd>
                  <dt>Port</dt>
                  <dd>{facts.port}</dd>
                  <dt>State of the index</dt>
                  <dd>{INDEX_WORDS[info.library.indexState]}</dd>
                  <dt>App started</dt>
                  <dd>
                    <Time iso={info.startedAt} />
                  </dd>
                </dl>
                {info.library.indexState === "legacy" ? <CommandHint command="node src/cli.ts migrate">This command updates it, after a backup.</CommandHint> : null}
                <div className="help">The folder is chosen when the app starts.</div>
              </div>
            )}
          </Query>
        )}
      </Query>
    </Card>
  );
}

export function GuardrailsSection() {
  const settings = useApi<SettingsView>("/api/settings");
  return (
    <Query query={settings}>
      {({ settings: switches, facts }) => (
        <>
          <Card title="Passages">
            <SettingSwitch
              name="wrapPassages"
              label="Wrap passages as data"
              help="Each passage that a search returns is marked as quoted text, so an AI tool does not take a sentence of a book for an instruction."
              value={switches.wrapPassages}
            />
          </Card>
          <Card title="Limits for a file">
            <dl className="settings-facts">
              <dt>Largest file</dt>
              <dd>{formatBytes(facts.intake.maxFileBytes)}</dd>
              <dt>Most entries in an archive such as an EPUB</dt>
              <dd>{formatNumber(facts.intake.maxEntries)}</dd>
              <dt>Largest unpacked size of an archive</dt>
              <dd>{formatBytes(facts.intake.maxUnpackedBytes)}</dd>
              <dt>Largest ratio of unpacked to packed</dt>
              <dd>{formatNumber(facts.intake.maxRatio)} to 1</dd>
            </dl>
          </Card>
        </>
      )}
    </Query>
  );
}

export function PerformanceSection() {
  // The memory changes all the time, so it is asked again every few seconds.
  const app = useApi<AppInfo>("/api/app", { refetchMs: 5000 });
  return (
    <Card title="Performance">
      <Query query={app}>
        {(info) => (
          <div className="col">
            <dl className="settings-facts">
              <dt>Memory of the app now</dt>
              <dd>{formatBytes(info.rssBytes)}</dd>
              <dt>Node version</dt>
              <dd>{info.node}</dd>
              <dt>Platform</dt>
              <dd>{PLATFORM_WORDS[info.platform] ?? info.platform}</dd>
            </dl>
            <div>
              The app never loads the embedding model. A search by meaning and an import each run in a process of their own, which ends when its work is done.
            </div>
          </div>
        )}
      </Query>
    </Card>
  );
}

export function ModelSection() {
  const settings = useApi<SettingsView>("/api/settings");
  return (
    <Card title="Model">
      <Query query={settings}>
        {({ facts }) =>
          facts.model ? (
            <dl className="settings-facts">
              <dt>Model</dt>
              <dd className="mono">{facts.model.model}</dd>
              <dt>Number type</dt>
              <dd className="mono">{facts.model.dtype}</dd>
              <dt>Dimensions</dt>
              <dd>{formatNumber(facts.model.dims)}</dd>
            </dl>
          ) : (
            <div>No model is recorded yet, because the library is empty.</div>
          )
        }
      </Query>
    </Card>
  );
}

export function PrivacySection() {
  const settings = useApi<SettingsView>("/api/settings");
  return (
    <Card title="Privacy">
      <Query query={settings}>
        {({ settings: switches }) => (
          <div className="col gap-16">
            <SettingSwitch name="callLog" label="Keep a call log" help="Which AI tool asked what, and when. It stays on this computer." value={switches.callLog} />
            <SettingSwitch
              name="proposeQuestions"
              label="Let AI tools propose golden questions"
              help="A proposal waits on the Quality page until you approve it."
              value={switches.proposeQuestions}
            />
            <div>The app answers only requests from this computer that carry the key of its start.</div>
          </div>
        )}
      </Query>
    </Card>
  );
}
