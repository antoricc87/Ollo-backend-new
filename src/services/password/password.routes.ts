import passwordApi from "./controller/password.controller";

/**
 * Patient password reset (in-app code flow, Dec 22 2026).
 * INTENTIONALLY PUBLIC: the caller has no session because they forgot their
 * password. Protected by the same-answer rule, in-memory rate limits (IP +
 * email), a 10-minute code, 5 attempts and single use (password.model.ts).
 * The old /generateLink + /update-password routes (emailed link to a page
 * that never existed, plaintext OTP, no attempt cap) are removed.
 */
export default class Routes {
  app: any;
  constructor(app: any) {
    this.app = app;
  }
  appRoutes() {
    this.app.post("/api/password/forgot", passwordApi.forgot);
    this.app.post("/api/password/reset", passwordApi.reset);
  }
  routesConfig() {
    this.appRoutes();
  }
}
