import { expect, it } from "vitest";
import manifest from "../package.json";

it("the site ships no package: everything installed is a development tool", () => {
  expect(Object.keys(manifest).filter((key) => /dependencies$/i.test(key))).toEqual(["devDependencies"]);
});
