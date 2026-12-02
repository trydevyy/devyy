// Copyright (C) 2026 Devyy contributors
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import { cleanAgentText, stripAgentTags } from "./aiTags";

describe("agent reply cleanup", () => {
  it("removes the XML-like wrappers models add around their answer", () => {
    expect(stripAgentTags("<response>Hello there</response>")).toBe(
      "Hello there",
    );
    expect(stripAgentTags("<activity>Working</activity>")).toBe("Working");
    expect(stripAgentTags('<response type="final">Done</response>')).toBe(
      "Done",
    );
  });

  it("keeps ordinary markup and text that only looks like a tag", () => {
    expect(stripAgentTags("Use <div> in your HTML")).toBe(
      "Use <div> in your HTML",
    );
    expect(stripAgentTags("<summary>Details</summary>")).toBe(
      "<summary>Details</summary>",
    );
    expect(stripAgentTags("a < b and c > d")).toBe("a < b and c > d");
    expect(stripAgentTags("<custom>value</custom>")).toBe(
      "<custom>value</custom>",
    );
  });

  it("trims the whitespace a removed wrapper leaves behind", () => {
    expect(cleanAgentText("<response>\n  Hello  \n</response>")).toBe("Hello");
    expect(cleanAgentText("plain text")).toBe("plain text");
  });
});
