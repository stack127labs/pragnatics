import { describe, expect, it } from "vitest";
import {
  chipParts,
  filterText,
  joinValues,
  pluralField,
  removeLabel,
  showClearAll,
} from "./filter-chips.ts";

describe("joinValues", () => {
  it("joins values as a sum: their traffic together", () => {
    expect(joinValues(["India"])).toBe("India");
    expect(joinValues(["India", "US"])).toBe("India + US");
    expect(joinValues(["India", "US", "UK"])).toBe("India + US + UK");
    expect(joinValues(["India", "US"], false, ", ")).toBe("India, US");
  });

  it("says + N more after the first two when there are more than three", () => {
    expect(joinValues(["India", "US", "UK", "Japan", "Brazil"])).toBe("India + US + 3 more");
    expect(joinValues(["India", "US", "UK", "Japan"], false, ", ")).toBe("India, US and 2 more");
  });

  it("lists every value when asked for all", () => {
    expect(joinValues(["India", "US", "UK", "Japan"], true)).toBe("India + US + UK + Japan");
  });

  it("shows an empty value as (none)", () => {
    expect(joinValues([""])).toBe("(none)");
    expect(joinValues(["  ", "google.com"])).toBe("(none) + google.com");
    expect(joinValues([])).toBe("(none)");
  });
});

describe("pluralField", () => {
  it("names the field for several values", () => {
    expect(pluralField("Page")).toBe("Pages");
    expect(pluralField("Entry page")).toBe("Entry pages");
    expect(pluralField("Country")).toBe("Countries");
    expect(pluralField("City")).toBe("Cities");
    expect(pluralField("Device")).toBe("Devices");
    expect(pluralField("Browser")).toBe("Browsers");
    expect(pluralField("OS")).toBe("OS");
  });
});

describe("chipParts and filterText", () => {
  it("reads is and is not for one value", () => {
    expect(chipParts({ id: "page", field: "Page", values: ["/blog"] })).toEqual({
      field: "Page",
      verb: "is",
      value: "/blog",
    });
    expect(filterText({ id: "page", field: "Page", values: ["/about"], not: true })).toBe(
      "Page is not /about",
    );
  });

  it("reads several values as their traffic together, and is not as none of them", () => {
    const two = { id: "page", field: "Page", values: ["/shop/shoes", "/shop/shirts"] };
    expect(chipParts(two)).toEqual({
      field: "Pages:",
      verb: "",
      value: "/shop/shoes + /shop/shirts",
    });
    expect(filterText(two)).toBe("Pages: /shop/shoes + /shop/shirts");
    expect(chipParts({ ...two, not: true })).toEqual({
      field: "Page",
      verb: "is not",
      value: "/shop/shoes, /shop/shirts",
    });
    expect(filterText({ ...two, not: true })).toBe("Page is not /shop/shoes, /shop/shirts");
    expect(filterText({ ...two, plural: "Landing pages" })).toBe(
      "Landing pages: /shop/shoes + /shop/shirts",
    );
  });

  it("keeps every value in the full text, even when the chip shortens them", () => {
    const f = { id: "country", field: "Country", values: ["India", "US", "UK", "Japan"] };
    expect(chipParts(f).value).toBe("India + US + 2 more");
    expect(filterText(f)).toBe("Countries: India + US + UK + Japan");
  });

  it("names the remove button after the filter", () => {
    expect(removeLabel({ id: "page", field: "Page", values: ["/blog"] })).toBe(
      "Remove filter: Page is /blog",
    );
  });
});

describe("showClearAll", () => {
  it("shows from two chips", () => {
    expect(showClearAll(0)).toBe(false);
    expect(showClearAll(1)).toBe(false);
    expect(showClearAll(2)).toBe(true);
  });
});
