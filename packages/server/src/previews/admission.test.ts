import { expect, test } from "bun:test";
import { DisplayAdmission } from "../displays/admission";
import { ViewAdmission } from "./admission";

test("preview and display streams share workspace and instance limits", () => {
  const views = new ViewAdmission();
  const displays = new DisplayAdmission(views);
  const release: (() => void)[] = [];
  for (let index = 0; index < 32; index++) release.push(views.reserve("one", "a"), views.reserve("one", "b"));
  expect(() => displays.reserve("one", false)).toThrow();
  release.pop()?.();
  const control = displays.reserve("one", true);
  for (let index = 0; index < 32; index++) release.push(views.reserve("two", "a"), views.reserve("two", "b"));
  expect(() => displays.reserve("three", false)).toThrow();
  control();
  control();
  const final = displays.reserve("three", false);
  expect(() => views.reserve("four", "a")).toThrow();
  final();
  for (const stop of release) stop();
});

test("frame waiters are bounded per workspace, abortable and resume once", async () => {
  const views = new ViewAdmission();
  const controller = new AbortController();
  const reserve = (workspace: string) => views.reserveFrame(workspace, "web", controller.signal);
  const held = await Promise.all(Array.from({ length: 8 }, () => reserve("one")));
  const others = await Promise.all(Array.from({ length: 8 }, () => reserve("two")));
  const pending = Array.from({ length: 256 }, () => reserve("one"));
  await expect(reserve("one")).rejects.toThrow("queue full");
  const second = reserve("two");
  others[0]?.();
  others[0]?.();
  const release = await second;
  release();
  const waiting = Promise.allSettled(pending);
  controller.abort();
  expect((await waiting).every((result) => result.status === "rejected")).toBe(true);
  for (const close of [...held, ...others]) close();
});
