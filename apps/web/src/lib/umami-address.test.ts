import { describe, expect, it } from "vitest";
import { isUmamiCloud, umamiAddress } from "./umami-address.ts";

describe("Umami address in the add form", () => {
  it("adds https://, or http:// for a local address, and drops trailing slashes", () => {
    expect(umamiAddress(" umami.example.com/ ")).toBe("https://umami.example.com");
    expect(umamiAddress("localhost:3000")).toBe("http://localhost:3000");
    expect(umamiAddress("192.168.1.20:3000/umami/")).toBe("http://192.168.1.20:3000/umami");
    expect(umamiAddress("umami:3000")).toBe("http://umami:3000");
    expect(umamiAddress("8.8.8.8")).toBe("https://8.8.8.8");
    expect(umamiAddress("https://localhost:3000")).toBe("https://localhost:3000");
    expect(umamiAddress("http:/x")).toBe("http:/x");
    expect(umamiAddress("")).toBe("");
  });

  it("knows Umami Cloud's addresses", () => {
    expect(isUmamiCloud("cloud.umami.is")).toBe(true);
    expect(isUmamiCloud("https://api.umami.is/v1")).toBe(true);
    expect(isUmamiCloud("umami.example.com")).toBe(false);
    expect(isUmamiCloud("")).toBe(false);
  });
});
