import { sendMail } from "./mailer";

/** Legacy entry point (waitlist, bookings): now goes through the one mailer (src/utils/mailer.ts). Never throws. */
const sendEmail = async (to: string, subject: string, html: string, text?: string) => {
  try {
    await sendMail({ to, subject, html, text });
  } catch {
    // already logged by the mailer (masked)
  }
};

export default sendEmail;
