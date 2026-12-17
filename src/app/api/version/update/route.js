import { NextResponse } from "next/server";
import { killAppProcesses, spawnUpdaterAndExit } from "@/lib/appUpdater";

export async function POST() {
  if (process.env.NODE_ENV !== "production") {
    return NextResponse.json(
      { success: false, message: "Update is only available in production build (9router CLI)" },
      { status: 403 }
    );
  }

  try {
    // Stop only verified child processes (MITM/tunnel) for this DATA_DIR instance
    await killAppProcesses();
  } catch { /* best effort */ }

  // Schedule detached GitHub Release updater then exit current server process
  spawnUpdaterAndExit();

  return NextResponse.json({ success: true, message: "GitHub Release updater started. This app will exit shortly." });
}
