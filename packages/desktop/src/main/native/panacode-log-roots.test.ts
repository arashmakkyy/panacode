import { expect, test } from "bun:test"
import { posix, win32 } from "node:path"
import { debugServerLogRoots } from "./panacode-log-roots"

test("debug export selects only Panacode logs for the default and custom data homes", () => {
  expect(debugServerLogRoots(posix.join, "/home/user", "/desktop")).toEqual([
    "/home/user/.local/share/panacode/log",
    "/desktop/panacode/log",
  ])
  expect(debugServerLogRoots(win32.join, "C:/Users/user", "D:/desktop", "E:/data")).toEqual([
    win32.normalize("E:/data/panacode/log"),
    win32.normalize("D:/desktop/panacode/log"),
  ])
  expect(debugServerLogRoots(posix.join, "/home/user", "/shared", "/shared")).toEqual(["/shared/panacode/log"])
})
