import { rm } from "node:fs/promises";

/** OMP's isolated daemon may outlive the CLI briefly. Retry only file locks,
 * never the model task. A leftover temporary profile fails acceptance. */
export async function removeSmokeRoot(root: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    try { await rm(root, { recursive: true, force: true }); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || performance.now() >= deadline ||
          (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
      await Bun.sleep(100);
    }
  }
}
