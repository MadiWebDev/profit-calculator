import { describe, it, expect } from "vitest";
import {
  SECURITY_EVENT_LABELS,
  securityEventLabel,
  describeDevice,
  relativeTime,
} from "@/lib/security-page";
import { qrMatrix } from "@/lib/qr-code";

describe("securityEventLabel", () => {
  it("labels every known event type in plain language (no raw snake_case)", () => {
    for (const [type, label] of Object.entries(SECURITY_EVENT_LABELS)) {
      expect(label.length).toBeGreaterThan(3);
      expect(label).not.toContain("_");
      expect(securityEventLabel(type)).toBe(label);
    }
    expect(Object.keys(SECURITY_EVENT_LABELS)).toHaveLength(27);
  });

  it("prettifies unknown types instead of showing them raw", () => {
    expect(securityEventLabel("some_future_event")).toBe("Some future event");
    expect(securityEventLabel("")).toBe("Security event");
  });
});

describe("describeDevice", () => {
  it("identifies Chrome on Windows (UA also contains Safari)", () => {
    const d = describeDevice(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    );
    expect(d.label).toBe("Chrome on Windows");
    expect(d.isMobile).toBe(false);
  });

  it("identifies Edge before Chrome", () => {
    const d = describeDevice(
      "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/126.0 Safari/537.36 Edg/126.0",
    );
    expect(d.browser).toBe("Edge");
  });

  it("identifies Safari on iPhone as mobile", () => {
    const d = describeDevice(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    );
    expect(d.label).toBe("Safari on iPhone");
    expect(d.isMobile).toBe(true);
  });

  it("identifies Firefox on Linux and Chrome on Android", () => {
    expect(describeDevice("Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0").label)
      .toBe("Firefox on Linux");
    const android = describeDevice(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36",
    );
    expect(android.label).toBe("Chrome on Android");
    expect(android.isMobile).toBe(true);
  });

  it("falls back honestly for missing/unknown agents", () => {
    expect(describeDevice(undefined).label).toBe("Unknown device");
    expect(describeDevice("curl/8.0").label).toBe("Unknown device");
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-12-30T12:00:00Z").getTime();
  it("formats recent times", () => {
    expect(relativeTime("2026-12-30T11:59:30Z", now)).toBe("just now");
    expect(relativeTime("2026-12-30T11:55:00Z", now)).toBe("5 minutes ago");
    expect(relativeTime("2026-12-30T11:00:00Z", now)).toBe("1 hour ago");
    expect(relativeTime("2026-12-27T12:00:00Z", now)).toBe("3 days ago");
  });
  it("falls back to a date after 30 days and handles garbage", () => {
    expect(relativeTime("2026-01-15T12:00:00Z", now)).toContain("2026");
    expect(relativeTime("not-a-date", now)).toBe("");
  });
});

describe("qrMatrix", () => {
  it("produces a square matrix with finder patterns for an otpauth URL", () => {
    const url =
      "otpauth://totp/GetProfitCalc:seller@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GetProfitCalc";
    const m = qrMatrix(url);
    expect(m).not.toBeNull();
    const n = m!.length;
    expect(n).toBeGreaterThanOrEqual(21);
    expect((n - 17) % 4).toBe(0); // valid QR version size
    for (const row of m!) expect(row).toHaveLength(n);
    // Finder pattern corners: dark border at (0,0), (0,n-1), (n-1,0)
    expect(m![0][0]).toBe(true);
    expect(m![0][n - 1]).toBe(true);
    expect(m![n - 1][0]).toBe(true);
    // Timing patterns alternate along row/col 6
    expect(m![6][8]).toBe(true);
    expect(m![6][9]).toBe(false);
  });

  it("is deterministic and differs for different secrets", () => {
    const a = qrMatrix("otpauth://totp/X?secret=AAAAAAAAAAAAAAAA");
    const b = qrMatrix("otpauth://totp/X?secret=AAAAAAAAAAAAAAAA");
    const c = qrMatrix("otpauth://totp/X?secret=BBBBBBBBBBBBBBBB");
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });
});
