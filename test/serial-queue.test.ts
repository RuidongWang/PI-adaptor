import { describe, expect, it } from "vitest";
import { SerialQueue } from "../src/util/serial-queue.js";

describe("SerialQueue", () => {
  it("runs submissions in order and continues after a rejected job", async () => {
    const queue = new SerialQueue();
    const order: number[] = [];
    await Promise.all([1, 2, 3].map(value => queue.run(async () => {
      await Promise.resolve();
      order.push(value);
    })));
    expect.soft(order).toEqual([1, 2, 3]);

    const retryQueue = new SerialQueue();
    const failed = retryQueue.run(async () => {
      throw new Error("fixture");
    });
    const next = retryQueue.run(async () => "next");
    await expect.soft(failed).rejects.toThrow("fixture");
    await expect.soft(next).resolves.toBe("next");
    await expect.soft(retryQueue.wait()).resolves.toBeUndefined();
  });
});
