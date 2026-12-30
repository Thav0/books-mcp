// From a dropped file to a job: the upload, then the details of the file in work.
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button, Card, Failed, Icon, Page, Progress } from "../kit/index.tsx";
import { formatBytes } from "../lib/format.ts";
import { api, go, removeDroppedFile, useDroppedFiles } from "../state.ts";
import { Details } from "./details.tsx";
import { DropBand } from "./parts.tsx";
import { fileKey, fileKind } from "./words.ts";

const HINT = "An import turns a file into passages that a search can find. A dry run shows what it would make, before anything is kept.";

function FileFlow({ file, onDone }: { file: File; onDone(file: File, jobId?: string): void }) {
  const [sent, setSent] = useState(0);
  // A query, so that the upload starts at once, can be tried again and is not sent twice.
  const upload = useQuery({
    queryKey: ["upload", fileKey(file)],
    queryFn: ({ signal }) => api.upload(file, setSent, signal),
    staleTime: Infinity,
  });
  const { data } = upload;
  return (
    <>
      <Card
        title="The file"
        actions={
          <Button small icon="close" onClick={() => onDone(file)}>
            Remove this file
          </Button>
        }
      >
        <div className="col">
          <p className="strong imports-wrap">{file.name}</p>
          <p className="muted">
            {formatBytes(file.size)}
            {data ? `, ${fileKind(data)}` : null}
          </p>
          {data ? null : upload.isFetching ? (
            <>
              <Progress label={`Sending ${file.name}`} value={sent} max={file.size || 1} />
              <p className="small muted">
                Sent {formatBytes(sent)} of {formatBytes(file.size)}.
              </p>
            </>
          ) : upload.error ? (
            <Failed error={upload.error} retry={() => void upload.refetch()} />
          ) : null}
          {data?.refused ? (
            <div className="banner" data-tone="crit" role="alert">
              <Icon name="fail" />
              <span className="imports-wrap">{data.refused}</span>
            </div>
          ) : null}
        </div>
      </Card>
      {data && data.refused === null ? <Details upload={data} onStarted={(jobId) => onDone(file, jobId)} /> : null}
    </>
  );
}

export function NewImport() {
  const files = useDroppedFiles();
  const started = useRef<string | null>(null); // the last job that this page started
  const file = files[0];

  // The file in work is done with: its job started, or the owner gave it up.
  function finish(done: File, jobId?: string) {
    if (jobId) started.current = jobId;
    const last = files.every((other) => other === done);
    removeDroppedFile(done);
    if (last && started.current) go("imports", [started.current]);
  }

  return (
    <Page title="Add files" hint={HINT}>
      {file ? <FileFlow key={fileKey(file)} file={file} onDone={finish} /> : <DropBand />}
      {files.length > 1 ? (
        <Card title="Next">
          <ul className="imports-list">
            {files.slice(1).map((other) => (
              <li key={fileKey(other)} className="row">
                <span className="grow imports-wrap">{other.name}</span>
                <span className="small muted">{formatBytes(other.size)}</span>
                <Button small icon="close" aria-label={`Remove ${other.name}`} onClick={() => removeDroppedFile(other)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </Page>
  );
}
