import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export async function tmpdir() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-cli-test-"))
  return {
    path: directory,
    async [Symbol.asyncDispose]() {
      await removeTemporaryTree(directory)
    },
  }
}

export async function removeTemporaryTree(directory: string) {
  // Windows can keep a child process's working directory or database locked briefly after exit.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      if (
        process.platform !== "win32" ||
        attempt === 40 ||
        !(error instanceof Error && "code" in error && ["EBUSY", "ENOTEMPTY", "EPERM"].includes(String(error.code)))
      ) {
        throw error
      }
      await Bun.sleep(250)
    }
  }
}
