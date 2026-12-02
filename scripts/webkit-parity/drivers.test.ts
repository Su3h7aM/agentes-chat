import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DESKTOP_POINTER_FLAGS, profileBase } from "./drivers";

describe("profileBase", () => {
  test("keeps a short system temp folder", () => {
    expect(profileBase("/var/tmp")).toBe("/var/tmp");
  });

  test("uses /tmp for a long temp folder, so the SingletonSocket path stays short", () => {
    const longTemp = "/home/someone/.t3/userdata/antigravity-tmp/a-long-per-app-temp-folder";
    expect(profileBase(longTemp)).toBe(existsSync("/tmp") ? "/tmp" : longTemp);
  });
});

describe("DESKTOP_POINTER_FLAGS", () => {
  test("reports a fine pointer and hover, as a desktop Chromium does", () => {
    const flags = DESKTOP_POINTER_FLAGS.join(" ");
    expect(flags).toContain("primaryPointerType=4");
    expect(flags).toContain("availablePointerTypes=4");
    expect(flags).toContain("primaryHoverType=2");
    expect(flags).toContain("availableHoverTypes=2");
  });
});
