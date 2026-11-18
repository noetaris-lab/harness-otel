import { execFile } from "node:child_process"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { gunzipSync } from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

// The @noetaris packages a consumer installs next to this one.
const SIBLING_PEERS: string[] = ["@noetaris/harness"]

const DEPENDENCY_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const
const LOCAL_SPEC = /^(link|workspace|file):/
const PACK_TIMEOUT_MS = 30_000

type Manifest = Record<string, unknown>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function entriesOf(manifest: Manifest, field: string): [string, unknown][] {
  const value = manifest[field]
  return isObject(value) ? Object.entries(value) : []
}

function siblingsIn(manifest: Manifest, field: string): string[] {
  return entriesOf(manifest, field)
    .map(([name]) => name)
    .filter((name) => name.startsWith("@noetaris/"))
    .sort()
}

function tarString(tar: Buffer, start: number, length: number): string {
  const text = tar.toString("utf8", start, start + length)
  const end = text.indexOf("\0")
  return end === -1 ? text : text.slice(0, end)
}

function readFromTarball(tarball: Buffer, path: string): string {
  const tar = gunzipSync(tarball)
  let offset = 0
  while (offset + 512 <= tar.length) {
    const name = tarString(tar, offset, 100)
    if (name === "") break
    const size = parseInt(tarString(tar, offset + 124, 12), 8)
    if (name === path) return tar.toString("utf8", offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error(`${path} is not in the tarball`)
}

describe("packed package.json", () => {
  let outDir: string
  let manifest: Manifest

  beforeAll(async () => {
    const packageDir = fileURLToPath(new URL("..", import.meta.url))
    outDir = await mkdtemp(join(tmpdir(), "packed-manifest-"))
    await promisify(execFile)("pnpm", ["pack", "--pack-destination", outDir], { cwd: packageDir })
    const tarball = (await readdir(outDir)).find((file) => file.endsWith(".tgz"))
    if (tarball === undefined) throw new Error("pnpm pack wrote no tarball")
    manifest = JSON.parse(
      readFromTarball(await readFile(join(outDir, tarball)), "package/package.json"),
    ) as Manifest
  }, PACK_TIMEOUT_MS)

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true })
  })

  // A field that the manifest leaves out has reached the registry as `null`,
  // and `pnpm install` in a consuming workspace crashes on it. An explicit
  // object, also an empty one, is published as it is.
  it.each(["dependencies", "peerDependencies"])("declares %s as an object", (field) => {
    expect(isObject(manifest[field]), `"${field}" is ${JSON.stringify(manifest[field])}`).toBe(true)
  })

  it.each(DEPENDENCY_FIELDS)("has no null %s", (field) => {
    expect(manifest[field]).not.toBeNull()
  })

  it.each(DEPENDENCY_FIELDS)("has no local path in %s", (field) => {
    const local = entriesOf(manifest, field).filter(
      ([, spec]) => typeof spec !== "string" || LOCAL_SPEC.test(spec),
    )
    expect(local).toEqual([])
  })

  it("declares its @noetaris siblings as peer dependencies only", () => {
    expect(siblingsIn(manifest, "peerDependencies")).toEqual([...SIBLING_PEERS].sort())
    expect(siblingsIn(manifest, "dependencies")).toEqual([])
    expect(siblingsIn(manifest, "optionalDependencies")).toEqual([])
  })
})
