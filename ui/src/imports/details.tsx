// The details of an uploaded file, its dry run and the start of its job.
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { DryRunView, JobView, NewJob, ShelfView, SourceKind, UploadView } from "../../../src/app/contract.ts";
import { Button, Card, Failed, Field, Icon, Loading, Query, Switch, toast } from "../kit/index.tsx";
import { api, refresh, useApi } from "../state.ts";
import { DryRunResult } from "./report.tsx";
import { newShelfProblem, slugProblem } from "./words.ts";

const NEW = "+new"; // never a shelf id, which holds only letters, digits and hyphens
const KINDS: { id: SourceKind; label: string }[] = [
  { id: "book", label: "Book" },
  { id: "course", label: "Course" },
  { id: "web", label: "Web" },
  { id: "transcript", label: "Transcript" },
  { id: "notes", label: "Notes" },
];

type Draft = {
  title: string;
  slug: string;
  shortTitle: string;
  kind: SourceKind;
  shelf: string;
  newId: string;
  newTitle: string;
  newDescription: string;
  localOnly: boolean;
  licence: string;
  converter: string;
  allowDuplicate: boolean;
};

function Form({ upload, shelves, onStarted }: { upload: UploadView; shelves: ShelfView[]; onStarted(jobId: string): void }) {
  const [draft, setDraft] = useState<Draft>(() => ({
    title: upload.suggested.title,
    slug: upload.suggested.slug,
    shortTitle: "",
    kind: "book",
    shelf: shelves[0]?.id ?? NEW,
    newId: "",
    newTitle: "",
    newDescription: "",
    localOnly: false,
    licence: "",
    converter: (upload.converters.find((c) => c.isDefault && c.available) ?? upload.converters.find((c) => c.available))?.id ?? "",
    allowDuplicate: false,
  }));
  const [tried, setTried] = useState(false); // a button was pressed with a field still wrong
  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLDivElement>(null);

  const isNew = draft.shelf === NEW;
  const shelfId = isNew ? draft.newId : draft.shelf;
  const problems = {
    title: draft.title.trim() ? null : "This field is required.",
    slug: slugProblem(draft.slug, shelfId, shelves),
    newId: isNew ? newShelfProblem(draft.newId, shelves) : null,
    newTitle: isNew && !draft.newTitle.trim() ? "This field is required." : null,
    newDescription: isNew && !draft.newDescription.trim() ? "This field is required." : null,
  };
  const replaces = shelves.some((shelf) => shelf.id === shelfId && shelf.sources.some((source) => source.slug === draft.slug));

  const dry = useMutation({ mutationFn: (body: object) => api.post<DryRunView>(`/api/uploads/${encodeURIComponent(upload.id)}/dry-run`, body) });
  const start = useMutation({
    mutationFn: (_from: "form" | "dry") => {
      const job: NewJob = {
        uploadId: upload.id,
        slug: draft.slug,
        title: draft.title.trim(),
        shortTitle: draft.shortTitle.trim() || undefined,
        kind: draft.kind,
        localOnly: draft.localOnly,
        licenceNote: draft.licence.trim() || null,
        shelfId,
        newShelf: isNew ? { title: draft.newTitle.trim(), description: draft.newDescription.trim() } : undefined,
        converter: draft.converter,
        allowDuplicate: draft.allowDuplicate || undefined,
      };
      return api.post<JobView>("/api/jobs", job);
    },
    onSuccess: (job) => {
      toast(`The import of "${job.title}" ${job.queuePosition ? "waits in the line" : "has started"}.`, "ok");
      onStarted(job.id);
      return refresh("/api/jobs");
    },
  });

  // The dry run belongs to the slug and the converter that it was asked with.
  function set(change: Partial<Draft>) {
    if ("slug" in change || "converter" in change) dry.reset();
    setDraft((old) => ({ ...old, ...change }));
  }

  function ready(): boolean {
    if (!Object.values(problems).some(Boolean)) return true;
    setTried(true);
    setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
    return false;
  }

  function runDry() {
    if (ready()) dry.mutate({ slug: draft.slug, title: draft.title.trim(), shelfId, converters: [draft.converter] });
  }

  useEffect(() => {
    if (dry.data) result.current?.scrollIntoView({ block: "nearest" });
  }, [dry.data]);

  // The upload knows the same file, and a dry run can also know the same text.
  const duplicates = [...upload.duplicates, ...(dry.data?.duplicates ?? []).filter((found) => found.by === "text")];
  const held = duplicates.length > 0 && !draft.allowDuplicate;
  const busy = dry.isPending || start.isPending;
  const startBlocked = busy || held || !draft.converter;
  const run = dry.data?.runs[0];

  return (
    <>
      {duplicates.length ? (
        <div className="banner" data-tone="warn">
          <Icon name="warn" />
          <div className="col">
            {duplicates.map((found) => (
              <span key={`${found.by} ${found.slug}`} className="imports-wrap">
                The same {found.by} is already in the library, in <strong>{found.slug}</strong>.
              </span>
            ))}
            <label className="imports-check">
              <input type="checkbox" checked={draft.allowDuplicate} onChange={(event) => set({ allowDuplicate: event.target.checked })} />
              Import it anyway
            </label>
          </div>
        </div>
      ) : null}
      <Card title="The details">
        <form
          ref={form}
          className="col gap-16"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            runDry();
          }}
        >
          <div className="grid-2">
            <Field label="Title" error={tried ? problems.title : null}>
              <input ref={title} className="input" value={draft.title} onChange={(event) => set({ title: event.target.value })} />
            </Field>
            <Field
              label="Slug"
              help={
                replaces
                  ? "A source with this slug is on this shelf. The import replaces its text and title. Its kind, licence note and local use setting stay."
                  : "It is used in every citation. Lowercase letters, digits and hyphens."
              }
              error={problems.slug}
            >
              <input className="input mono" spellCheck={false} value={draft.slug} onChange={(event) => set({ slug: event.target.value })} />
            </Field>
            <Field label="Short title (optional)">
              <input className="input" value={draft.shortTitle} onChange={(event) => set({ shortTitle: event.target.value })} />
            </Field>
            <Field label="Kind">
              <select className="select" value={draft.kind} onChange={(event) => set({ kind: event.target.value as SourceKind })}>
                {KINDS.map((kind) => (
                  <option key={kind.id} value={kind.id}>
                    {kind.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Shelf">
              <select className="select" value={draft.shelf} onChange={(event) => set({ shelf: event.target.value })}>
                {shelves.map((shelf) => (
                  <option key={shelf.id} value={shelf.id}>
                    {shelf.title}
                  </option>
                ))}
                <option value={NEW}>New shelf</option>
              </select>
            </Field>
            <Field label="Licence note (optional)">
              <input className="input" value={draft.licence} onChange={(event) => set({ licence: event.target.value })} />
            </Field>
          </div>
          {isNew ? (
            <div className="grid-2">
              <Field label="Shelf id" help="Lowercase letters, digits and hyphens." error={draft.newId || tried ? problems.newId : null}>
                <input className="input mono" spellCheck={false} value={draft.newId} onChange={(event) => set({ newId: event.target.value })} />
              </Field>
              <Field label="Shelf title" error={tried ? problems.newTitle : null}>
                <input className="input" value={draft.newTitle} onChange={(event) => set({ newTitle: event.target.value })} />
              </Field>
              <Field
                label="Shelf description"
                help="AI tools read this to decide when to search this shelf."
                error={tried ? problems.newDescription : null}
              >
                <input className="input" value={draft.newDescription} onChange={(event) => set({ newDescription: event.target.value })} />
              </Field>
            </div>
          ) : null}
          <div>
            <Switch label="Local use only" checked={draft.localOnly} onChange={(localOnly) => set({ localOnly })} />
          </div>
          <fieldset className="imports-radios">
            <legend>Converter</legend>
            <p className="hint">The converter turns the file into plain text.</p>
            {upload.converters.map((converter) => (
              <label key={converter.id} className="imports-check">
                <input
                  type="radio"
                  name="converter"
                  checked={draft.converter === converter.id}
                  disabled={!converter.available}
                  onChange={() => set({ converter: converter.id })}
                />
                <span>{converter.label}</span>
                <span className="chip">{converter.external ? "outside program" : "built in"}</span>
                {converter.available ? null : <span className="help">{converter.reason}</span>}
              </label>
            ))}
          </fieldset>
          {draft.converter ? null : <p>No converter is available for this file.</p>}
          <div className="row">
            <Button type="submit" variant="primary" busy={dry.isPending} disabled={start.isPending || !draft.converter}>
              Dry run
            </Button>
            <Button busy={start.isPending && start.variables === "form"} disabled={startBlocked} onClick={() => ready() && start.mutate("form")}>
              Import now
            </Button>
          </div>
          {start.error && start.variables === "form" ? <Failed error={start.error} /> : null}
        </form>
      </Card>
      {dry.isPending || dry.data || dry.error ? (
        <div ref={result}>
          <Card title="Dry run">
            <div className="col gap-16">
              {dry.isPending ? <Loading label="The dry run converts and cuts the text. It embeds nothing." /> : null}
              {dry.error ? <Failed error={dry.error} retry={runDry} /> : null}
              {run ? <DryRunResult run={run} /> : null}
              {dry.data ? (
                <div className="row">
                  <Button
                    variant="primary"
                    busy={start.isPending && start.variables === "dry"}
                    disabled={startBlocked}
                    onClick={() => ready() && start.mutate("dry")}
                  >
                    Import
                  </Button>
                  <Button
                    onClick={() => {
                      dry.reset();
                      title.current?.focus();
                    }}
                  >
                    Back to the details
                  </Button>
                </div>
              ) : null}
              {start.error && start.variables === "dry" ? <Failed error={start.error} /> : null}
            </div>
          </Card>
        </div>
      ) : null}
    </>
  );
}

export function Details({ upload, onStarted }: { upload: UploadView; onStarted(jobId: string): void }) {
  const shelves = useApi<ShelfView[]>("/api/shelves");
  // Once the shelves are here the form stays, so a later request that fails never loses what was typed.
  if (shelves.data) return <Form upload={upload} shelves={shelves.data} onStarted={onStarted} />;
  return <Query query={shelves}>{() => null}</Query>;
}
