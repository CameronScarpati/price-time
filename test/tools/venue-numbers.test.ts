import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** The rule itself, run by the linter over one line of code. */
function reports(code: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "venue-numbers-"));
  try {
    writeFileSync(join(dir, "case.ts"), `${code}\n`);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        jsPlugins: [resolve("tools/lint/venue-numbers.js")],
        categories: { correctness: "off" },
        rules: { "price-time/venue-numbers": "error" },
      }),
    );
    execFileSync(resolve("node_modules/.bin/oxlint"), ["-c", "config.json", "case.ts"], {
      cwd: dir,
      stdio: "pipe",
    });
    return false;
  } catch (error) {
    const said = String((error as { stdout?: Buffer }).stdout);
    if (!said.includes("parseDecimal")) throw error;
    return true;
  } finally {
    rmSync(dir, { recursive: true });
  }
}

describe("the rule against floating-point venue numbers", () => {
  it.each([
    "export const a = (d: any) => Number(d.price_str);",
    "export const a = (d: any) => +d.amount_str;",
    "export const a = (d: any) => Number.parseFloat(d.price_str);",
    "export const a = (d: any) => [d.price_str].map(Number);",
    "export const a = (d: any) => Math.round(d.price * 100);",
    'export const a = (d: any) => d["amount"] * 1e8;',
    "export const a = ({ price }: any) => price * 100;",
  ])("reports %s", (code) => {
    expect(reports(code)).toBe(true);
  });

  it.each([
    "export const a = (d: any) => Number(d.id);",
    "export const a = (d: any) => Number(d.microtimestamp);",
    "export const a = (d: any, parseDecimal: any) => parseDecimal(d.price_str, 2);",
  ])("accepts %s", (code) => {
    expect(reports(code)).toBe(false);
  });
});
