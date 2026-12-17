import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  applySnapUrlTypesToPlist,
  buildSnapBundleUrlTypes,
  parseCodeSigningIdentities,
  PREFERRED_LOCAL_CERT_NAME,
  selectCodeSigningIdentity,
  SNAP_URL_SCHEME,
} from "./package-mac-app";

const execFileAsync = promisify(execFile);

describe("package-mac-app code signing identity resolution", () => {
  test("parses valid and untrusted keychain identities and deduplicates by SHA-1", () => {
    const sample = `
Policy: Code Signing
  Matching identities
  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "${PREFERRED_LOCAL_CERT_NAME}" (CSSMERR_TP_NOT_TRUSTED)
  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: dev@example.com (TEAM123)"
     2 identities found

  Valid identities only
  1) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Apple Development: dev@example.com (TEAM123)"
     1 valid identities found
`;

    const parsed = parseCodeSigningIdentities(sample);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      sha1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      name: PREFERRED_LOCAL_CERT_NAME,
      flags: "CSSMERR_TP_NOT_TRUSTED",
    });
    expect(parsed[1]).toEqual({
      sha1: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      name: "Apple Development: dev@example.com (TEAM123)",
      flags: null,
    });
  });

  test("prefers Snap Local Dev valid identity over Apple Development and supports env override", () => {
    const valid = [
      {
        sha1: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        name: "Apple Development: dev@example.com (TEAM123)",
        flags: null,
      },
      {
        sha1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        name: PREFERRED_LOCAL_CERT_NAME,
        flags: null,
      },
    ];

    const autoSelected = selectCodeSigningIdentity({ validIdentities: valid });
    expect(autoSelected).toEqual({
      signArg: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      label: `${PREFERRED_LOCAL_CERT_NAME} (AAAAAAAA)`,
      isAdHoc: false,
      source: "keychain-valid",
    });

    const forcedAdHoc = selectCodeSigningIdentity({
      envIdentity: "-",
      validIdentities: valid,
    });
    expect(forcedAdHoc.isAdHoc).toBe(true);
    expect(forcedAdHoc.source).toBe("env");

    const explicitByName = selectCodeSigningIdentity({
      envIdentity: "Apple Development: dev@example.com (TEAM123)",
      validIdentities: valid,
    });
    expect(explicitByName.signArg).toBe("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB");
    expect(explicitByName.source).toBe("env");
  });

  test("uses local self-signed Snap Local Dev cert even when untrusted, while ignoring revoked/expired certs", () => {
    const untrustedLocal = [
      {
        sha1: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        name: PREFERRED_LOCAL_CERT_NAME,
        flags: "CSSMERR_TP_NOT_TRUSTED",
      },
    ];
    const selected = selectCodeSigningIdentity({
      validIdentities: [],
      allIdentities: untrustedLocal,
    });
    expect(selected).toEqual({
      signArg: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      label: `${PREFERRED_LOCAL_CERT_NAME} (CCCCCCCC)`,
      isAdHoc: false,
      source: "keychain-local-untrusted",
    });

    const expiredLocal = [
      {
        sha1: "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
        name: PREFERRED_LOCAL_CERT_NAME,
        flags: "CSSMERR_TP_CERT_EXPIRED",
      },
    ];
    const fallback = selectCodeSigningIdentity({
      validIdentities: [],
      allIdentities: expiredLocal,
    });
    expect(fallback.isAdHoc).toBe(true);
    expect(fallback.source).toBe("adhoc");

    // Env override skips expired certificates when a usable local cert shares the name
    const envWithExpiredFirst = selectCodeSigningIdentity({
      envIdentity: PREFERRED_LOCAL_CERT_NAME,
      validIdentities: [],
      allIdentities: [
        {
          sha1: "1111111111111111111111111111111111111111",
          name: PREFERRED_LOCAL_CERT_NAME,
          flags: "CSSMERR_TP_CERT_EXPIRED",
        },
        {
          sha1: "2222222222222222222222222222222222222222",
          name: PREFERRED_LOCAL_CERT_NAME,
          flags: "CSSMERR_TP_NOT_TRUSTED",
        },
      ],
    });
    expect(envWithExpiredFirst.signArg).toBe("2222222222222222222222222222222222222222");
  });
});

describe("package-mac-app Info.plist CFBundleURLTypes", () => {
  test("builds snap CFBundleURLTypes entry", () => {
    expect(buildSnapBundleUrlTypes()).toEqual([
      {
        CFBundleTypeRole: "Viewer",
        CFBundleURLName: "com.snap.desktop",
        CFBundleURLSchemes: [SNAP_URL_SCHEME],
      },
    ]);
  });

  test("writes valid CFBundleURLTypes into a real macOS Info.plist", async () => {
    if (process.platform !== "darwin") return;
    const dir = await mkdtemp(join(tmpdir(), "snap-plist-"));
    try {
      const plistPath = join(dir, "Info.plist");
      await writeFile(
        plistPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.snap.desktop</string>
</dict>
</plist>
`,
        "utf8",
      );

      await applySnapUrlTypesToPlist(plistPath);
      await execFileAsync("/usr/bin/plutil", ["-lint", plistPath]);
      const { stdout } = await execFileAsync("/usr/bin/plutil", [
        "-convert",
        "json",
        "-o",
        "-",
        plistPath,
      ]);
      const parsed = JSON.parse(stdout) as {
        CFBundleURLTypes?: Array<{
          CFBundleTypeRole: string;
          CFBundleURLName: string;
          CFBundleURLSchemes: string[];
        }>;
      };
      expect(parsed.CFBundleURLTypes).toEqual([
        {
          CFBundleTypeRole: "Viewer",
          CFBundleURLName: "com.snap.desktop",
          CFBundleURLSchemes: ["snap"],
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
