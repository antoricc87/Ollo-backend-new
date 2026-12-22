/**
 * Password rules — the same four the app's sign-up screen shows
 * (app/registration/userregistration.tsx): 8+ characters, a capital letter,
 * a number, a special character. Returns the first rule missed, or null.
 */
export const SPECIAL_CHARACTER = /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/;

export const passwordProblem = (password: unknown): string | null => {
  if (typeof password !== "string" || password.length < 8) return "Use at least 8 characters";
  if (password.length > 128) return "Use at most 128 characters";
  if (!/[A-Z]/.test(password)) return "Add a capital letter";
  if (!/\d/.test(password)) return "Add a number";
  if (!SPECIAL_CHARACTER.test(password)) return "Add a special character";
  return null;
};
