import { describe, it, expect, vi } from "vitest";
import { emailFrom, DEFAULT_EMAIL_FROM } from "@/lib/email";

describe("emailFrom sender guard", () => {
  it("uses EMAIL_FROM when set", () => {
    expect(emailFrom({ EMAIL_FROM: "Shop <hi@example.com>" })).toBe("Shop <hi@example.com>");
  });
  it("falls back to sandbox default outside production without warning", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(emailFrom({ NODE_ENV: "development" })).toBe(DEFAULT_EMAIL_FROM);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
