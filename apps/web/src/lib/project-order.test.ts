import { describe, expect, it } from "vitest";
import type { ProjectConnector } from "./api.ts";
import {
  connectorCount,
  mainConnector,
  movedText,
  moveItem,
  orderChanged,
} from "./project-order.ts";

describe("moveItem", () => {
  const list = ["a", "b", "c", "d"];

  it("moves up, down and across", () => {
    expect(moveItem(list, 2, 1)).toEqual(["a", "c", "b", "d"]);
    expect(moveItem(list, 1, 2)).toEqual(["a", "c", "b", "d"]);
    expect(moveItem(list, 0, 3)).toEqual(["b", "c", "d", "a"]);
    expect(moveItem(list, 3, 0)).toEqual(["d", "a", "b", "c"]);
  });

  it("keeps the list when moving past an end or from outside it", () => {
    expect(moveItem(list, 0, -1)).toEqual(list);
    expect(moveItem(list, 3, 4)).toEqual(list);
    expect(moveItem(list, 7, 0)).toEqual(list);
  });

  it("never changes the list it was given", () => {
    const given = ["a", "b"];
    moveItem(given, 0, 1);
    expect(given).toEqual(["a", "b"]);
  });
});

describe("orderChanged", () => {
  it("is false for the same order", () => {
    expect(orderChanged(["a", "b"], ["a", "b"])).toBe(false);
    expect(orderChanged([], [])).toBe(false);
  });

  it("is true for another order or other projects", () => {
    expect(orderChanged(["a", "b"], ["b", "a"])).toBe(true);
    expect(orderChanged(["a", "b"], ["a"])).toBe(true);
    expect(orderChanged(["a", "b"], ["a", "c"])).toBe(true);
  });
});

describe("mainConnector", () => {
  const c = (id: string, over: Partial<ProjectConnector> = {}): ProjectConnector => ({
    id,
    name: id,
    type: "umami",
    status: "ok",
    primary: false,
    ...over,
  });

  it("picks the primary, else the first, else none", () => {
    expect(
      mainConnector({ connectors: [c("gsc", { type: "gsc" }), c("u", { primary: true })] })?.id,
    ).toBe("u");
    expect(mainConnector({ connectors: [c("r1", { type: "github" }), c("r2")] })?.id).toBe("r1");
    expect(mainConnector({ connectors: [] })).toBeUndefined();
    expect(mainConnector({})).toBeUndefined();
  });

  it("counts connectors", () => {
    expect(connectorCount(1)).toBe("1 connector");
    expect(connectorCount(0)).toBe("0 connectors");
    expect(connectorCount(3)).toBe("3 connectors");
  });
});

describe("movedText", () => {
  it("names the project and its new place", () => {
    const list = [
      { id: "1", name: "Example" },
      { id: "2", name: "Pragnatics" },
    ];
    expect(movedText(list, "2")).toBe("Pragnatics moved to position 2 of 2.");
    expect(movedText(list, "9")).toBe("");
  });
});
