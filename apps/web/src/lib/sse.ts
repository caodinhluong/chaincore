export interface SseMessage {
  event: string;
  data: string;
}

/** Takes the text of an event stream in any pieces and returns the messages that are complete. */
export function createSseParser(): (chunk: string) => SseMessage[] {
  let rest = "";
  return (chunk) => {
    const blocks = (rest + chunk).split("\n\n");
    rest = blocks.pop() ?? "";
    return blocks.flatMap((block) => {
      const field = (name: string) =>
        block
          .split("\n")
          .filter((line) => line.startsWith(`${name}:`))
          .map((line) => line.slice(name.length + 1).replace(/^ /, ""));
      const data = field("data");
      // Lines that start with a colon only keep the connection open.
      return data.length > 0 ? [{ event: field("event")[0] ?? "message", data: data.join("\n") }] : [];
    });
  };
}
