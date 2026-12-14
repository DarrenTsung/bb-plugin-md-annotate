import { describe, expect, it, vi } from "vitest";
import { readResolved, resolveFileKey, resolveSource } from "../src/resolve.js";

const source = {
  kind: "workspace",
  environmentId: "env_1",
  threadId: "thr_1",
  projectId: "proj_1",
} as const;

function makeSdk(root: string) {
  return {
    environments: { get: async () => ({ hostId: "host_1", path: root }) },
    threads: { get: async () => ({ environmentId: source.environmentId }) },
    files: { read: vi.fn(async () => ({ content: "# Title" })) },
  };
}

describe("resolveSource", () => {
  it.each([
    ["C:\\My Docs\\Проект", "C:\\My Docs\\Проект\\notes\\План.md"],
    ["D:/work", "D:\\work\\notes\\План.md"],
    ["\\\\server\\share\\repo", "\\\\server\\share\\repo\\notes\\План.md"],
    ["/work/repo", "/work/repo/notes/План.md"],
  ])("reads workspace files using the path syntax of %s", async (root, expected) => {
    const sdk = makeSdk(root);
    const file = await resolveSource(sdk, source, "notes/План.md");
    await readResolved(sdk, file);
    expect(sdk.files.read).toHaveBeenCalledWith({
      hostId: "host_1",
      path: expected,
      rootPath: root,
    });
    expect(file.fileKey).toBe("host_1:" + expected);
    expect((await resolveFileKey(sdk, file.fileKey)).absPath).toBe(expected);
  });

  it.each([
    ["C:\\repo", "C:/repo/docs/file.md", "C:\\repo\\docs\\file.md"],
    ["\\\\server\\share", "//server/share/docs/file.md", "\\\\server\\share\\docs\\file.md"],
    ["/repo", "/repo/docs/file.md", "/repo/docs/file.md"],
  ])("shares annotation keys between workspace and host links for %s", async (root, link, expected) => {
    const sdk = makeSdk(root);
    const workspace = await resolveSource(sdk, source, "docs/file.md");
    const host = await resolveSource(sdk, { ...source, kind: "host" }, link);
    expect(host.absPath).toBe(expected);
    expect(host.fileKey).toBe(workspace.fileKey);
    expect(host.rootPath).toBeUndefined();
  });
});
