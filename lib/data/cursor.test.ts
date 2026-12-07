import { describe, expect, it } from "vitest";
import { beforeFilter, cursorFor, decodeCursor } from "./cursor";

const ID = "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const AT = "2026-12-07T07:04:22.123456+00:00";

describe("keyset cursors", () => {
  it("round-trips the last row shown", () => {
    expect(decodeCursor(cursorFor({ created_at: AT, id: ID }))).toEqual({ createdAt: AT, id: ID });
  });

  it("filters strictly before the cursor, ties broken by id", () => {
    expect(beforeFilter({ createdAt: AT, id: ID })).toBe(
      `created_at.lt."${AT}",and(created_at.eq."${AT}",id.lt.${ID})`,
    );
  });
});
