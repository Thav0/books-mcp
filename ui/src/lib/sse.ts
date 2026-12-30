// Reads an event stream from the text as it arrives. A piece can end anywhere, also inside a line.
export type ServerEvent = { type: string; key?: string; data: unknown };

export function createEventParser(onEvent: (event: ServerEvent) => void): (text: string) => void {
  let rest = "";
  let type = "";
  let data: string[] = [];

  function dispatch() {
    const event = { type: type || "message", text: data.join("\n") };
    type = "";
    data = [];
    if (!event.text) return;
    let payload: { key?: string; data?: unknown };
    try {
      payload = JSON.parse(event.text);
    } catch {
      return; // One broken event must not stop the ones that follow it.
    }
    if (typeof payload !== "object" || payload === null) return;
    onEvent({ type: event.type, key: payload.key, data: payload.data });
  }

  function read(line: string) {
    if (line === "") return dispatch();
    const colon = line.indexOf(":"); // a comment line starts with it, so it has no field name
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") type = value;
    else if (field === "data") data.push(value);
  }

  return (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop()!;
    for (const line of lines) read(line.replace(/\r$/, ""));
  };
}
