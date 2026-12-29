/**
 * Pure client- & server-safe password policy validator aligned with
 * NIST SP 800-63B and UK NCSC recommendations:
 *   - 12–128 characters after Unicode NFKC normalization
 *   - Spaces allowed (multi-word passphrases encouraged)
 *   - No forced symbol/uppercase composition rules
 *   - Blocks control chars, trivial repeats/sequences, common breached
 *     passwords, and context-specific identifiers
 */

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const GENERIC_EMAIL_DOMAINS = new Set([
  "gmail",
  "googlemail",
  "outlook",
  "hotmail",
  "live",
  "icloud",
  "me",
  "yahoo",
  "proton",
  "protonmail",
  "btinternet",
]);

const COMMON_WEAK_PASSWORDS = new Set([
  "password1234",
  "password12345",
  "password123456",
  "passwordpassword",
  "passw0rd1234",
  "passw0rd12345",
  "123456789012",
  "1234567890123",
  "12345678901234",
  "1234567891011",
  "098765432109",
  "qwerty123456",
  "qwertyuiop12",
  "qwertyuiopas",
  "welcome12345",
  "welcome123456",
  "changeme1234",
  "changeme12345",
  "letmein12345",
  "letmein123456",
  "administrator",
  "administrator1",
  "admin1234567",
  "admin12345678",
  "iloveyou1234",
  "iloveyou12345",
  "correcthorsebatterystaple",
  "trustno12345",
  "monkey123456",
  "dragon123456",
  "sunshine1234",
  "football1234",
  "baseball1234",
  "princess1234",
  "superman1234",
  "abc123456789",
  "abcdefghijkl",
  "zaq12wsxcde3",
]);

const SEQUENCES = [
  "01234567890123456789",
  "98765432109876543210",
  "abcdefghijklmnopqrstuvwxyz",
  "zyxwvutsrqponmlkjihgfedcba",
  "qwertyuiopasdfghjklzxcvbnm",
  "mnbvcxzlkjhgfdsapoiuytrewq",
];

/**
 * Normalizes a password using Unicode NFKC without trimming spaces so
 * multi-word passphrases and mobile smart characters match consistently.
 */
export function normalizePasswordInput(raw) {
  if (typeof raw !== "string") return "";
  return raw.normalize("NFKC");
}

function hasSequentialRun(lowerPwd, minRun = 8) {
  if (lowerPwd.length < minRun) return false;
  for (let i = 0; i <= lowerPwd.length - minRun; i++) {
    const slice = lowerPwd.slice(i, i + minRun);
    for (const seq of SEQUENCES) {
      if (seq.includes(slice)) return true;
    }
  }
  return false;
}

function isTrivialPattern(pwd) {
  if (!pwd) return false;
  if (/^(.)\1+$/.test(pwd)) return true;
  const compact = pwd.replace(/\s+/g, "").toLowerCase();
  if (compact.length >= 6 && /^(.)\1+$/.test(compact)) return true;
  if (/^(.{2,4})\1{2,}$/.test(compact)) return true;
  if (hasSequentialRun(compact, 8)) return true;
  return false;
}

function collectContextTerms({ email = "", name = "", assignedClients = [] } = {}) {
  const terms = new Set(["pulse", "pulsedashboard", "gothrive"]);

  const cleanEmail = String(email || "").trim().toLowerCase();
  if (cleanEmail) {
    terms.add(cleanEmail);
    const [localPart, domainPart] = cleanEmail.split("@");
    if (localPart && localPart.length >= 3) {
      terms.add(localPart);
      for (const tok of localPart.split(/[._+-]+/)) {
        if (tok.length >= 4) terms.add(tok);
      }
    }
    if (domainPart) {
      const firstLabel = domainPart.split(".")[0];
      if (firstLabel && firstLabel.length >= 4 && !GENERIC_EMAIL_DOMAINS.has(firstLabel)) {
        terms.add(firstLabel);
      }
    }
  }

  const cleanName = String(name || "").trim().toLowerCase();
  if (cleanName) {
    for (const tok of cleanName.split(/[^a-z0-9]+/)) {
      if (tok.length >= 3) terms.add(tok);
    }
  }

  if (Array.isArray(assignedClients)) {
    for (const client of assignedClients) {
      const cleanClient = String(client || "").trim().toLowerCase();
      if (!cleanClient || cleanClient === "*") continue;
      if (cleanClient.length >= 3) terms.add(cleanClient);
      for (const tok of cleanClient.split(/[^a-z0-9]+/)) {
        if (tok.length >= 4) terms.add(tok);
      }
    }
  }

  return Array.from(terms);
}

/**
 * Validates password strength against Pulse's NIST / NCSC-aligned policy.
 * Returns `{ valid, error, checks: { minLength, maxLength, notContextual, notCommon } }`.
 */
export function validatePasswordStrength(
  rawPassword,
  { email = "", name = "", assignedClients = [] } = {}
) {
  const pwd = normalizePasswordInput(rawPassword);
  const len = Array.from(pwd).length;
  const noControlChars = !/[\x00-\x1f\x7f]/.test(pwd);
  const minLength = len >= PASSWORD_MIN_LENGTH;
  const maxLength = len <= PASSWORD_MAX_LENGTH;

  const lower = pwd.toLowerCase();
  const stripped = lower.replace(/[^a-z0-9]/g, "");

  const contextTerms = collectContextTerms({ email, name, assignedClients });
  const containsContextTerm =
    len > 0 &&
    contextTerms.some((term) => {
      if (!term) return false;
      if (term.length === 3) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[^a-z])${escaped}(?:[^a-z]|$)`).test(lower);
      }
      const termStripped = term.replace(/[^a-z0-9]/g, "");
      return lower.includes(term) || (termStripped.length >= 4 && stripped.includes(termStripped));
    });
  const notContextual = !containsContextTerm;

  const trivial = len > 0 && isTrivialPattern(pwd);
  const inCommonList =
    len > 0 &&
    (COMMON_WEAK_PASSWORDS.has(lower) || COMMON_WEAK_PASSWORDS.has(stripped));
  const notCommon = !trivial && !inCommonList;

  let error = "";
  if (!noControlChars) {
    error = "Password cannot contain control characters.";
  } else if (!minLength) {
    error = `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
  } else if (!maxLength) {
    error = `Password must be ${PASSWORD_MAX_LENGTH} characters or fewer.`;
  } else if (!notCommon) {
    error = "This password is too easy to guess. Try a unique multi-word passphrase.";
  } else if (!notContextual) {
    error = "Avoid using your name, email, company, or Pulse in your password.";
  }

  return {
    valid: noControlChars && minLength && maxLength && notContextual && notCommon,
    error,
    checks: {
      minLength,
      maxLength,
      notContextual,
      notCommon,
    },
  };
}
