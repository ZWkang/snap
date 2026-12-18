import { describe, expect, test } from "bun:test";
import {
  formatColorValue,
  getColorFormatLabel,
  hslToRgb,
  nextColorFormat,
  parseColorText,
  rgbToHex,
  rgbToHsl,
  rgbToHsv,
} from "./color";

describe("@snap/core color utilities", () => {
  test("cycles color formats in HEX -> RGB -> HSL -> HSV -> HEX order", () => {
    expect(nextColorFormat("hex")).toBe("rgb");
    expect(nextColorFormat("rgb")).toBe("hsl");
    expect(nextColorFormat("hsl")).toBe("hsv");
    expect(nextColorFormat("hsv")).toBe("hex");
    expect(getColorFormatLabel("hex")).toBe("HEX");
    expect(getColorFormatLabel("hsv")).toBe("HSV");
  });

  test("formats RGB colors accurately into HEX, RGB, HSL, and HSV", () => {
    const dodgerBlue = { r: 30, g: 144, b: 255 };
    expect(rgbToHex(30, 144, 255)).toBe("#1E90FF");
    expect(formatColorValue(dodgerBlue, "hex")).toBe("#1E90FF");
    expect(formatColorValue(dodgerBlue, "rgb")).toBe("rgb(30, 144, 255)");
    expect(formatColorValue(dodgerBlue, "hsl")).toBe("hsl(210, 100%, 56%)");
    expect(formatColorValue(dodgerBlue, "hsv")).toBe("hsv(210, 88%, 100%)");

    expect(rgbToHsl(0, 0, 0)).toEqual({ h: 0, s: 0, l: 0 });
    expect(rgbToHsv(255, 255, 255)).toEqual({ h: 0, s: 0, v: 100 });
    expect(hslToRgb(210, 100, 56)).toEqual({ r: 31, g: 143, b: 255 });
  });

  test("parses hex, rgb/rgba, and hsl/hsla color strings while rejecting plain text", () => {
    const shortHex = parseColorText("#09f");
    expect(shortHex?.rgbHex).toBe("#0099FF");
    expect(shortHex?.contrastText).toBe("#171717");

    const alphaHex = parseColorText("  #1e90ff80  ");
    expect(alphaHex?.rgbHex).toBe("#1E90FF");
    expect(alphaHex?.a).toBeCloseTo(128 / 255, 2);
    expect(alphaHex?.rgbString).toBe("rgba(30, 144, 255, 0.5)");

    const cssRgb = parseColorText("rgb(229, 72, 77)");
    expect(cssRgb?.rgbHex).toBe("#E5484D");
    expect(cssRgb?.contrastText).toBe("#171717");

    const darkNavy = parseColorText("#0f172a");
    expect(darkNavy?.contrastText).toBe("#fafafa");

    const css4Rgb = parseColorText("rgb(30 144 255 / 50%)");
    expect(css4Rgb?.rgbHex).toBe("#1E90FF");
    expect(css4Rgb?.a).toBe(0.5);

    const cssHsl = parseColorText("hsl(120deg, 100%, 50%)");
    expect(cssHsl?.rgbHex).toBe("#00FF00");
    expect(cssHsl?.contrastText).toBe("#171717");

    expect(parseColorText("hello world")).toBeNull();
    expect(parseColorText("#12345")).toBeNull();
    expect(parseColorText("rgb(300, 0, 0)")).toBeNull();
    expect(parseColorText("#ff0000\n#00ff00")).toBeNull();
  });
});
