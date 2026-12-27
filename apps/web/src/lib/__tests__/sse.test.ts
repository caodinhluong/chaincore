import { expect, it } from "vitest";
import { createSseParser } from "../sse";

it("reads event stream messages however they are cut, and skips keep-alive lines", () => {
  const text = 'event: connected\ndata: {"a":1}\n\n: keepalive\n\nevent: chaincore_event\ndata: {"topic":"x"}\n\ndata: one\ndata: two\n\n';
  const expected = [
    { event: "connected", data: '{"a":1}' },
    { event: "chaincore_event", data: '{"topic":"x"}' },
    { event: "message", data: "one\ntwo" },
  ];
  expect(createSseParser()(text)).toEqual(expected);
  const parse = createSseParser();
  expect([...text].flatMap((char) => parse(char))).toEqual(expected);
  expect(parse("data: unfinished")).toEqual([]);
});
