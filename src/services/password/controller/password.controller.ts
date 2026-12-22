import type { Request, Response } from "express";
import Util from "../../../utils/response";
import PasswordService, { FORGOT_MESSAGE, normaliseEmail } from "../model/password.model";
import { MemoryRateLimit } from "../../../utils/memoryRateLimit";

/**
 * Rate limits for the two public reset routes — IN MEMORY, single instance
 * only (see MemoryRateLimit). Keyed by IP and by the submitted email, whether
 * or not an account uses it, so a 429 says nothing about accounts.
 */
const WINDOW_MS = 15 * 60_000;
export const limits = {
  forgotIp: new MemoryRateLimit(10, WINDOW_MS),
  forgotEmail: new MemoryRateLimit(3, WINDOW_MS),
  resetIp: new MemoryRateLimit(20, WINDOW_MS),
  resetEmail: new MemoryRateLimit(10, WINDOW_MS),
};
const TOO_MANY = "Too many tries. Wait a few minutes and try again.";

const tooMany = (res: Response) => res.status(429).json(Util.error({ code: "rate_limited" }, TOO_MANY));

class PasswordHandler {
  /** POST /api/password/forgot {email} — always 200 with the same message. */
  async forgot(req: Request, res: Response) {
    const email = normaliseEmail(req.body?.email);
    const ipOk = limits.forgotIp.hit(`ip:${req.ip}`);
    const emailOk = limits.forgotEmail.hit(`email:${email}`);
    if (!ipOk || !emailOk) return tooMany(res);
    try {
      await PasswordService.requestCode(email);
    } catch (e) {
      console.error("password.forgot failed:", (e as Error)?.message ?? "error");
    }
    return res.status(200).json(Util.success({}, FORGOT_MESSAGE));
  }

  /** POST /api/password/reset {email, code, password} */
  async reset(req: Request, res: Response) {
    const email = normaliseEmail(req.body?.email);
    const ipOk = limits.resetIp.hit(`ip:${req.ip}`);
    const emailOk = limits.resetEmail.hit(`email:${email}`);
    if (!ipOk || !emailOk) return tooMany(res);
    try {
      const out = await PasswordService.resetWithCode(email, req.body?.code, req.body?.password);
      if (!out.ok) return res.status(400).json(Util.error({ code: out.reason }, out.message));
      return res.status(200).json(Util.success({}, "Password updated. Sign in with your new password."));
    } catch (e) {
      console.error("password.reset failed:", (e as Error)?.message ?? "error");
      return res.status(500).json(Util.error({}, "Could not update the password. Try again."));
    }
  }
}

export default new PasswordHandler();
