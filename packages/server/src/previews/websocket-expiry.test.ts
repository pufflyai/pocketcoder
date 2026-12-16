import { expect, test } from "bun:test";
import { previewExpiryDelay } from "./websocket";

test("long preview deadlines fit the timer range and still retain their last interval", () => {
  const max = 2_147_483_647;
  const deadline = max + 6000;
  expect(previewExpiryDelay(deadline, 1000)).toBe(max);
  expect(previewExpiryDelay(deadline, max + 1000)).toBe(5000);
  expect(previewExpiryDelay(deadline, deadline + 1)).toBe(0);
});
