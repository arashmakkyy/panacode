// Remove the exact standalone commands emitted by the Panacode installer.
// User-authored compound PATH assignments may carry entries owned by other tools.
export function cleanShellConfig(content: string, bin: string) {
  const commands = new Set([`export PATH=${bin}:$PATH`, `fish_add_path ${bin}`])
  const entry = (line: string) => commands.has(line.trim())
  const lines = content.split("\n")
  return lines
    .filter((line, i) => !entry(line) && !(line.trim() === "# panacode" && entry(lines[i + 1] ?? "")))
    .join("\n")
}
