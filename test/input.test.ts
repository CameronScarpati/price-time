import { describe, expect, it } from "vitest";
import { reportVisibility } from "../src/input";

describe("telling the worker whether anyone can see the page", () => {
  const page = (hidden: boolean) => Object.assign(new EventTarget(), { hidden }) as unknown as Document;

  it("reports a page that was opened in a background tab", () => {
    const doc = page(true) as Document & { hidden: boolean };
    const said: boolean[] = [];
    reportVisibility(doc, (hidden) => said.push(hidden));
    expect(said).toEqual([true]);
    Object.assign(doc, { hidden: false });
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(said).toEqual([true, false]);
  });

  it("says nothing of a page that opened in view", () => {
    const said: boolean[] = [];
    reportVisibility(page(false), (hidden) => said.push(hidden));
    expect(said).toEqual([]);
  });
});
