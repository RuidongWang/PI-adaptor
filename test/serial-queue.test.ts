import { describe, expect, it } from "vitest";
import { SerialQueue } from "../src/util/serial-queue.js";

describe("SerialQueue", () => {
  it("runs work in submission order", async () => {
    const queue = new SerialQueue();
    const order: number[] = [];
    await Promise.all([1, 2, 3].map(value => queue.run(async () => {
      await Promise.resolve();
      order.push(value);
    })));
    expect(order).toEqual([1, 2, 3]);
  });

  it("keeps later work runnable after a failure", async () => {
    const queue = new SerialQueue();
    const failed = queue.run(async () => {
      throw new Error("fixture");
    });
    const next = queue.run(async () => "next");
    await expect(failed).rejects.toThrow("fixture");
    await expect(next).resolves.toBe("next");
    await expect(queue.wait()).resolves.toBeUndefined();
  });
});
