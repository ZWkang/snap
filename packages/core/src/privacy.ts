import { clampRectToBounds, type Rect } from "./geometry";

export type SensitiveCategory =
  | "api-key"
  | "jwt"
  | "private-key"
  | "env-secret"
  | "email"
  | "phone"
  | "ipv4";

export interface SensitiveMatch {
  readonly category: SensitiveCategory;
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly label: string;
}

export interface OcrLineInput {
  readonly text: string;
  readonly box: Rect;
}

export interface SensitiveCandidateRect {
  readonly id: string;
  readonly category: SensitiveCategory;
  readonly label: string;
  readonly matchedText: string;
  readonly rect: Rect;
}

interface RawSensitiveMatch extends SensitiveMatch {
  readonly priority: number;
}

const GLYPH_PADDING_PX = 2;

const PRIVATE_KEY_HEADER_PATTERN = /-----BEGIN (?:[A-Z0-9-]+ )?PRIVATE KEY(?: BLOCK)?-----/g;

const JWT_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;

const OPENAI_ANTHROPIC_KEY_PATTERN =
  /(?<![A-Za-z0-9_-])sk-(?:(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g;

const GITHUB_TOKEN_PATTERN =
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_-])/g;

const AWS_ACCESS_KEY_PATTERN = /(?<![A-Za-z0-9_])AKIA[0-9A-Z]{16}(?![A-Za-z0-9_])/g;

const SLACK_TOKEN_PATTERN = /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g;

const BEARER_TOKEN_PATTERN = /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{12,})/gi;

const ENV_UNQUOTED_SECRET_PATTERN =
  /(\b[A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_]*=(?!=))([^\s"'#;,)}\]{<$][^\s"'#;,)}\]]{5,})/gi;

const ENV_QUOTED_SECRET_PATTERN =
  /((["']?)\b[A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_]*\2[ \t]*[:=](?!=)[ \t]*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})')/gi;

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

const IPV4_PATTERN = /(?<![A-Za-z0-9.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![A-Za-z0-9.])/g;

const INTL_PAREN_PHONE_PATTERN =
  /(?<![A-Za-z0-9+])\+[1-9]\d{0,2}[ .-]?\(\d{2,4}\)[ .-]?\d{3,4}[ .-]\d{3,4}(?![A-Za-z0-9])/g;

const INTL_HYPHEN_PHONE_PATTERN =
  /(?<![A-Za-z0-9+])\+[1-9]\d{0,2}(?:-\d{2,8}){2,4}(?![A-Za-z0-9-])/g;

const INTL_SPACED_PHONE_PATTERN =
  /(?<![A-Za-z0-9+])\+[1-9]\d{0,2}(?: \d{1,11}){1,5}(?![A-Za-z0-9])/g;

const INTL_COMPACT_PHONE_PATTERN = /(?<![A-Za-z0-9+])\+[1-9]\d{9,14}(?![A-Za-z0-9])/g;

const DOMESTIC_PAREN_PHONE_PATTERN =
  /(?<![A-Za-z0-9-])\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}(?![A-Za-z0-9-])/g;

const DOMESTIC_GROUPED_PHONE_PATTERN =
  /(?<![A-Za-z0-9.-])(?:1([ .-]))?\d{3}([ .-])\d{3}\2\d{4}(?![A-Za-z0-9.-])/g;

const CN_MOBILE_PHONE_PATTERN =
  /(?<![A-Za-z0-9-])1[3-9]\d(?:([ -])\d{4}\1\d{4}|\d{8})(?![A-Za-z0-9-])/g;

const RETINA_ASSET_DOMAIN_PATTERN = /^\d+x\.(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?)$/;

const IGNORED_ENV_LITERALS = new Set(["true", "false", "null", "undefined"]);

function clonePattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

function collectSimpleMatches(
  text: string,
  pattern: RegExp,
  category: SensitiveCategory,
  label: string,
  priority: number,
  out: RawSensitiveMatch[],
): void {
  const matcher = clonePattern(pattern);
  for (const match of text.matchAll(matcher)) {
    const value = match[0];
    const start = match.index;
    if (start === undefined || value.length === 0) continue;
    out.push({
      category,
      label,
      value,
      start,
      end: start + value.length,
      priority,
    });
  }
}

function looksLikeBearerTokenValue(token: string): boolean {
  if (token.length < 12) return false;
  if (/^[a-z]+$/.test(token) || /^[A-Z]+$/.test(token) || /^[A-Z][a-z]+$/.test(token)) {
    return false;
  }
  return true;
}

function collectBearerMatches(text: string, out: RawSensitiveMatch[]): void {
  const matcher = clonePattern(BEARER_TOKEN_PATTERN);
  for (const match of text.matchAll(matcher)) {
    const full = match[0];
    const rawToken = match[1];
    const start = match.index;
    if (start === undefined || !rawToken) continue;

    const trimmedFull = full.replace(/\.+$/, "");
    const trimmedToken = rawToken.replace(/\.+$/, "");
    if (!looksLikeBearerTokenValue(trimmedToken)) continue;

    out.push({
      category: "api-key",
      label: "Bearer Token",
      value: trimmedFull,
      start,
      end: start + trimmedFull.length,
      priority: 80,
    });
  }
}

function collectEnvSecretMatches(text: string, out: RawSensitiveMatch[]): void {
  for (const match of text.matchAll(clonePattern(ENV_QUOTED_SECRET_PATTERN))) {
    const prefix = match[1];
    const value = match[3] ?? match[4];
    const start = match.index;
    if (start === undefined || !prefix || !value) continue;
    if (IGNORED_ENV_LITERALS.has(value.toLowerCase())) continue;
    if (value.startsWith("${")) continue;

    const valueStart = start + prefix.length + 1;
    out.push({
      category: "env-secret",
      label: "Environment Secret",
      value,
      start: valueStart,
      end: valueStart + value.length,
      priority: 70,
    });
  }

  for (const match of text.matchAll(clonePattern(ENV_UNQUOTED_SECRET_PATTERN))) {
    const prefix = match[1];
    const value = match[2];
    const start = match.index;
    if (start === undefined || !prefix || !value) continue;
    if (IGNORED_ENV_LITERALS.has(value.toLowerCase())) continue;

    const valueStart = start + prefix.length;
    const valueEnd = valueStart + value.length;
    if (text[valueEnd] === "(") continue;

    out.push({
      category: "env-secret",
      label: "Environment Secret",
      value,
      start: valueStart,
      end: valueEnd,
      priority: 70,
    });
  }
}

function isValidEmailParts(local: string, domain: string): boolean {
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return false;
  }
  const lowerDomain = domain.toLowerCase();
  if (RETINA_ASSET_DOMAIN_PATTERN.test(lowerDomain)) {
    return false;
  }
  for (const label of lowerDomain.split(".")) {
    if (label.length === 0 || label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
  }
  return true;
}

function collectEmailMatches(text: string, out: RawSensitiveMatch[]): void {
  const matcher = clonePattern(EMAIL_PATTERN);
  for (const match of text.matchAll(matcher)) {
    const value = match[0];
    const local = match[1];
    const domain = match[2];
    const start = match.index;
    if (start === undefined || !local || !domain) continue;
    if (!isValidEmailParts(local, domain)) continue;

    out.push({
      category: "email",
      label: "Email Address",
      value,
      start,
      end: start + value.length,
      priority: 60,
    });
  }
}

function isValidIpv4Octet(octet: string | undefined): boolean {
  if (!octet || octet.length === 0 || octet.length > 3) return false;
  if (octet.length > 1 && octet.startsWith("0")) return false;
  const num = Number(octet);
  return Number.isInteger(num) && num >= 0 && num <= 255;
}

function collectIpv4Matches(text: string, out: RawSensitiveMatch[]): void {
  const matcher = clonePattern(IPV4_PATTERN);
  for (const match of text.matchAll(matcher)) {
    const value = match[0];
    const start = match.index;
    if (start === undefined) continue;
    if (
      !isValidIpv4Octet(match[1]) ||
      !isValidIpv4Octet(match[2]) ||
      !isValidIpv4Octet(match[3]) ||
      !isValidIpv4Octet(match[4])
    ) {
      continue;
    }

    out.push({
      category: "ipv4",
      label: "IPv4 Address",
      value,
      start,
      end: start + value.length,
      priority: 50,
    });
  }
}

function countDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      count += 1;
    }
  }
  return count;
}

function isValidIntlPhone(value: string): boolean {
  const digits = countDigits(value);
  return digits >= 9 && digits <= 15;
}

function isValidSpacedIntlPhone(value: string): boolean {
  const digits = countDigits(value);
  if (digits < 10 || digits > 15) return false;
  const groups = value.slice(1).split(" ");
  let maxGroupLength = 0;
  for (let i = 1; i < groups.length; i += 1) {
    const group = groups[i];
    if (group && group.length > maxGroupLength) {
      maxGroupLength = group.length;
    }
  }
  return maxGroupLength >= 2;
}

function collectPhoneMatches(text: string, out: RawSensitiveMatch[]): void {
  const intlValidatedPatterns: ReadonlyArray<{
    readonly pattern: RegExp;
    readonly validate: (value: string) => boolean;
  }> = [
    { pattern: INTL_PAREN_PHONE_PATTERN, validate: isValidIntlPhone },
    { pattern: INTL_HYPHEN_PHONE_PATTERN, validate: isValidIntlPhone },
    { pattern: INTL_SPACED_PHONE_PATTERN, validate: isValidSpacedIntlPhone },
    { pattern: INTL_COMPACT_PHONE_PATTERN, validate: isValidIntlPhone },
  ];

  for (const entry of intlValidatedPatterns) {
    const matcher = clonePattern(entry.pattern);
    for (const match of text.matchAll(matcher)) {
      const value = match[0];
      const start = match.index;
      if (start === undefined || !entry.validate(value)) continue;
      out.push({
        category: "phone",
        label: "Phone Number",
        value,
        start,
        end: start + value.length,
        priority: 40,
      });
    }
  }

  collectSimpleMatches(text, DOMESTIC_PAREN_PHONE_PATTERN, "phone", "Phone Number", 40, out);

  const domesticGrouped = clonePattern(DOMESTIC_GROUPED_PHONE_PATTERN);
  for (const match of text.matchAll(domesticGrouped)) {
    const value = match[0];
    const start = match.index;
    const prefixSep = match[1];
    const mainSep = match[2];
    if (start === undefined) continue;
    if (prefixSep !== undefined && prefixSep !== mainSep) continue;
    out.push({
      category: "phone",
      label: "Phone Number",
      value,
      start,
      end: start + value.length,
      priority: 40,
    });
  }

  collectSimpleMatches(text, CN_MOBILE_PHONE_PATTERN, "phone", "Phone Number", 40, out);
}

function rangesOverlap(a: RawSensitiveMatch, b: RawSensitiveMatch): boolean {
  return a.start < b.end && b.start < a.end;
}

function deduplicateMatches(candidates: readonly RawSensitiveMatch[]): readonly SensitiveMatch[] {
  const ranked = candidates.toSorted((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted: RawSensitiveMatch[] = [];
  for (const candidate of ranked) {
    let overlaps = false;
    for (const existing of accepted) {
      if (rangesOverlap(candidate, existing)) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      accepted.push(candidate);
    }
  }

  const ordered = accepted.toSorted((a, b) => a.start - b.start || a.end - b.end);

  return ordered.map(({ category, value, start, end, label }) => ({
    category,
    value,
    start,
    end,
    label,
  }));
}

export function detectSensitiveInText(text: string): readonly SensitiveMatch[] {
  if (text.length === 0) {
    return [];
  }

  const candidates: RawSensitiveMatch[] = [];

  collectSimpleMatches(
    text,
    PRIVATE_KEY_HEADER_PATTERN,
    "private-key",
    "Private Key",
    100,
    candidates,
  );
  collectSimpleMatches(text, JWT_PATTERN, "jwt", "JWT Token", 95, candidates);
  collectSimpleMatches(text, OPENAI_ANTHROPIC_KEY_PATTERN, "api-key", "API Key", 90, candidates);
  collectSimpleMatches(text, GITHUB_TOKEN_PATTERN, "api-key", "GitHub Token", 90, candidates);
  collectSimpleMatches(text, AWS_ACCESS_KEY_PATTERN, "api-key", "AWS Access Key", 90, candidates);
  collectSimpleMatches(text, SLACK_TOKEN_PATTERN, "api-key", "Slack Token", 90, candidates);
  collectBearerMatches(text, candidates);
  collectEnvSecretMatches(text, candidates);
  collectEmailMatches(text, candidates);
  collectIpv4Matches(text, candidates);
  collectPhoneMatches(text, candidates);

  return deduplicateMatches(candidates);
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function buildVisualWidthOffsets(text: string): Float64Array {
  const offsets = new Float64Array(text.length + 1);
  let cumulative = 0;
  let i = 0;
  while (i < text.length) {
    const codePoint = text.codePointAt(i) ?? 0;
    const unitLen = codePoint > 0xffff ? 2 : 1;
    const weight = isWideCodePoint(codePoint) ? 2 : 1;
    cumulative += weight;
    if (unitLen === 2) {
      offsets[i + 1] = cumulative - weight / 2;
      offsets[i + 2] = cumulative;
    } else {
      offsets[i + 1] = cumulative;
    }
    i += unitLen;
  }
  return offsets;
}

export function findSensitiveRectsInOcrLines(
  lines: readonly OcrLineInput[],
  imageWidth: number,
  imageHeight: number,
): readonly SensitiveCandidateRect[] {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return [];
  }

  const imageBounds: Rect = { x: 0, y: 0, width: imageWidth, height: imageHeight };
  const results: SensitiveCandidateRect[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (!line || line.text.length === 0 || line.box.width <= 0 || line.box.height <= 0) {
      continue;
    }

    const matches = detectSensitiveInText(line.text);
    if (matches.length === 0) continue;

    const widthOffsets = buildVisualWidthOffsets(line.text);
    const totalWeight = widthOffsets[line.text.length] ?? line.text.length;
    if (totalWeight <= 0) continue;

    for (let matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
      const match = matches[matchIndex];
      if (!match) continue;

      const startOffset = widthOffsets[match.start] ?? 0;
      const endOffset = widthOffsets[match.end] ?? totalWeight;
      const startRatio = startOffset / totalWeight;
      const spanRatio = Math.max(0, endOffset - startOffset) / totalWeight;

      const rawX = (line.box.x + line.box.width * startRatio) * imageWidth;
      const rawY = line.box.y * imageHeight;
      const rawWidth = line.box.width * spanRatio * imageWidth;
      const rawHeight = line.box.height * imageHeight;

      const padded: Rect = {
        x: rawX - GLYPH_PADDING_PX,
        y: rawY - GLYPH_PADDING_PX,
        width: rawWidth + GLYPH_PADDING_PX * 2,
        height: rawHeight + GLYPH_PADDING_PX * 2,
      };

      const clamped = clampRectToBounds(padded, imageBounds);
      if (clamped.width <= 0 || clamped.height <= 0) {
        continue;
      }

      results.push({
        id: `privacy-${lineIndex}-${matchIndex}-${match.category}`,
        category: match.category,
        label: match.label,
        matchedText: match.value,
        rect: clamped,
      });
    }
  }

  return results;
}
