import { describe, expect, it } from "vitest";
import { projectRawKeepMonths, projectSlugBase, projectWeekStart } from "./projects.ts";

describe("project slugs from any script", () => {
  const fixed = () => Buffer.from([0, 1, 2, 3, 4, 5]);
  it("drops accents and romanises Cyrillic and Greek", () => {
    expect(projectSlugBase("Café Crème")).toBe("cafe-creme");
    expect(projectSlugBase("Ünïcode Labs")).toBe("unicode-labs");
    expect(projectSlugBase("Straße & Søn")).toBe("strasse-son");
    expect(projectSlugBase("Мой блог")).toBe("moy-blog");
    expect(projectSlugBase("Київ новини")).toBe("kiyiv-novini");
    expect(projectSlugBase("Αθήνα")).toBe("athina");
    expect(projectSlugBase("Tiếng Việt")).toBe("tieng-viet");
    expect(projectSlugBase("My Site: Blog & Docs")).toBe("my-site-blog-docs");
    expect(projectSlugBase(`${"a".repeat(47)} b`)).toBe("a".repeat(47));
  });

  it("gives a short readable ID when nothing can be romanised", () => {
    for (const name of ["新闻网站", "مدونة", "ब्लॉग", "✨✨", ""]) {
      const slug = projectSlugBase(name, fixed);
      expect(slug).toBe("project-abcdef");
    }
    const a = projectSlugBase("新闻网站");
    const b = projectSlugBase("新闻网站");
    expect(a).toMatch(/^project-[a-z2-9]{6}$/);
    expect(a).not.toBe(b);
  });
});

describe("project settings", () => {
  it("reads the week start by number or name", () => {
    expect(projectWeekStart(1)).toBe(1);
    expect(projectWeekStart("Sunday")).toBe(0);
    expect(projectWeekStart("saturday")).toBe(6);
    expect(() => projectWeekStart(3)).toThrow(/monday/);
    expect(() => projectWeekStart("friday")).toThrow(/monday/);
  });

  it("keeps raw rows forever by default, or for 3 to 120 months", () => {
    expect(projectRawKeepMonths(null)).toBeNull();
    expect(projectRawKeepMonths("all")).toBeNull();
    expect(projectRawKeepMonths(24)).toBe(24);
    for (const bad of [0, 2, 121, 12.5, "24", undefined])
      expect(() => projectRawKeepMonths(bad)).toThrow(/rawKeepMonths/);
  });
});
