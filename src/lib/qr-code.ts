/**
 * QR matrix generation for the 2FA setup screen.
 *
 * Wraps the vendored qrcode-generator (MIT, see vendor header). This
 * module is dynamically imported by the security page only when a setup
 * secret exists, so the encoder never ships in the initial bundle.
 * Generation is fully local — the otpauth secret never leaves the
 * browser. Returns null instead of throwing if the text cannot fit.
 */
import qrcodeFactory from "@/lib/vendor/qrcode-generator";

interface QrInstance {
  addData(data: string, mode?: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}
const qrcode = qrcodeFactory as unknown as (
  typeNumber: number,
  errorCorrectionLevel: string,
) => QrInstance;

export function qrMatrix(text: string): boolean[][] | null {
  try {
    const qr = qrcode(0, "M"); // 0 = smallest version that fits
    qr.addData(text, "Byte");
    qr.make();
    const count = qr.getModuleCount();
    const rows: boolean[][] = [];
    for (let r = 0; r < count; r++) {
      const row: boolean[] = [];
      for (let c = 0; c < count; c++) row.push(qr.isDark(r, c));
      rows.push(row);
    }
    return rows;
  } catch {
    return null;
  }
}
