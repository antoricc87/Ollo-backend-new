/**
 * Patient password reset (in-app code flow, Dec 22 2026): no enumeration,
 * hash-only storage, expiry, 5-attempt cap, single use, one active code,
 * token revocation, rate limits, generic login failure.
 */
type Row = { id: string; patientId: string; email: string; otp: string | null; codeHash: string | null; attempts: number; createdAt: Date; expiresAt: Date; used: boolean };
type Pat = { id: string; email: string; password: string | null; tokenVersion: number; passwordChangedAt: Date | null };

const db: { patients: Pat[]; codes: Row[] } = { patients: [], codes: [] };
let seq = 0;
const matchCode = (r: Row, w: any = {}) =>
  (w.id === undefined || r.id === w.id) &&
  (w.patientId === undefined || r.patientId === w.patientId) &&
  (w.used === undefined || r.used === w.used) &&
  (w.codeHash?.not !== null || r.codeHash !== null) &&
  (w.attempts?.lt === undefined || r.attempts < w.attempts.lt);
const findPatient = (w: any) => db.patients.find((p) => (w.id ? p.id === w.id : p.email === w.email)) ?? null;

jest.mock("../../src/utility/prismaClient", () => ({
  __esModule: true,
  default: {
    patient: {
      findUnique: jest.fn(async ({ where }: any) => findPatient(where)),
      findFirst: jest.fn(async () => null),
      update: jest.fn(async ({ where, data }: any) => {
        const p = findPatient(where)!;
        if (data.password !== undefined) p.password = data.password;
        if (data.tokenVersion?.increment) p.tokenVersion += data.tokenVersion.increment;
        if (data.passwordChangedAt) p.passwordChangedAt = data.passwordChangedAt;
        return p;
      }),
    },
    resetPassword: {
      updateMany: jest.fn((args: any) => {
        const rows = db.codes.filter((r) => matchCode(r, args.where));
        for (const r of rows) {
          if (args.data.used !== undefined) r.used = args.data.used;
          if (args.data.attempts?.increment) r.attempts += args.data.attempts.increment;
        }
        return Promise.resolve({ count: rows.length });
      }),
      create: jest.fn((args: any) => {
        const r: Row = { id: `c${++seq}`, otp: null, createdAt: new Date(Date.now() + seq), ...args.data };
        db.codes.push(r);
        return Promise.resolve(r);
      }),
      findFirst: jest.fn(async ({ where }: any) =>
        db.codes.filter((r) => matchCode(r, where)).sort((a, b) => +b.createdAt - +a.createdAt)[0] ?? null),
    },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import PasswordService, { BAD_CODE_MESSAGE, FORGOT_MESSAGE, MAX_ATTEMPTS, hashCode } from "../../src/services/password/model/password.model";
import passwordApi, { limits } from "../../src/services/password/controller/password.controller";
import { setMailTransport, MailMessage, maskEmail } from "../../src/utils/mailer";
import { signJWT, tokenPayload, verifyToken } from "../../src/utils/auth_token";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-for-jest-only";
const GOOD = "NewPass1!";
let sent: MailMessage[] = [];
const codeFromMail = () => /(\d{6})/.exec(sent[sent.length - 1].text!)![1];

const res = () => {
  const r: any = { statusCode: 0, body: null, headers: {} };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: any) => ((r.body = b), r);
  r.setHeader = (k: string, v: string) => (r.headers[k] = v);
  return r;
};
const call = async (fn: any, body: any, ip = "1.1.1.1") => {
  const r = res();
  await fn({ body, ip } as any, r);
  return r;
};

beforeEach(async () => {
  db.codes = [];
  db.patients = [{ id: "p1", email: "ada@example.com", password: await bcrypt.hash("OldPass1!", 4), tokenVersion: 0, passwordChangedAt: null }];
  sent = [];
  setMailTransport({ name: "dev", send: async (m) => void sent.push(m) });
  Object.values(limits).forEach((l) => l.reset());
});

describe("request a code", () => {
  it("answers the same for an unknown and a known email; mails only the known one", async () => {
    const a = await call(passwordApi.forgot, { email: "nobody@example.com" });
    const b = await call(passwordApi.forgot, { email: " ADA@example.com " });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(a.body.message).toBe(FORGOT_MESSAGE);
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("ada@example.com");
  });

  it("stores only an HMAC of the code, never the code", async () => {
    await PasswordService.requestCode("ada@example.com");
    await new Promise((r) => setImmediate(r));
    const code = codeFromMail();
    const row = db.codes[0];
    expect(row.otp).toBeNull();
    expect(row.codeHash).toBe(hashCode("p1", code));
    expect(JSON.stringify(row)).not.toContain(code);
  });

  it("keeps one active code per account", async () => {
    await PasswordService.requestCode("ada@example.com");
    await PasswordService.requestCode("ada@example.com");
    expect(db.codes.filter((r) => !r.used)).toHaveLength(1);
  });
});

describe("reset with the code", () => {
  const fresh = async () => {
    await PasswordService.requestCode("ada@example.com");
    await new Promise((r) => setImmediate(r));
    return codeFromMail();
  };
  const wrong = (c: string) => String((Number(c) + 1) % 1_000_000).padStart(6, "0");

  it("sets the password with the right code and revokes every token", async () => {
    const oldToken = await signJWT(tokenPayload("p1", 0));
    const code = await fresh();
    const r = await call(passwordApi.reset, { email: "ada@example.com", code, password: GOOD });
    expect(r.statusCode).toBe(200);
    const p = db.patients[0];
    expect(await bcrypt.compare(GOOD, p.password!)).toBe(true);
    expect(p.tokenVersion).toBe(1);
    expect(p.passwordChangedAt).toBeInstanceOf(Date);

    const r2 = res();
    const next = jest.fn();
    verifyToken({ headers: { "access-token": oldToken }, body: {}, query: {}, params: {} } as any, r2, next);
    await new Promise((r) => setTimeout(r, 20));
    expect(next).not.toHaveBeenCalled();
    expect(r2.statusCode).toBe(401);

    const newToken = await signJWT(tokenPayload("p1", p.tokenVersion));
    const next2 = jest.fn();
    verifyToken({ headers: { "access-token": newToken }, body: {}, query: {}, params: {} } as any, res(), next2);
    await new Promise((r) => setTimeout(r, 20));
    expect(next2).toHaveBeenCalled();
  });

  it("is single use", async () => {
    const code = await fresh();
    expect((await PasswordService.resetWithCode("ada@example.com", code, GOOD)).ok).toBe(true);
    const again = await PasswordService.resetWithCode("ada@example.com", code, "Another1!");
    expect(again).toEqual({ ok: false, reason: "bad_code", message: BAD_CODE_MESSAGE });
  });

  it("dies after 5 wrong tries, even for the right code afterwards", async () => {
    const code = await fresh();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      expect((await PasswordService.resetWithCode("ada@example.com", wrong(code), GOOD)).ok).toBe(false);
    }
    expect(db.codes[0].used).toBe(true);
    expect((await PasswordService.resetWithCode("ada@example.com", code, GOOD)).ok).toBe(false);
    expect(db.patients[0].tokenVersion).toBe(0);
  });

  it("expires after 10 minutes", async () => {
    const code = await fresh();
    db.codes[0].expiresAt = new Date(Date.now() - 1000);
    expect((await PasswordService.resetWithCode("ada@example.com", code, GOOD)).ok).toBe(false);
  });

  it("an older code stops working once a new one is sent", async () => {
    const first = await fresh();
    const second = await fresh();
    if (first !== second) expect((await PasswordService.resetWithCode("ada@example.com", first, GOOD)).ok).toBe(false);
    expect((await PasswordService.resetWithCode("ada@example.com", second, GOOD)).ok).toBe(true);
  });

  it("gives an unknown email the same answer as a wrong code", async () => {
    const code = await fresh();
    const unknown = await call(passwordApi.reset, { email: "nobody@example.com", code, password: GOOD });
    const bad = await call(passwordApi.reset, { email: "ada@example.com", code: wrong(code), password: GOOD });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toEqual(bad.body);
  });

  it("applies the sign-up password rules without using up an attempt", async () => {
    const code = await fresh();
    for (const weak of ["short1!", "nocapital1!", "NoNumber!", "NoSpecial1"]) {
      const r = await PasswordService.resetWithCode("ada@example.com", code, weak);
      expect(r).toMatchObject({ ok: false, reason: "weak" });
    }
    expect(db.codes[0].attempts).toBe(0);
  });
});

describe("rate limits", () => {
  it("caps code requests per email (any IP) and per IP (any email)", async () => {
    for (let i = 0; i < 3; i++) expect((await call(passwordApi.forgot, { email: "x@example.com" }, `9.9.9.${i}`)).statusCode).toBe(200);
    expect((await call(passwordApi.forgot, { email: "x@example.com" }, "9.9.9.9")).statusCode).toBe(429);
    for (let i = 0; i < 10; i++) await call(passwordApi.forgot, { email: `u${i}@example.com` }, "2.2.2.2");
    expect((await call(passwordApi.forgot, { email: "new@example.com" }, "2.2.2.2")).statusCode).toBe(429);
  });

  it("caps verify attempts per email and per IP", async () => {
    for (let i = 0; i < 10; i++) await call(passwordApi.reset, { email: "ada@example.com", code: "000000", password: GOOD }, `8.8.8.${i}`);
    expect((await call(passwordApi.reset, { email: "ada@example.com", code: "000000", password: GOOD }, "8.8.8.99")).statusCode).toBe(429);
    for (let i = 0; i < 20; i++) await call(passwordApi.reset, { email: `v${i}@example.com`, code: "000000", password: GOOD }, "3.3.3.3");
    expect((await call(passwordApi.reset, { email: "w@example.com", code: "000000", password: GOOD }, "3.3.3.3")).statusCode).toBe(429);
  });
});

describe("mailer", () => {
  it("masks the address", () => {
    expect(maskEmail("ada@example.com")).toBe("a***@e***.com");
  });

  it("prints the dev note only in development, never the code otherwise", async () => {
    setMailTransport(null);
    const saved = { ...process.env };
    for (const k of ["AWS_SES_HOST", "AWS_SES_PORT", "AWS_SES_USER", "AWS_SES_PASS"]) delete process.env[k];
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const { sendMail } = await import("../../src/utils/mailer");
    try {
      process.env.NODE_ENV = "production";
      await sendMail({ to: "ada@example.com", subject: "S", html: "<p>123456</p>", devNote: "code 123456" });
      expect(log.mock.calls.flat().join(" ")).not.toContain("123456");
      expect(log.mock.calls.flat().join(" ")).not.toContain("ada@example.com");
      log.mockClear();
      process.env.NODE_ENV = "development";
      await sendMail({ to: "ada@example.com", subject: "S", html: "", devNote: "code 123456" });
      expect(log.mock.calls.flat().join(" ")).toContain("123456");
    } finally {
      process.env = saved;
      log.mockRestore();
    }
  });
});

describe("sign-in failure", () => {
  it("says the same for an unknown email and a wrong password", async () => {
    const { patientLogin, LOGIN_FAILED } = await import("../../src/services/patient/model/patient.model");
    await expect(patientLogin("nobody@example.com", "x")).rejects.toThrow(LOGIN_FAILED);
    await expect(patientLogin("ada@example.com", "WrongPass1!")).rejects.toThrow(LOGIN_FAILED);
    expect(LOGIN_FAILED).toBe("Email or password is incorrect");
  });
});

it("verifyToken rejects an old token without tv after a reset", async () => {
  db.patients[0].tokenVersion = 1;
  const legacy = jwt.sign({ user: { id: "p1" } }, process.env.JWT_SECRET!);
  const r = res();
  const next = jest.fn();
  verifyToken({ headers: { "access-token": legacy }, body: {}, query: {}, params: {} } as any, r, next);
  await new Promise((r) => setTimeout(r, 20));
  expect(next).not.toHaveBeenCalled();
  expect(r.statusCode).toBe(401);
});
