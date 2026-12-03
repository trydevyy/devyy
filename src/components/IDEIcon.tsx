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

import { useState } from "react";
import { FileCode2 } from "lucide-react";
import SmallImage from "./ui/SmallImage";

const icons: Record<string, string> = {
  vscode: "vscode.png",
  "vscode-insiders": "vscode.png",
  cursor: "cursor.ico",
  windsurf: "windsurf.ico",
  vscodium: "vscodium.svg",
  zed: "zed.png",
  trae: "trae.svg",
  antigravity: "antigravity.svg",
  kiro: "kiro.svg",
  void: "void.svg",
  positron: "positron.svg",
  codeium: "codeium.svg",
  pearai: "pearai.svg",
};

export default function IDEIcon({ id }: { id: string }) {
  const [failedSource, setFailedSource] = useState<string>();
  const file = icons[id];
  return file && file !== failedSource ? (
    <SmallImage
      className="ide-import-icon"
      src={`${import.meta.env.BASE_URL}ide-icons/${file}`}
      size={24}
      onError={() => setFailedSource(file)}
    />
  ) : (
    <FileCode2 size={24} aria-hidden="true" />
  );
}
