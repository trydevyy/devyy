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
 * Models sometimes wrap their answer in XML-like tags such as
 * `<response>` or `<activity>`. Those tags are an artifact of the
 * provider, not content the user asked for, so they are removed before the
 * reply reaches the chat.
 */
const WRAPPER_TAGS = [
  "response",
  "activity",
  "activities",
  "answer",
  "reply",
  "result",
  "message",
  "thoughts",
  "thinking",
  "reasoning",
  "tool_calls",
  "toolcalls",
  "function_calls",
  "functioncalls",
  "steps",
  "step",
  "task",
  "actions",
  "action",
  "plan",
];

const wrapper = new RegExp(
  `<\\/?(?:${WRAPPER_TAGS.join("|")})(?:\\s[^>]*)?>`,
  "gi",
);

/** Removes wrapper tags from a chunk of agent text. */
export function stripAgentTags(text: string): string {
  if (!text) return text;
  return text.replace(wrapper, "");
}

/**
 * Removes wrapper tags and the blank lines they leave behind.
 *
 * A reply that was entirely wrapped in `<response>` tags becomes empty
 * instead of a pair of empty paragraphs.
 */
export function cleanAgentText(text: string): string {
  const stripped = stripAgentTags(text);
  if (stripped === text) return text;
  return stripped.replace(/^\s+|\s+$/g, "");
}
