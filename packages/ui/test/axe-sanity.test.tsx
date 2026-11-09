import { expect, it } from "vitest";
import { render } from "@testing-library/react";
import axe from "axe-core";
it("axe harness detects a known violation (guards against a vacuous pass)", async () => {
  const { container } = render(<img src="x.png" />);
  const r = await axe.run(container);
  expect(r.violations.map((v) => v.id)).toContain("image-alt");
});
