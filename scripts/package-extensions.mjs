#!/usr/bin/env node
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

/**
 * Packages the bundled extensions so they can be published to Open VSX or
 * installed directly as a VSIX.
 *
 * Usage: node scripts/package-extensions.mjs [output directory]
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const source = path.join(root, "extensions");
const output = path.resolve(
  process.argv[2] || path.join(root, "release-assets", "extensions"),
);

if (!fs.existsSync(source)) {
  console.log("No extensions directory to package.");
  process.exit(0);
}

fs.mkdirSync(output, { recursive: true });

const packages = fs
  .readdirSync(source, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(source, entry.name))
  .filter((directory) => fs.existsSync(path.join(directory, "package.json")));

if (!packages.length) {
  console.log("No extension packages found.");
  process.exit(0);
}

for (const directory of packages) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "package.json"), "utf8"),
  );
  const name = `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`;
  const target = path.join(output, name);
  try {
    execFileSync(
      "npx",
      [
        "--yes",
        "@vscode/vsce",
        "package",
        "--no-dependencies",
        "--out",
        target,
      ],
      { cwd: directory, stdio: "inherit" },
    );
    console.log(`Packaged ${name}`);
  } catch (error) {
    console.error(`Could not package ${manifest.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
