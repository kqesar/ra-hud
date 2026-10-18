import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RA_SERVER, parseRaServer } from "./ra-server.ts";

test("unset means the real site", () => {
  strictEqual(parseRaServer(undefined), DEFAULT_RA_SERVER);
  strictEqual(parseRaServer(""), DEFAULT_RA_SERVER);
});

test("https anywhere, plain http only to the loopback interface", () => {
  strictEqual(parseRaServer("https://ra.example.org/some/path"), "https://ra.example.org");
  strictEqual(parseRaServer("http://127.0.0.1:41234"), "http://127.0.0.1:41234");
  strictEqual(parseRaServer("http://localhost:8080/"), "http://localhost:8080");
  // The Connect token travels to this host: never in clear text off the machine.
  strictEqual(parseRaServer("http://ra.example.org") instanceof Error, true);
  strictEqual(parseRaServer("http://192.168.1.10:8080") instanceof Error, true);
  strictEqual(parseRaServer("not a url") instanceof Error, true);
});
