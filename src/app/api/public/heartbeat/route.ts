import { NextResponse } from "next/server";
import { runHeartbeat } from "../../../../utils/Heartbeat/Heartbeat.util";
import { HeartbeatResponseDTO } from "../../../../types/Heartbeat.types";

/**
 * @brief Health check endpoint to keep MySQL and Redis connections active.
 *
 * @description
 * Thin HTTP wrapper around `runHeartbeat()`. All logic lives in the
 * utility so it can be reused by cron jobs, CLI scripts, or other routes.
 */
export async function GET(): Promise<NextResponse> {
  const result = await runHeartbeat();

  // Never expose internal error details on a public endpoint.
  const safeResult: HeartbeatResponseDTO = result.success
    ? {
        success: true,
        message: "Heartbeat successful - MySQL and Redis connections active",
        timestamp: result.timestamp,
      }
    : { success: false, message: "Heartbeat failed" };

  return NextResponse.json<HeartbeatResponseDTO>(safeResult, {
    status: result.success ? 200 : 500,
  });
}
