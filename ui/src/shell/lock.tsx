// The plain page of a tab that cannot talk to the app. It asks nothing from the server.
export function Lock({ stale }: { stale: boolean }) {
  return (
    <main className="shell-lock" data-scroll>
      <h1 className="page-title">{stale ? "This tab is out of date" : "Open the app from its link"}</h1>
      <p>
        {stale
          ? "This tab belongs to an earlier start of the app. Open the new link that the app printed in its terminal."
          : "Open the link that the app printed when it started. It carries the key of this start."}
      </p>
    </main>
  );
}
