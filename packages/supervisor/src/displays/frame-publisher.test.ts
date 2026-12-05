import { expect, test } from "bun:test";
import { FramePublisher } from "./frame-publisher";

test("the screencast rate limit publishes the latest frame after rapid edits", async () => {
  const sent: { value: number | undefined; at: number }[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const publisher = new FramePublisher((bytes) => {
    const isFirst = sent.length === 0;
    // A slow callback can make the receiver observe the first frame late.
    if (isFirst) Bun.sleepSync(40);
    sent.push({ value: bytes[0], at: performance.now() });
    if (isFirst) first.resolve();
    else second.resolve();
  });
  try {
    publisher.receive(new Uint8Array([1]));
    await first.promise;
    publisher.receive(new Uint8Array([2]));
    publisher.receive(new Uint8Array([3]));
    await second.promise;
    expect(sent.map((frame) => frame.value)).toEqual([1, 3]);
    expect((sent[1]?.at ?? 0) - (sent[0]?.at ?? 0)).toBeGreaterThanOrEqual(1000 / 15);
  } finally {
    publisher.close();
  }
});
