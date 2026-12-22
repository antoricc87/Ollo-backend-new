import nodemailer from "nodemailer";

/**
 * ONE MAILER (Dec 22 2026). Provider interface with two transports:
 * - SES (SMTP interface) when AWS_SES_HOST / AWS_SES_PORT / AWS_SES_USER /
 *   AWS_SES_PASS are all set; sender = AWS_SES_FROM (a verified SES identity).
 * - Dev transport otherwise: sends nothing.
 * Either way the log line is only "mail sent to <masked email>, <subject>".
 * `devNote` (a reset code, a link) is printed ONLY when NODE_ENV=development
 * and never by the SES transport, so a live code is never logged elsewhere.
 */
export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Local-only hint (e.g. the code) for development without a provider. */
  devNote?: string;
}

export interface MailTransport {
  readonly name: "ses" | "dev";
  send(msg: MailMessage): Promise<void>;
}

const DEFAULT_FROM = '"Ollo Health" <info@ollo-health.com>';

/** "roberto@ollo-health.com" → "r***@o***.com". Never logs the address itself. */
export const maskEmail = (email: string): string => {
  const [local, domain] = String(email ?? "").split("@");
  if (!local || !domain) return "***";
  const dot = domain.lastIndexOf(".");
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : "";
  return `${local[0]}***@${host[0] ?? ""}***${tld}`;
};

export const isDevelopment = (): boolean => process.env.NODE_ENV === "development";

export const sesConfigured = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!(env.AWS_SES_HOST && env.AWS_SES_PORT && env.AWS_SES_USER && env.AWS_SES_PASS);

const sesTransport = (): MailTransport => {
  const transporter = nodemailer.createTransport({
    host: process.env.AWS_SES_HOST,
    port: Number(process.env.AWS_SES_PORT),
    secure: process.env.AWS_SES_PORT === "465",
    auth: { user: process.env.AWS_SES_USER, pass: process.env.AWS_SES_PASS },
  });
  return {
    name: "ses",
    async send(msg) {
      await transporter.sendMail({
        from: process.env.AWS_SES_FROM || DEFAULT_FROM,
        to: msg.to,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
      });
      console.log(`mail sent to ${maskEmail(msg.to)}, ${msg.subject}`);
    },
  };
};

const devTransport = (): MailTransport => ({
  name: "dev",
  async send(msg) {
    console.log(`mail sent to ${maskEmail(msg.to)}, ${msg.subject} (dev transport: not delivered)`);
    if (msg.devNote && isDevelopment()) console.log(`[dev only] ${msg.devNote}`);
  },
});

let override: MailTransport | null = null;
/** Tests swap the transport here. */
export const setMailTransport = (t: MailTransport | null) => {
  override = t;
};

export const mailTransport = (): MailTransport =>
  override ?? (sesConfigured() ? sesTransport() : devTransport());

/** Sends; failures are logged without the address or body and re-thrown. */
export const sendMail = async (msg: MailMessage): Promise<void> => {
  const t = mailTransport();
  try {
    await t.send(msg);
  } catch (e) {
    console.error(`mail to ${maskEmail(msg.to)} failed (${t.name}):`, (e as Error)?.message ?? "error");
    throw e;
  }
};
