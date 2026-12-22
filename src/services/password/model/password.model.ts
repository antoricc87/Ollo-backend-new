import { createHmac, randomInt, timingSafeEqual } from "crypto";
import bcrypt from "bcryptjs";
import prisma from "../../../utility/prismaClient";
import { sendMail, maskEmail } from "../../../utils/mailer";
import { passwordProblem } from "../../../utils/passwordRules";

/**
 * PATIENT PASSWORD RESET — in-app 6-digit code (Dec 22 2026). Replaces the
 * old emailed link to a web page that never existed.
 * - request: always the same answer; a code is mailed only when the account exists.
 * - only an HMAC of the code is stored (keyed with PASSWORD_RESET_SECRET, else JWT_SECRET).
 * - 10 minutes, one active code per account, dead after 5 wrong tries, single use.
 * - success: new bcrypt hash + tokenVersion++ → every existing token is rejected by verifyToken.
 */
export const CODE_TTL_MIN = 10;
export const MAX_ATTEMPTS = 5;
export const FORGOT_MESSAGE =
  "If an account uses that email, we've sent it a 6-digit code. It works for 10 minutes.";
export const BAD_CODE_MESSAGE = "That code didn't work or has expired. Check it, or ask for a new one.";

export const normaliseEmail = (email: unknown): string =>
  typeof email === "string" ? email.trim().toLowerCase() : "";

const secret = (): string => {
  const s = process.env.PASSWORD_RESET_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error("PASSWORD_RESET_SECRET / JWT_SECRET missing");
  return s;
};

/** HMAC-SHA256(patientId:code). A 6-digit code alone is too small a space for a plain hash. */
export const hashCode = (patientId: string, code: string): string =>
  createHmac("sha256", secret()).update(`${patientId}:${code}`).digest("hex");

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};

export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

const mailBody = (code: string) => ({
  subject: "Your Ollo password reset code",
  html: `<h1>Reset your Ollo password</h1>
<p>Enter this code in the Ollo app. It works for ${CODE_TTL_MIN} minutes.</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:600">${code}</p>
<p>If you didn't ask to reset your password, ignore this email. Your password stays the same.</p>`,
  text: `Your Ollo password reset code: ${code}\nIt works for ${CODE_TTL_MIN} minutes. If you didn't ask for it, ignore this email.`,
});

export type ResetResult = { ok: boolean; reason?: "weak" | "bad_code"; message?: string };

class PasswordService {
  /** Never throws on an unknown email and returns nothing the caller could tell apart. */
  async requestCode(rawEmail: unknown): Promise<void> {
    const email = normaliseEmail(rawEmail);
    if (!email) return;
    const patient = await prisma.patient.findUnique({ where: { email }, select: { id: true, email: true } });
    if (!patient) return;

    const code = newCode();
    await prisma.$transaction([
      // one active code per account: anything still open is retired
      prisma.resetPassword.updateMany({ where: { patientId: patient.id, used: false }, data: { used: true } }),
      prisma.resetPassword.create({
        data: {
          patientId: patient.id,
          email: patient.email,
          codeHash: hashCode(patient.id, code),
          attempts: 0,
          expiresAt: new Date(Date.now() + CODE_TTL_MIN * 60_000),
          used: false,
        },
      }),
    ]);
    const body = mailBody(code);
    // Not awaited: the answer must not wait on (or reveal) the mail provider.
    void sendMail({
      to: patient.email,
      ...body,
      devNote: `password reset code for ${maskEmail(patient.email)}: ${code}`,
    }).catch(() => undefined);
  }

  async resetWithCode(rawEmail: unknown, rawCode: unknown, password: unknown): Promise<ResetResult> {
    const weak = passwordProblem(password);
    if (weak) return { ok: false, reason: "weak", message: weak };
    const bad: ResetResult = { ok: false, reason: "bad_code", message: BAD_CODE_MESSAGE };

    const email = normaliseEmail(rawEmail);
    const code = typeof rawCode === "string" ? rawCode.trim() : "";
    if (!email || !/^\d{6}$/.test(code)) return bad;

    const patient = await prisma.patient.findUnique({ where: { email }, select: { id: true } });
    if (!patient) return bad;
    const row = await prisma.resetPassword.findFirst({
      where: { patientId: patient.id, used: false, codeHash: { not: null } },
      orderBy: { createdAt: "desc" },
    });
    if (!row || !row.codeHash || row.expiresAt.getTime() <= Date.now() || row.attempts >= MAX_ATTEMPTS) return bad;

    if (!sameHash(row.codeHash, hashCode(patient.id, code))) {
      // count the miss only while the code is still alive; the 5th kills it
      const counted = await prisma.resetPassword.updateMany({
        where: { id: row.id, used: false, attempts: { lt: MAX_ATTEMPTS } },
        data: { attempts: { increment: 1 } },
      });
      if (counted.count && row.attempts + 1 >= MAX_ATTEMPTS) {
        await prisma.resetPassword.updateMany({ where: { id: row.id }, data: { used: true } });
      }
      return bad;
    }

    // single use, even under two concurrent submits
    const consumed = await prisma.resetPassword.updateMany({
      where: { id: row.id, used: false },
      data: { used: true },
    });
    if (consumed.count !== 1) return bad;

    const hashed = await bcrypt.hash(String(password), 10);
    await prisma.$transaction([
      prisma.patient.update({
        where: { id: patient.id },
        data: { password: hashed, tokenVersion: { increment: 1 }, passwordChangedAt: new Date() },
      }),
      prisma.resetPassword.updateMany({ where: { patientId: patient.id, used: false }, data: { used: true } }),
    ]);
    return { ok: true };
  }
}

export default new PasswordService();
